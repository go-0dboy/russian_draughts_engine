'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { FORMAT, names, extractor, threatened } = require('../evaluate-passage');
const { parsePosition, formatPosition } = require('../notation');
const { createClassicalEvaluator } = require('../evaluator-loader');
const { moves, after } = require('../tools/promotion-suite');
const base = require('../models/eval-strategic-domain-v1.json');
const weights = value => Object.fromEntries(names.map(k => [k,value]));
const get = extractor(weights(1));

test('routes, support and tempo include blockers and the side to move', () => {
    assert.equal(get(parsePosition('W:Wc5:Bh4')).race,1);
    assert.equal(get(parsePosition('B:Wc5:Bh4')).race,-1);
    assert.equal(get(parsePosition('W:Wc5,b4:Bh6')).support,1);
    assert.equal(get(parsePosition('W:Wc5,Kb6,Kd6:B')).route,0);
    assert.equal(get(parsePosition('W:Wc5,Kb6:B')).distance,4);
    assert.equal(get(parsePosition('W:Wa1:B')).route,1);
});

test('direct interception agrees with legal captures for every two-piece placement', () => {
    const squares = require('../types').SQUARE_NAMES;
    for (let i=0; i<32; i++) for (let j=0; j<32; j++) if (i !== j)
        for (const king of [false,true]) {
            const p = parsePosition('B:W'+squares[i]+':B'+(king?'K':'')+squares[j]);
            assert.equal(threatened(i,(1<<i)|(1<<j),p.b[2],p.b[3]),!!moves(p)[0]?.capture);
        }
});

test('sacrifice and fastest route match full enumeration on open cases', () => {
    const race = extractor({race:1});
    for (const item of require('./promotions.json').cases.filter(x=>x.split==='dev')) {
        const p = parsePosition(item.fen);
        const offer = moves(p).some(m => {
            if (m.capture) return false;
            const q = after(p,m), replies = moves(q);
            return replies.length && replies.every(r => (r.hi & (1<<m.to)) && moves(after(q,r)).some(t=>t.promo));
        });
        const f = get(p);
        assert.equal(f.sacrifice,offer ? (p.sideToMove ? -1 : 1) : 0);
        assert.equal(f.race,race(p).race);
        assert.equal(formatPosition(p),item.fen);
    }
});

test('zero weights reproduce the active evaluator and invalid weights fail closed', () => {
    const model = { format: FORMAT, base, weights: weights(0) };
    const a = createClassicalEvaluator(base), b = createClassicalEvaluator(model);
    for (const item of require('./quiet-stability.json')) {
        const p = parsePosition(item.fen);
        assert.equal(a(p),b(p));
    }
    delete model.weights.route;
    assert.throws(()=>createClassicalEvaluator(model),/route/);
});

test('rotation plus color swap negates every passage feature', () => {
    const { SQUARE_NAMES } = require('../types');
    for (const x of require('./quiet-stability.json')) {
        const [side,w,b] = x.fen.split(':');
        const rotate = pieces => pieces.slice(1).replace(/[a-h][1-8]/g, s => SQUARE_NAMES[31-SQUARE_NAMES.indexOf(s)]);
        const original = get(parsePosition(x.fen));
        const other = get(parsePosition((side === 'W' ? 'B' : 'W') + ':W' + rotate(b) + ':B' + rotate(w)));
        for (const k of names) assert.equal(original[k] + other[k],0,k);
    }
});

test('trained models agree with the general feature calculation across all material counts', () => {
    const baseEval = createClassicalEvaluator(base);
    const models = ['full','race'].map(k => require('../models/eval-passage-' + k + '-v1.json'));
    const evaluators = models.map(createClassicalEvaluator);
    const { Position } = require('../position');
    let seed = 42;
    for (let game = 0; game < 30; game++) {
        const p = new Position();
        p.initializePosition();
        for (let i = 0; i < 80; i++) {
            const legal = moves(p);
            if (!legal.length) break;
            const f = get(p);
            for (const [index,m] of models.entries()) {
                const correction = names.reduce((sum,k) => sum + m.weights[k] * f[k],0);
                assert.equal(evaluators[index](p),baseEval(p) + Math.round(correction * (p.sideToMove ? -1 : 1)));
            }
            seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
            const move = legal[seed % legal.length];
            p.doMove64(move.lo,move.hi);
        }
    }
});

test('restricted fit leaves disabled features at zero and bounds corrections', () => {
    const { fit } = require('../tools/train-passage');
    const rows = [{ features: { race: 1 }, error: 500 }];
    assert.deepEqual(fit(rows,['race']), { ...weights(0), race: 10 });
});
