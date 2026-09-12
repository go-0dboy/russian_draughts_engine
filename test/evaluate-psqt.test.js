'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePosition } = require('../notation.js');
const { FORMAT, BUCKETS, SQUARE_BUCKET, createPsqtEvaluator, extractPsqtFeatures } = require('../evaluate-psqt.js');
const { Engine } = require('../engine.js');
const path = require('node:path');

const model = { format: FORMAT, man: Array.from({ length: BUCKETS }, (_, index) => 100 + index),
    king: Array.from({ length: BUCKETS }, (_, index) => 300 + index), tempo: 2 };

test('PSQT maps all squares into sixteen reflection-symmetric buckets', () => {
    assert.equal(new Set(SQUARE_BUCKET).size, BUCKETS);
    for (let square = 0; square < 32; square++) assert.ok(SQUARE_BUCKET[square] < BUCKETS);
});

test('PSQT evaluation is color-relative and feature-equivalent', () => {
    const evaluate = createPsqtEvaluator(model);
    const white = parsePosition('W:Wc3,Kd4:Bf6,Kh8');
    const black = parsePosition('B:Wc3,Kd4:Bf6,Kh8');
    const features = extractPsqtFeatures(white);
    const weights = [...model.man, ...model.king, model.tempo];
    const dot = features.reduce((sum, value, index) => sum + value * weights[index], 0);
    assert.equal(evaluate(white), dot);
    assert.equal(evaluate(black), -(dot - 2 * model.tempo));
});

test('Engine can load a gated classical EvalFile', () => {
    const engine = new Engine({ book: false, tablebase: false });
    engine.loadEval(path.resolve(__dirname, '../models/eval-psqt-v1.json'));
    assert.equal(engine.nnue, null);
    assert.ok(engine.classicalEvaluator?.incrementalPieceSquare);
    const result = engine.search({ depth: 4, useBook: false });
    assert.ok(result.bestMove);
    engine.clearEval();
    assert.equal(engine.classicalEvaluator, null);
});

test('parallel workers load a classical EvalFile', async () => {
    const modelFile = path.resolve(__dirname, '../models/eval-psqt-v1.json');
    const engine = new Engine({ book: false, tablebase: false, evalFile: modelFile });
    const result = await engine.searchParallel({ depth: 3, threads: 2 });
    assert.ok(result.moveLo || result.moveHi);
    await engine.close();
});
