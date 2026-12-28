'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { phaseMix, PHASES, FEATURE_NAMES } = require('../evaluate-strategic');
const { createClassicalEvaluator } = require('../evaluator-loader');
const { parsePosition } = require('../notation');
const { SearchPosition } = require('../position');
const { moves } = require('../tools/promotion-suite');
const base = require('../models/eval-strategic-domain-v1.json');
const model = require('../models/eval-strategic-phase-v1.json');

test('phase interpolation saturates and weights sum to one', () => {
    for (let n = 0; n <= 32; n++) {
        const w = phaseMix(n);
        assert.equal(w.reduce((a,b) => a+b), 1);
        assert.ok(w.every(x => x >= 0));
    }
    assert.deepEqual(phaseMix(4),[1,0,0]);
    assert.deepEqual(phaseMix(14),[0,1,0]);
    assert.deepEqual(phaseMix(24),[0,0,1]);
    assert.deepEqual(phaseMix(18),[0,0.5,0.5]);
});

test('phase model keeps the PSQT and matches v1 with identical weights', () => {
    assert.deepEqual(model.psqt, base.psqt);
    const flat = createClassicalEvaluator({ ...model, phases: Object.fromEntries(PHASES.map(k=>[k,base.weights])) });
    const original = createClassicalEvaluator(base);
    const candidate = createClassicalEvaluator(model);
    for (const x of require('./quiet-combinations.json').cases) {
        const p = parsePosition(x.fen);
        const q = SearchPosition.from(p, candidate.incrementalPieceSquare);
        const expected = candidate(p);
        assert.equal(flat(p),original(p));
        for (const {lo,hi} of moves(p)) {
            p.doMove64(lo,hi);
            q.doMove64(lo,hi);
            assert.equal(flat(p),original(p));
            assert.equal(candidate(q),candidate(p));
            p.undoMove();
            q.undoMove();
            assert.equal(candidate(q),expected);
        }
    }
});

test('phase loader rejects missing and invalid weights', () => {
    for (const phase of PHASES) {
        for (const name of FEATURE_NAMES) {
            const broken = structuredClone(model);
            broken.phases[phase][name] = NaN;
            assert.throws(() => createClassicalEvaluator(broken), /Missing strategic weight/);
        }
    }
});
