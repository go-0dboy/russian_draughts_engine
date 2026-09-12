'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { BalancedSampler, addWdl } = require('../tools/generate-targets.js');
const { train } = require('../tools/train-nnue-targets.js');
const { NnueEvaluator, FEATURE_SIDE_RELATIVE } = require('../nnue.js');
const { parsePosition } = require('../notation.js');
const { quantize } = require('../tools/quantize-nnue.js');
const { RULES_REVISION } = require('../tablebase.js');

test('balanced target reservoir retains every score-magnitude bucket', () => {
    const sampler = new BalancedSampler(20, 17);
    const values = [0.1, 0.35, 0.65, 0.95];
    for (let bucket = 0; bucket < values.length; bucket++) for (let i = 0; i < 30; i++)
        sampler.add({ searchTarget: (i & 1 ? -1 : 1) * values[bucket], id: `${bucket}:${i}` });
    const result = sampler.finish();
    assert.equal(result.samples.length, 20);
    assert.deepEqual(result.seenHistogram, [30, 30, 30, 30]);
    assert.deepEqual(result.selectedHistogram, [5, 5, 5, 5]);
});

test('terminal WDL is mixed explicitly into a self-play target', () => {
    const sample = addWdl({ searchTarget: 0.25 }, -1, 0.4, 'no-legal-moves');
    assert.equal(sample.target, -0.25);
    assert.equal(sample.wdl, -1);
    assert.equal(sample.wdlWeight, 0.4);
    assert.equal(sample.terminalReason, 'no-legal-moves');
});

test('mini-batch trainer emits loadable and quantizable side-relative model', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-nnue-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const dataset = path.join(directory, 'tiny.jsonl'), output = path.join(directory, 'model.json');
    const rows = [
        { rulesRevision: RULES_REVISION, fen: 'W:Wc3,e3:Bd6,f6', target: 0.3 },
        { rulesRevision: RULES_REVISION, fen: 'B:Wc3,e3:Bd6,f6', target: 0.2 },
        { rulesRevision: RULES_REVISION, fen: 'W:Wc5:Bd6', target: 0.8 },
        { rulesRevision: RULES_REVISION, fen: 'B:Wc5:Bd6', target: -0.7 }
    ];
    fs.writeFileSync(dataset, rows.concat(rows).map(row => JSON.stringify(row)).join('\n') + '\n');
    const info = await train(dataset, output, { hidden: 4, epochs: 2, rate: 0.002,
        seed: 19, featureSet: FEATURE_SIDE_RELATIVE, batchSize: 4, shuffleBuffer: 4 });
    assert.equal(info.optimizer.name, 'adamw-mini-batch');
    assert.equal(info.positions, 8);
    const model = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(model.inputs, 132); assert.equal(model.format, 'js-russian-draughts-nnue-v2');
    const floatEval = new NnueEvaluator(model), quantEval = new NnueEvaluator(quantize(model));
    const pos = parsePosition(rows[0].fen);
    assert.ok(Number.isFinite(floatEval.evaluate(pos)));
    assert.ok(Math.abs(floatEval.evaluate(pos) - quantEval.evaluate(pos)) <= 2);
});

test('trainer rejects targets produced under an unknown rules revision', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-nnue-stale-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const dataset = path.join(directory, 'stale.jsonl'), output = path.join(directory, 'model.json');
    fs.writeFileSync(dataset, JSON.stringify({ fen: 'W:Wc3:Bd6', target: 0 }) + '\n');
    await assert.rejects(train(dataset, output, { hidden: 4, epochs: 1, rate: 0.002,
        seed: 19, featureSet: FEATURE_SIDE_RELATIVE, batchSize: 1, shuffleBuffer: 1 }),
    /rules revision missing; expected 2/);
});

test('trainer rejects a missing numeric target before corrupting weights', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-nnue-bad-target-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const dataset = path.join(directory, 'bad.jsonl'), output = path.join(directory, 'model.json');
    fs.writeFileSync(dataset, JSON.stringify({ rulesRevision: RULES_REVISION, fen: 'W:Wc3:Bd6' }) + '\n');
    await assert.rejects(train(dataset, output, { hidden: 4, epochs: 1, rate: 0.002,
        seed: 19, featureSet: FEATURE_SIDE_RELATIVE, batchSize: 1, shuffleBuffer: 1 }),
    /target is missing or non-finite/);
});

test('trainer continues from a compatible epoch model', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-nnue-resume-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const dataset = path.join(directory, 'tiny.jsonl'), first = path.join(directory, 'epoch-1.json');
    const second = path.join(directory, 'epoch-2.json');
    fs.writeFileSync(dataset, JSON.stringify({ rulesRevision: RULES_REVISION,
        fen: 'W:Wc3,e3:Bd6,f6', target: 0.3 }) + '\n');
    const common = { hidden: 4, epochs: 1, rate: 0.002, seed: 23,
        featureSet: FEATURE_SIDE_RELATIVE, batchSize: 1, shuffleBuffer: 1 };
    await train(dataset, first, common);
    await train(dataset, second, { ...common, initialModel: first });
    const model = JSON.parse(fs.readFileSync(second, 'utf8'));
    assert.equal(model.training.previousEpochs, 1);
    assert.equal(model.training.totalEpochs, 2);
    assert.equal(model.training.continuedFrom, 'epoch-1.json');
});
