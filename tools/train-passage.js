'use strict';

const fs = require('node:fs');
const { FORMAT, names, extractor, createPassageEvaluator } = require('../evaluate-passage');
const { createStrategicEvaluator } = require('../evaluate-strategic');
const { parsePosition } = require('../notation');
const { solve } = require('./train-psqt');
const { targetMetrics, policyMetrics } = require('./validate-strategic-eval');
const { RULES_REVISION } = require('../tablebase');
const { sha256 } = require('./sprt-match');

const files = {
    base: 'models/eval-strategic-domain-v1.json',
    train: 'data/nnue/dataset-v2.train.jsonl',
    validation: 'data/nnue/dataset-v2.validation.jsonl',
    policy: 'data/policy/professional-v1.validation.jsonl'
};
const base = require('../models/eval-strategic-domain-v1.json');
const evaluate = createStrategicEvaluator(base);
const all = extractor(Object.fromEntries(names.map(k => [k,1])));

function fit(rows, active) {
    const n = active.length;
    const matrix = Array.from({ length: n }, () => new Float64Array(n));
    const rhs = new Float64Array(n);
    for (const { features, error } of rows) {
        for (let i = 0; i < n; i++) {
            const xi = features[active[i]];
            rhs[i] += xi * Math.max(-150, Math.min(150,error));
            for (let j = 0; j < n; j++) matrix[i][j] += xi * features[active[j]];
        }
    }
    const weights = Object.fromEntries(names.map(k => [k,0]));
    const ridge = rows.length / 10;
    for (let i = 0; i < n; i++) matrix[i][i] += ridge;
    const solution = solve(matrix,rhs);
    active.forEach((k,i) => { weights[k] = Math.round(1000 * Math.max(-10,Math.min(10,solution[i]))) / 1000; });
    return weights;
}

async function main() {
    const hashes = Object.fromEntries(Object.entries(files).map(([k,v]) => [k,sha256(v)]));
    const rows = [], seen = new Set();
    for (const line of fs.readFileSync(files.train,'utf8').trim().split('\n')) {
        const x = JSON.parse(line);
        if (x.rulesRevision !== RULES_REVISION) throw Error('Wrong rules');
        seen.add(x.fen);
        if (!Number.isFinite(x.score) || Math.abs(x.score) >= 3000) continue;
        const p = parsePosition(x.fen);
        rows.push({ features: all(p), error: x.score - (p.sideToMove ? -1 : 1) * evaluate(p) });
    }
    if (!rows.length) throw Error('Empty training set');
    for (const line of fs.readFileSync(files.validation,'utf8').trim().split('\n'))
        if (seen.has(JSON.parse(line).fen)) throw Error('Training and validation overlap');
    const report = { hashes, samples: rows.length, results: {} };
    fs.mkdirSync('reports',{recursive:true});
    for (const [name, active] of Object.entries({ full: names, race: ['race'] })) {
        const weights = fit(rows,active);
        const params = { format: FORMAT, version: 1, rulesRevision: RULES_REVISION, base, weights,
            training: { train: hashes.train, base: hashes.base, samples: rows.length,
                clip: 150, ridge: rows.length/10, maxWeight: 10, active } };
        const candidate = createPassageEvaluator(params);
        const file = 'models/eval-passage-' + name + '-v1.json';
        fs.writeFileSync(file,JSON.stringify(params,null,2)+'\n');
        const targets = await targetMetrics(files.validation,evaluate,candidate);
        const policy = await policyMetrics(files.policy,evaluate,candidate,seen);
        report.results[name] = { weights, targets, policy, modelSha256: sha256(file) };
        console.log(name,weights,targets,policy);
    }
    fs.writeFileSync('reports/passage-training.json', JSON.stringify(report,null,2)+'\n');
}
module.exports = { fit };
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
