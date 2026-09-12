'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { createPsqtEvaluator } = require('../evaluate-psqt.js');
const { FORMAT, FEATURE_NAMES, extractStrategicFeatures, createStrategicEvaluator } = require('../evaluate-strategic.js');
const { solve } = require('./train-psqt.js');
const { RULES_REVISION } = require('../tablebase.js');

async function deepFit(targetFile, psqt, options) {
    const n = FEATURE_NAMES.length, normal = Array.from({ length: n }, () => new Float64Array(n));
    const rhs = new Float64Array(n), features = new Float64Array(n), base = createPsqtEvaluator(psqt);
    let samples = 0, skipped = 0;
    const reader = readline.createInterface({ input: fs.createReadStream(targetFile), crlfDelay: Infinity });
    for await (const line of reader) {
        if (!line.trim()) continue;
        const sample = JSON.parse(line);
        if (sample.rulesRevision !== RULES_REVISION || !Number.isFinite(sample.score) || Math.abs(sample.score) >= 3000) {
            skipped++; continue;
        }
        const position = parsePosition(sample.fen), sign = position.sideToMove === 0 ? 1 : -1;
        extractStrategicFeatures(position, features);
        const residual = sample.score - sign * base(position);
        const weight = sample.source === 'selfplay' ? options.selfPlayWeight : 1;
        for (let i = 0; i < n; i++) {
            rhs[i] += weight * features[i] * residual;
            for (let j = 0; j <= i; j++) normal[i][j] += weight * features[i] * features[j];
        }
        samples++;
    }
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) normal[j][i] = normal[i][j];
    for (let i = 0; i < n; i++) normal[i][i] += options.ridge;
    return { weights: solve(normal, rhs), samples, skipped };
}

async function policyFit(policyFile, psqt, initial, options) {
    if (options.featureCache)
        return require('./strategic-feature-cache.js').policyFitCached(policyFile, psqt, initial, options);
    const n = FEATURE_NAMES.length, weights = Float64Array.from(initial), gradient = new Float64Array(n);
    const list = new MoveList(), base = createPsqtEvaluator(psqt);
    const white = new Float64Array(n), black = new Float64Array(n);
    const logits = new Float64Array(list.lo.length);
    const local = Array.from({ length: list.lo.length }, () => new Float64Array(n));
    let positions = 0, moves = 0, visits = 0, batch = 0, loss = 0;
    for (let epoch = 0; epoch < options.epochs; epoch++) {
        const reader = readline.createInterface({ input: fs.createReadStream(policyFile), crlfDelay: Infinity });
        for await (const line of reader) {
            if (!line.trim()) continue;
            const item = JSON.parse(line), position = parsePosition(item.fen), moverSign = position.sideToMove === 0 ? 1 : -1;
            generateAllMoves(position, position.sideToMove, list);
            if (list.count <= 1) continue;
            const targets = new Map(item.moves.map(move => [`${move.lo >>> 0}:${move.hi >>> 0}`, move.policy]));
            let max = -Infinity;
            for (let move = 0; move < list.count; move++) {
                position.doMove64(list.lo[move], list.hi[move]);
                const f = extractStrategicFeatures(position, local[move], white, black), baseMover = base(position);
                position.undoMove();
                let score = -baseMover;
                for (let i = 0; i < n; i++) score += moverSign * f[i] * weights[i];
                logits[move] = score / options.temperature; if (logits[move] > max) max = logits[move];
            }
            let sum = 0;
            for (let move = 0; move < list.count; move++) sum += logits[move] = Math.exp(logits[move] - max);
            const importance = Math.min(3, Math.log2(1 + item.visits));
            for (let move = 0; move < list.count; move++) {
                const key = `${list.lo[move] >>> 0}:${list.hi[move] >>> 0}`;
                const target = targets.get(key) || 0, predicted = logits[move] / sum;
                if (target) loss -= importance * target * Math.log(Math.max(1e-12, predicted));
                const common = importance * (predicted - target) * moverSign / options.temperature;
                for (let i = 0; i < n; i++) gradient[i] += common * local[move][i];
            }
            positions++; moves += list.count; visits += item.visits; batch++;
            if (batch === options.batchSize) {
                for (let i = 0; i < n; i++) {
                    gradient[i] += options.l2 * (weights[i] - initial[i]);
                    weights[i] = Math.max(-40, Math.min(40, weights[i] - options.rate * gradient[i] / batch));
                    gradient[i] = 0;
                }
                batch = 0;
            }
        }
        if (batch) {
            for (let i = 0; i < n; i++) {
                gradient[i] += options.l2 * (weights[i] - initial[i]);
                weights[i] = Math.max(-40, Math.min(40, weights[i] - options.rate * gradient[i] / batch));
                gradient[i] = 0;
            }
            batch = 0;
        }
    }
    return { weights, positions, moves, visits, crossEntropy: loss / Math.max(1, positions) };
}

async function train(targetFile, policyFile, psqtFile, output, options) {
    const psqt = JSON.parse(fs.readFileSync(psqtFile, 'utf8'));
    const deep = await deepFit(targetFile, psqt, options);
    const policy = await policyFit(policyFile, psqt, deep.weights, options);
    const weights = Object.fromEntries(FEATURE_NAMES.map((name, index) =>
        [name, Number(policy.weights[index].toFixed(4))]));
    const model = { format: FORMAT, version: 1, rulesRevision: RULES_REVISION, psqt, weights,
        training: { targets: path.basename(targetFile), policy: path.basename(policyFile),
            deepSamples: deep.samples, deepSkipped: deep.skipped, policyPositions: policy.positions,
            policyMoves: policy.moves, policyVisits: policy.visits,
            policyCrossEntropy: policy.crossEntropy, options } };
    createStrategicEvaluator(model);
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(model, null, 2) + '\n'); fs.renameSync(temp, output);
    return model;
}

async function main() {
    const target = path.resolve(process.argv[2] || 'data/nnue/dataset-v2.train.jsonl');
    const policy = path.resolve(process.argv[3] || 'data/policy/professional-v1.train.jsonl');
    const psqt = path.resolve(process.argv[4] || 'models/eval-psqt-v1.json');
    const output = path.resolve(process.argv[5] || 'models/eval-strategic-v1.json');
    const options = { ridge: Number(process.argv[6] || 200), selfPlayWeight: 0.25,
        epochs: Number(process.argv[7] || 1), temperature: 50, batchSize: 256,
        rate: Number(process.argv[8] ?? 2), l2: 0.5 };
    if (process.argv[9]) options.featureCache = path.resolve(process.argv[9]);
    const model = await train(target, policy, psqt, output, options);
    console.log(JSON.stringify({ ...model, psqt: undefined }, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { deepFit, policyFit, train };
