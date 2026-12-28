'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extract, names } = require('../evaluate-blockade');
const { createClassicalEvaluator } = require('../evaluator-loader');
const { parsePosition } = require('../notation');
const { moves, after, key } = require('../tools/promotion-suite');
const { SQUARE_NAMES } = require('../types');
const { popcount } = require('../bitboard');
const model = require('../models/eval-blockade-v1.json');
const { cases } = require('./blockade.json');

test('PDN examples have legal choices, distinct boards and balanced groups', () => {
    assert.equal(cases.length,60);
    assert.equal(new Set(cases.map(x=>x.gameId)).size,60);
    assert.equal(new Set(cases.map(x=>key(x.fen))).size,60);
    for (const kind of ['locked','oneExit','capture']) for (const color of [0,1])
        assert.equal(cases.filter(x=>x.kind === kind && x.color === color).length,10);
    for (const x of cases) {
        const p = parsePosition(x.fen), details = [];
        extract(p,{},details);
        assert.ok(details.some(d=>d.group === x.group && d.holders === x.holders &&
            d.safe === x.safe && d.capture === x.capture && d.color === x.color));
        assert.ok(x.size >= 4 && x.size === popcount(x.group) && x.cost <= 2 && x.cost === popcount(x.holders));
        const legal = moves(p);
        assert.ok(legal.some(m=>m.text === x.played));
        const groupMoves = legal.filter(m=>x.group & (1 << m.from));
        assert.equal(groupMoves.some(m=>m.capture),x.kind === 'capture');
        if (x.capture) continue;
        let safe = 0;
        for (const m of groupMoves) {
            const q = after(p,m);
            if (!moves(q).some(r=>r.hi & (1 << m.to))) safe |= 1 << m.to;
        }
        assert.equal(safe >>> 0,x.safe);
    }
});

test('rotation with color swap reverses blockade features', () => {
    const rotate = field => field.slice(1).replace(/[a-h][1-8]/g,s=>SQUARE_NAMES[31-SQUARE_NAMES.indexOf(s)]);
    for (const x of cases) {
        const [turn,w,b] = x.fen.split(':');
        const a = extract(parsePosition(x.fen));
        const z = extract(parsePosition((turn === 'W' ? 'B' : 'W') + ':W' + rotate(b) + ':B' + rotate(w)));
        for (const k of names) assert.equal(a[k]+z[k],0);
    }
});

test('zero weights match baseline and the trained model respects sign constraints', () => {
    const a = createClassicalEvaluator(model.base);
    const b = createClassicalEvaluator({...model, weights:Object.fromEntries(names.map(k=>[k,0]))});
    for (const x of cases) assert.equal(a(parsePosition(x.fen)),b(parsePosition(x.fen)));
    for (const k of names) assert.ok(k==='breakout' ? model.weights[k]>=0 : model.weights[k]<=0);
    assert.throws(()=>createClassicalEvaluator({...model,weights:{}}),/weight/);
});

test('the last exit is unsafe even when taken later in a triple capture', () => {
    for (const [fen, move] of [
        ['W:Wa5,b4,f4,a3,e3,g3,b2,h2,a1,e1,g1:Bb8,d8,h8,a7,c7,g7,b6,d6,h6,e5,h4','b2-c3'],
        ['W:Wb4,d4,a3,f2,h2,e1,g1:Bf8,a7,c7,h6,a5,g5,f4,h4','e1-d2']
    ]) {
        const p = parsePosition(fen), details = [];
        const m = moves(p).find(m=>m.text === move);
        assert.ok(moves(after(p,m)).some(r=>r.count===3 && (r.hi & (1 << m.to))));
        extract(p,{},details);
        assert.ok(details.some(d=>d.color===0 && (d.group & (1 << m.from)) && !d.safe && !d.capture));
    }
});
