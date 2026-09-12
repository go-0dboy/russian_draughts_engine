'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Searcher } = require('./fixtures/search-leaf.candidate.cjs');
const { Searcher: Reference } = require('./fixtures/search-pre-leaf.reference.cjs');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { generateAllMoves: generateCandidate, hasQuietMove, hasCapture } = require('./fixtures/movegen-leaf.candidate.cjs');
const { parsePosition } = require('../notation.js');
const { createStrategicEvaluator } = require('../evaluate-strategic.js');
const model = require('../models/eval-strategic-domain-v1.json');
const { Position } = require('../position.js');

function signature(r) {
    return { moveLo: r.moveLo, moveHi: r.moveHi, score: r.score, depth: r.depth,
        nodes: r.nodes, qnodes: r.qnodes, ttHits: r.ttHits, tbHits: r.tbHits,
        cutoffs: r.cutoffs, pv: r.pv };
}

test('capture-only generation exactly preserves complete chains and quiet mobility', () => {
    let seed = 123456789;
    const random = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
    const full = new MoveList(), captures = new MoveList();
    for (let n = 0; n < 10000; n++) {
        const pos = { b: new Uint32Array(4) };
        for (let square = 0; square < 32; square++) {
            const piece = random() % 10;
            if (piece < 4) pos.b[piece] |= 1 << square;
        }
        for (const color of [0, 1]) {
            generateAllMoves(pos, color, full);
            generateCandidate(pos, color, captures, true);
            const isCapture = full.count > 0 && !!(full.lo[0] & (1 << 10));
            assert.equal(captures.count > 0, isCapture);
            assert.equal(hasCapture(pos, color), isCapture);
            if (isCapture) {
                assert.deepEqual(captures.lo.slice(0, captures.count), full.lo.slice(0, full.count));
                assert.deepEqual(captures.hi.slice(0, captures.count), full.hi.slice(0, full.count));
            } else assert.equal(hasQuietMove(pos, color), full.count > 0);
        }
    }
});

test('leaf optimization preserves all tactical search signatures and threat quiescence', () => {
    const evaluate = createStrategicEvaluator(model);
    for (const threatQuiescence of [false, true]) {
        const a = new Reference(4, evaluate, { threatQuiescence });
        const b = new Searcher(4, evaluate, { threatQuiescence });
        for (const item of require('./tactical.json').cases) {
            a.clear(); b.clear();
            assert.deepEqual(signature(b.search(parsePosition(item.fen), { depth: item.depth })),
                signature(a.search(parsePosition(item.fen), { depth: item.depth })), item.id);
        }
    }
});

test('negative and zero-depth leaves preserve blockade, promotion and captures', () => {
    for (const fen of ['W:Wa7:Bb8', 'B:Wa1:Bb2', 'W:WKa1:Bb2,c3',
        'W:Wc3:Bb4', 'W:We5:Bf6,h6', 'B:WKc3:BKf6', 'W:W:Bb6']) {
        for (const depth of [-1, 0]) for (const threatQuiescence of [false, true]) {
            const a = new Reference(1, undefined, { threatQuiescence });
            const b = new Searcher(1, undefined, { threatQuiescence });
            a.deadline = b.deadline = Infinity;
            assert.equal(b._negamax(parsePosition(fen), depth, -32000, 32000, 1, true, 0),
                a._negamax(parsePosition(fen), depth, -32000, 32000, 1, true, 0), `${fen}, depth=${depth}`);
            assert.equal(b.nodes, a.nodes); assert.equal(b.qnodes, a.qnodes);
        }
    }
});

test('reachable positions preserve fixed-depth and finite-time-profile search', () => {
    const pos = new Position(); pos.initializePosition();
    const moves = new MoveList(), evaluate = createStrategicEvaluator(model);
    const a = new Reference(4, evaluate), b = new Searcher(4, evaluate);
    for (let ply = 0; ply < 32; ply++) {
        generateAllMoves(pos, pos.sideToMove, moves);
        if (!moves.count) break;
        const selected = (ply * 13 + 7) % moves.count;
        pos.doMove64(moves.lo[selected], moves.hi[selected]);
        if (ply % 4) continue;
        for (const timeMs of [Infinity, 60000]) {
            a.clear(); b.clear();
            assert.deepEqual(signature(b.search(pos, { depth: 6, timeMs })),
                signature(a.search(pos, { depth: 6, timeMs })), `ply=${ply}, timeMs=${timeMs}`);
        }
    }
});
