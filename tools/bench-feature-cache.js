'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { policyRows } = require('../test/fixtures/policy-cache-data.cjs');
const { policyFit } = require('./train-strategic-eval.js');
const { FEATURE_NAMES } = require('../evaluate-strategic.js');
const model = require('../models/eval-strategic-domain-v1.json');

async function main() {
    const runs = Number(process.argv[2] || 3);
    if (!Number.isSafeInteger(runs) || runs < 3) throw new Error('At least 3 runs required');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feature-cache-bench-'));
    const source = path.join(dir, 'policy.jsonl');
    fs.writeFileSync(source, policyRows(1500).map(row => JSON.stringify(row)).join('\n'));
    const options = { epochs: 5, batchSize: 256, temperature: 50, rate: 2, l2: 0.5 };
    const initial = FEATURE_NAMES.map(name => model.weights[name]), samples = [];
    let expected;
    for (let run = 0; run < runs; run++) {
        const featureCache = path.join(dir, `cache-${run}`), row = { run: run + 1 };
        const sequence = run % 2 ? ['buildAndTrain', 'reused', 'uncached'] : ['uncached', 'buildAndTrain', 'reused'];
        for (const mode of sequence) {
            const start = performance.now();
            const result = await policyFit(source, model.psqt, initial,
                mode === 'uncached' ? options : { ...options, featureCache });
            row[mode] = performance.now() - start;
            if (expected) assert.deepEqual(result, expected); else expected = result;
        }
        samples.push(row); console.error(JSON.stringify(row));
    }
    const median = key => samples.map(row => row[key]).sort((a, b) => a - b)[runs >>> 1];
    const medians = Object.fromEntries(['uncached', 'buildAndTrain', 'reused'].map(key => [key, median(key)]));
    const report = { format: 'strategic-feature-cache-bench-v1', date: new Date().toISOString(), node: process.version,
        rows: 1500, epochs: options.epochs, runs, samples, medians,
        buildSpeedup: medians.uncached / medians.buildAndTrain,
        reuseSpeedup: medians.uncached / medians.reused, exactWeightsLossAndCounters: true };
    if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(report, null, 2));
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
