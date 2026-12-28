'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const { parsePosition } = require('../notation');
const { popcount } = require('../bitboard');
const { FEATURE_NAMES, PHASE_FORMAT, PHASES, phaseMix, extractStrategicFeatures } = require('../evaluate-strategic');
const { createClassicalEvaluator } = require('../evaluator-loader');
const { solve } = require('./train-psqt');
const { RULES_REVISION } = require('../tablebase');
const { sha256 } = require('./sprt-match');
const { targetMetrics, policyMetrics } = require('./validate-strategic-eval');

const paths = {
    base: 'models/eval-strategic-domain-v1.json',
    train: 'data/nnue/dataset-v2.train.jsonl',
    validation: 'data/nnue/dataset-v2.validation.jsonl',
    policy: 'data/policy/professional-v1.validation.jsonl'
};
const output = 'models/eval-strategic-phase-v1.json';
const n = FEATURE_NAMES.length;

function system(size) {
    const matrix = Array.from({ length: size }, () => new Float64Array(size));
    const rhs = new Float64Array(size);
    return {
        add(x, y) {
            for (let i = 0; i < size; i++) if (x[i]) {
                rhs[i] += x[i] * y;
                for (let j = 0; j < size; j++) matrix[i][j] += x[i] * x[j];
            }
        },
        fit(ridge) {
            for (let i = 0; i < size; i++) matrix[i][i] += ridge;
            return solve(matrix, rhs);
        }
    };
}

async function* rows(path) {
    for await (const line of readline.createInterface({ input: fs.createReadStream(path), crlfDelay: Infinity }))
        if (line.trim()) yield JSON.parse(line);
}

async function main() {
    const base = JSON.parse(fs.readFileSync(paths.base));
    const evaluate = createClassicalEvaluator(base);
    const hashes = Object.fromEntries(Object.entries(paths).map(([k,v]) => [k,sha256(v)]));
    const train = new Set(), single = system(n), phased = system(n * 3);
    const counts = [0,0,0];
    let samples = 0;
    for await (const row of rows(paths.train)) {
        if (row.rulesRevision !== RULES_REVISION) throw Error('Wrong rules');
        if (!Number.isFinite(row.score) || Math.abs(row.score) >= 3000) continue;
        const p = parsePosition(row.fen);
        train.add(row.fen);
        const count = p.pieceCount[0] + p.pieceCount[1];
        const mix = phaseMix(count);
        counts[mix.indexOf(Math.max(...mix))]++;
        const x = extractStrategicFeatures(p);
        if (!(p.b[0] | p.b[2]) && count <= 4 && popcount(p.b[1]) === popcount(p.b[3]))
            for (let i = 0; i < n; i++) x[i] *= base.psqt.equalKingsScale;
        const residual = Math.max(-150, Math.min(150, row.score - (p.sideToMove ? -1 : 1) * evaluate(p)));
        single.add(x, residual);
        phased.add(mix.flatMap(w => Array.from(x, v => w * v)), residual);
        samples++;
    }
    if (!samples) throw Error('Empty training set');
    for await (const row of rows(paths.validation))
        if (train.has(row.fen)) throw Error('Overlapping validation FEN');
    const weights = (delta, offset) => Object.fromEntries(FEATURE_NAMES.map((name,i) =>
        [name, base.weights[name] + Math.max(-1, Math.min(1, delta[offset+i]))]));
    const control = { ...base, weights: weights(single.fit(samples),0) };
    const delta = phased.fit(samples / 3);
    const model = { format: PHASE_FORMAT, version: 1, rulesRevision: RULES_REVISION, psqt: base.psqt,
        phases: Object.fromEntries(PHASES.map((name,i) => [name,weights(delta,i*n)])),
        training: { samples, counts, base: hashes.base, train: hashes.train, ridge: samples/3, clip: 150, maxDelta: 1 } };
    const candidate = createClassicalEvaluator(model);
    const report = { hashes, samples, counts, unique: train.size,
        control: await targetMetrics(paths.validation, evaluate, createClassicalEvaluator(control)),
        phased: await targetMetrics(paths.validation, evaluate, candidate) };
    fs.mkdirSync('reports', { recursive: true });
    report.policy = await policyMetrics(paths.policy, evaluate, candidate, train);
    report.controlPolicy = await policyMetrics(paths.policy, evaluate, createClassicalEvaluator(control), train);
    const perPhase = PHASES.map(() => ({ samples: 0, baseline: 0, phased: 0 }));
    for await (const row of rows(paths.validation)) {
        if (row.rulesRevision !== RULES_REVISION || !Number.isFinite(row.score) || Math.abs(row.score) >= 3000) continue;
        const p = parsePosition(row.fen), mix = phaseMix(p.pieceCount[0] + p.pieceCount[1]);
        const bucket = perPhase[mix.indexOf(Math.max(...mix))];
        const target = p.sideToMove ? -row.score : row.score;
        bucket.samples++;
        bucket.baseline += Math.abs(evaluate(p) - target);
        bucket.phased += Math.abs(candidate(p) - target);
    }
    report.phaseMAE = Object.fromEntries(perPhase.map((b,i) => [PHASES[i], {
        samples: b.samples, baseline: b.baseline/b.samples, candidate: b.phased/b.samples
    }]));
    fs.writeFileSync(output, JSON.stringify(model,null,2)+'\n');
    report.modelSha256 = sha256(output);
    fs.writeFileSync('reports/phase-validation.json',JSON.stringify(report,null,2)+'\n');
    console.log(report);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
