'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { parsePosition } = require('../notation.js');
const { FEATURE_NAMES, extractStrategicFeatures, createStrategicEvaluator } = require('../evaluate-strategic.js');
const model = require('../models/eval-strategic-domain-v1.json');
const { Engine } = require('../engine.js');

test('strategic feature extraction is deterministic and finite', () => {
    const position = parsePosition('W:Wa3,c3,e3,g3:Bb6,d6,f6,h6');
    const first = [...extractStrategicFeatures(position)];
    const second = [...extractStrategicFeatures(position)];
    assert.deepEqual(first, second);
    assert.equal(first.length, FEATURE_NAMES.length);
    assert.ok(first.every(Number.isFinite));
});

test('strategic evaluator keeps side-to-move perspective', () => {
    const evaluate = createStrategicEvaluator(model);
    const white = evaluate(parsePosition('W:Wc3,e3:Bb6,d6'));
    const black = evaluate(parsePosition('B:Wc3,e3:Bb6,d6'));
    assert.ok(Number.isInteger(white));
    assert.ok(Number.isInteger(black));
    assert.equal(white + black, model.psqt.tempo * 2);
});

test('Engine loads the accepted strategic EvalFile', () => {
    const engine = new Engine({ book: false, tablebase: false });
    engine.loadEval(path.resolve(__dirname, '../models/eval-strategic-domain-v1.json'));
    assert.equal(engine.nnue, null);
    assert.ok(engine.classicalEvaluator?.incrementalPieceSquare);
    assert.ok(engine.search({ depth: 2, useBook: false }).bestMove);
});
