'use strict';
const fs = require('node:fs');
const { parsePosition } = require('../notation');
const { FORMAT, names, extract, createBlockadeEvaluator } = require('../evaluate-blockade');
const { createStrategicEvaluator } = require('../evaluate-strategic');
const { RULES_REVISION } = require('../tablebase');
const { hasCapture } = require('../movegen');

// Coordinate descent for ridge regression with explicit sign constraints.
function fit(rows) {
    const weights = Object.fromEntries(names.map(k => [k,0]));
    const residual = Float64Array.from(rows, r => Math.max(-150,Math.min(150,r.error)));
    for (let epoch = 0; epoch < 100; epoch++) {
        let change = 0;
        for (const k of names) {
            let sum = 0, denom = rows.length / 10;
            for (let i = 0; i < rows.length; i++) {
                const x = rows[i].features[k];
                sum += x * (residual[i] + x * weights[k]);
                denom += x * x;
            }
            const value = k === 'breakout' ? Math.min(10,Math.max(0,sum/denom))
                : Math.max(-10,Math.min(0,sum/denom));
            const delta = value - weights[k];
            for (let i = 0; i < rows.length; i++) residual[i] -= rows[i].features[k] * delta;
            change = Math.max(change, Math.abs(delta));
            weights[k] = value;
        }
        if (change < 1e-7) break;
    }
    return Object.fromEntries(names.map(k => [k, Number(weights[k].toFixed(3))]));
}
const { targetMetrics, policyMetrics } = require('./validate-strategic-eval');
const { sha256 } = require('./sprt-match');

async function main() {
    const base = require('../models/eval-strategic-domain-v1.json');
    const evaluate = createStrategicEvaluator(base);
    const train = 'data/nnue/dataset-v2.train.jsonl', validation = 'data/nnue/dataset-v2.validation.jsonl';
    const policy = 'data/policy/professional-v1.validation.jsonl';
    const seen = new Set(), rows = [];
    for (const line of fs.readFileSync(train,'utf8').trim().split('\n')) {
        const x = JSON.parse(line);
        if (x.rulesRevision !== RULES_REVISION) throw Error('Wrong rules');
        seen.add(x.fen);
        if (!Number.isFinite(x.score) || Math.abs(x.score) >= 3000) continue;
        const p = parsePosition(x.fen);
        if (hasCapture(p,p.sideToMove)) continue;
        rows.push({ features: extract(p), error: x.score - (p.sideToMove ? -1 : 1) * evaluate(p) });
    }
    if (!rows.length) throw Error('No samples');
    for (const line of fs.readFileSync(validation,'utf8').trim().split('\n'))
        if (seen.has(JSON.parse(line).fen)) throw Error('Training and validation overlap');
    const weights = fit(rows);
    const params = { format: FORMAT, version: 1, rulesRevision: RULES_REVISION, base, weights,
        training: { quietOnly: true, constrained: true, train: sha256(train), samples: rows.length, clip: 150, ridge: rows.length/10, maxWeight: 10 } };
    const file = 'models/eval-blockade-v1.json';
    fs.writeFileSync(file,JSON.stringify(params,null,2)+'\n');
    console.log(weights);
    const candidate = createBlockadeEvaluator(params);
    const report = { model: sha256(file), validation: sha256(validation), policyFile: sha256(policy),
        coverage: Object.fromEntries(names.map(k=>[k, rows.filter(x=>x.features[k]).length])),
        targets: await targetMetrics(validation,evaluate,candidate),
        policy: await policyMetrics(policy,evaluate,candidate,seen) };
    fs.mkdirSync('reports',{recursive:true});
    fs.writeFileSync('reports/blockade-training.json',JSON.stringify(report,null,2)+'\n');
    console.log(report);
}
module.exports = { fit };
if (require.main === module) main().catch(e=>{ console.error(e); process.exitCode=1; });
