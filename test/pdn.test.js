'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { tokenizeMovetext, replayGame } = require('../pdn.js');
const { parsePosition, formatPosition } = require('../notation.js');
const { NnueEvaluator, NnuePosition } = require('../nnue.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { quantize } = require('../tools/quantize-nnue.js');
const { RULES_REVISION } = require('../tablebase.js');

test('PDN tokenizer ignores comments, NAGs and variations', () => {
    const parsed = tokenizeMovetext('1. c3-b4 {note} b6-c5 $3 (1... b6-a5) 2. b4-a5 2-0');
    assert.deepEqual(parsed.moves, ['c3-b4', 'b6-c5', 'b4-a5']);
    assert.equal(parsed.result, '2-0');
    assert.equal(parsed.annotations[0].raw, 'note');
    assert.deepEqual(parsed.annotations[1].nags, [3]);
});

test('numeric PDN FEN maps to internal 1..32 numbering', () => {
    const pos = parsePosition('B:WK32,18:B3,K12');
    assert.equal(formatPosition(pos), 'B:Wd4,Kg1:Bf8,Kh6');
});

test('PDN main line replays from initial position', () => {
    const game = { headers: {}, moves: ['c3-b4', 'b6-c5', 'b4-a5'], result: '*' };
    assert.equal(replayGame(game).ok, true);
});

test('NNUE model format evaluates without allocation-visible state leaks', () => {
    const hidden = 2;
    const model = { format: 'js-russian-draughts-nnue-v1', rulesRevision: RULES_REVISION, inputs: 129, hidden,
        inputWeights: Array(129 * hidden).fill(0), hiddenBias: [0, 0],
        outputWeights: [0, 0], outputBias: 0 };
    const nnue = new NnueEvaluator(model), pos = parsePosition('W:W22:B11');
    assert.equal(nnue.evaluate(pos), 0);
    assert.equal(nnue.evaluate(pos), 0);
});

test('NNUE runtime rejects a model without current rules provenance', () => {
    assert.throws(() => new NnueEvaluator({ format: 'js-russian-draughts-nnue-v1',
        inputs: 129, hidden: 1, inputWeights: Array(129).fill(0), hiddenBias: [0],
        outputWeights: [0], outputBias: 0 }), /rules revision missing; expected 2/);
});

test('incremental NNUE accumulator matches full refresh through make/undo', () => {
    const hidden = 4, weights = Array(129 * hidden).fill(0).map((_, i) => ((i * 17) % 23 - 11) / 100);
    const model = { format: 'js-russian-draughts-nnue-v1', rulesRevision: RULES_REVISION, inputs: 129, hidden,
        inputWeights: weights, hiddenBias: [0.1, -0.2, 0.3, -0.4],
        outputWeights: [0.5, -0.4, 0.3, -0.2], outputBias: 0.1 };
    const nnue = new NnueEvaluator(model), base = parsePosition('W:W22,23,24:B9,10,11');
    const pos = NnuePosition.from(base, nnue), list = new MoveList(), start = nnue.evaluate(pos);
    for (let ply = 0; ply < 20; ply++) {
        generateAllMoves(pos, pos.sideToMove, list); if (!list.count) break;
        pos.doMove64(list.lo[ply % list.count], list.hi[ply % list.count]);
        const reference = NnuePosition.from(pos, nnue); reference.nnueEvaluator = null;
        assert.equal(nnue.evaluate(pos), nnue.evaluate(reference), `ply ${ply + 1}`);
    }
    while (pos.historyPly()) pos.undoMove();
    assert.equal(nnue.evaluate(pos), start);
});

test('Int16/Int32 NNUE stays close to float model', () => {
    const hidden = 4, model = { format: 'js-russian-draughts-nnue-v1', rulesRevision: RULES_REVISION, inputs: 129, hidden,
        inputWeights: Array(129 * hidden).fill(0).map((_, i) => Math.sin(i) * 0.03),
        hiddenBias: [0.1, 0.2, -0.1, 0.05], outputWeights: [0.4, -0.2, 0.3, 0.1], outputBias: -0.03 };
    const floatEval = new NnueEvaluator(model), quantEval = new NnueEvaluator(quantize(model));
    const pos = parsePosition('B:W18,K22:B7,K11');
    assert.ok(Math.abs(floatEval.evaluate(pos) - quantEval.evaluate(pos)) <= 2);
    const incremental = NnuePosition.from(pos, quantEval);
    assert.equal(quantEval.evaluate(incremental), quantEval.evaluate(pos));
});

test('side-relative factorized NNUE keeps both perspective accumulators exact', () => {
    const hidden = 4, inputs = 132;
    const model = { format: 'js-russian-draughts-nnue-v2', rulesRevision: RULES_REVISION, featureSet: 'side-relative-factorized-v2',
        inputs, hidden, inputWeights: Array(inputs * hidden).fill(0).map((_, i) => Math.sin(i * 0.7) * 0.02),
        hiddenBias: [0.1, -0.1, 0.2, -0.2], outputWeights: [0.3, -0.4, 0.2, 0.1], outputBias: 0.03 };
    const floatEval = new NnueEvaluator(model), quantEval = new NnueEvaluator(quantize(model));
    const base = parsePosition('W:W22,23,K24:B9,K10,11');
    for (const evaluator of [floatEval, quantEval]) {
        const pos = NnuePosition.from(base, evaluator), list = new MoveList();
        const initial = evaluator.evaluate(pos);
        for (let ply = 0; ply < 16; ply++) {
            generateAllMoves(pos, pos.sideToMove, list); if (!list.count) break;
            pos.doMove64(list.lo[ply % list.count], list.hi[ply % list.count]);
            const reference = NnuePosition.from(pos, evaluator); reference.nnueEvaluator = null;
            assert.equal(evaluator.evaluate(pos), evaluator.evaluate(reference), `relative ply ${ply + 1}`);
        }
        while (pos.historyPly()) pos.undoMove();
        assert.equal(evaluator.evaluate(pos), initial);
    }
    assert.ok(Math.abs(floatEval.evaluate(base) - quantEval.evaluate(base)) <= 2);
});

test('NNUE accumulator stays exact after public position mutators', () => {
    const hidden = 4, inputs = 132;
    const model = { format: 'js-russian-draughts-nnue-v2', rulesRevision: RULES_REVISION, featureSet: 'side-relative-factorized-v2',
        inputs, hidden, inputWeights: Array(inputs * hidden).fill(0).map((_, i) => Math.cos(i * 0.3) * 0.02),
        hiddenBias: [0.1, -0.1, 0.2, -0.2], outputWeights: [0.3, -0.4, 0.2, 0.1], outputBias: 0.03 };
    const evaluator = new NnueEvaluator(model);
    const pos = NnuePosition.from(parsePosition('W:W22,K24:B9,K11'), evaluator);
    pos.clearSquare(21);
    pos.setPiece(17, 1);
    pos.setSideToMove(1);
    const reference = NnuePosition.from(pos, evaluator);
    reference.nnueEvaluator = null;
    assert.equal(evaluator.evaluate(pos), evaluator.evaluate(reference));
});
