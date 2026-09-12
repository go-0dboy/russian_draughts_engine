'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Searcher } = require('./fixtures/search-lazy-order.candidate.cjs');
const { Searcher: Reference } = require('./fixtures/search-pre-leaf.reference.cjs');
const { MoveList } = require('../movegen.js');
const { parsePosition } = require('../notation.js');
const { createStrategicEvaluator } = require('../evaluate-strategic.js');
const model = require('../models/eval-strategic-domain-v1.json');

function signature(r) {
    return { lo: r.moveLo, hi: r.moveHi, score: r.score, depth: r.depth, nodes: r.nodes,
        qnodes: r.qnodes, ttHits: r.ttHits, cutoffs: r.cutoffs, pv: r.pv };
}

test('lazy selection preserves every prefix, ties and frozen history scores', () => {
    let seed = 1234567;
    const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    for (const cacheMoveScores of [false, true]) {
        const a = new Reference(1, undefined, { cacheMoveScores });
        const b = new Searcher(1, undefined, { cacheMoveScores });
        for (let sample = 0; sample < 500; sample++) {
            const x = new MoveList(), y = new MoveList();
            x.count = y.count = sample % 257;
            for (let i = 0; i < x.count; i++) {
                x.lo[i] = y.lo[i] = random() & 4095;
                x.hi[i] = y.hi[i] = i % 3 ? 0 : random();
            }
            for (let i = 0; i < 1024; i++) a.history[i] = b.history[i] = random() % 5;
            a.killerLo[2] = b.killerLo[2] = x.lo[2];
            a.killerHi[2] = b.killerHi[2] = x.hi[2];
            a.counterLo[7] = b.counterLo[7] = x.lo[3];
            a.counterHi[7] = b.counterHi[7] = x.hi[3];
            a._order(x, x.lo[0], x.hi[0], 1, x.lo[1], x.hi[1], 7);
            const lazy = b._order(y, y.lo[0], y.hi[0], 1, y.lo[1], y.hi[1], 7, true);
            // Simulate statistics changing during child searches.
            b.history.fill(-1000); b.killerLo.fill(0); b.counterLo.fill(0);
            for (let i = 0; i < y.count; i++) {
                if (lazy) b._pickNext(y, 1, i);
                assert.equal(y.lo[i], x.lo[i], `sample=${sample}, i=${i}`);
                assert.equal(y.hi[i], x.hi[i]);
            }
        }
    }
});

test('lazy ordering preserves tactical signatures including pruning and root diversification', () => {
    const evaluate = createStrategicEvaluator(model);
    for (const options of [{}, { cacheMoveScores: false }, { threatQuiescence: true },
        { historyPenaltyBase: 10, historyPenaltyDepthFactor: 2, futilityPruning: true,
            lateMovePruning: true, historyPruning: true }]) {
        const a = new Reference(4, evaluate, options), b = new Searcher(4, evaluate, options);
        for (const item of require('./tactical.json').cases) {
            a.clear(); b.clear();
            const controls = { depth: item.depth, rootOffset: 2 };
            assert.deepEqual(signature(b.search(parsePosition(item.fen), controls)),
                signature(a.search(parsePosition(item.fen), controls)), item.id);
        }
    }
});

test('finite-time search profile preserves signatures with lazy ordering', () => {
    const evaluate = createStrategicEvaluator(model);
    for (const fen of ['W:Wa3,c3,e3,g3:Bb6,d6,f6,h6', 'W:WKc3,Kg3:BKa7,Ke7']) {
        const a = new Reference(4, evaluate), b = new Searcher(4, evaluate);
        const controls = { depth: 10, timeMs: 60000 };
        assert.deepEqual(signature(b.search(parsePosition(fen), controls)),
            signature(a.search(parsePosition(fen), controls)));
    }
});
