'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { parsePosition } = require('../notation');
const { key, classify } = require('../tools/promotion-suite');
const { TablebaseSet } = require('../tablebase-set');
const { sha256 } = require('../tools/sprt-match');
const suite = require('./promotions.json');
const manifest = 'tablebases/endgames-large/tablebases.json';

test('promotion split is balanced and disjoint by game and normalized board', () => {
    assert.equal(sha256('test/promotions.json'), 'c9aa329495a024b3ada3b0175b1674c1093b1b417e89542802a00b4a92b290ec');
    assert.equal(key('W:WKh8,e7:Be3'), key('B:Wd6:BKa1,d2'));
    assert.equal(new Set(suite.cases.map(x => x.gameId)).size, 90);
    assert.equal(new Set(suite.cases.map(x => key(x.fen))).size, 90);
    for (const group of ['free', 'intercept', 'sacrifice'])
        for (const color of ['W', 'B'])
            for (const split of ['dev', 'holdout'])
                assert.equal(suite.cases.filter(x => x.group === group && x.fen[0] === color &&
                    x.split === split).length, split === 'dev' ? 10 : 5);
    for (const x of suite.cases) {
        assert.ok(Object.hasOwn(x.outcomes, x.played));
        assert.equal(Math.max(...Object.values(x.outcomes)), x.wdl);
        assert.ok(Math.min(...Object.values(x.outcomes)) < x.wdl);
        assert.deepEqual(Object.keys(x.outcomes).filter(m => x.outcomes[m] === x.wdl), x.best);
    }
});

test('recompute every promotion label with original four-piece bases', {
    skip: !fs.existsSync(manifest) || sha256(manifest) !== suite.manifestSha256 ||
        JSON.parse(fs.readFileSync(manifest)).shards.some(s => !fs.existsSync('tablebases/endgames-large/' + s.file))
}, () => {
    const tb = TablebaseSet.load(manifest);
    try {
        for (const { gameId, ply, played, split, fen, ...label } of suite.cases)
            assert.deepEqual(classify(parsePosition(fen), tb).find(x => x.group === label.group), label);
    } finally { tb.close(); }
});

const captures = require('./promotion-captures.json');
const { moves, after } = require('../tools/promotion-suite');

test('capture choices are legal, unique and disjoint from the quiet suite', () => {
    assert.equal(sha256('test/promotion-captures.json'), 'cdf70adaf535d6b25a525f2dc0e5b9eb65951dde1b9ae887948447628591b911');
    const all = [...suite.cases, ...captures.cases];
    assert.equal(new Set(all.map(x => x.gameId)).size, 129);
    assert.equal(new Set(all.map(x => key(x.fen))).size, 129);
    assert.equal(captures.cases.filter(x => x.split === 'holdout').length, 12);
    for (const x of captures.cases) {
        let p = parsePosition(x.fen);
        assert.equal(p.pieceCount[0] + p.pieceCount[1], x.pieces);
        assert.ok(x.pieces >= 5 && x.pieces <= 9 && Object.hasOwn(x.outcomes, x.played));
        assert.ok(x.line.some(m => m.includes('[D]')));
        for (const text of x.line) {
            const m = moves(p).find(m => m.text === text);
            assert.ok(m?.capture);
            p = after(p, m);
        }
        assert.ok(p.pieceCount[0] + p.pieceCount[1] <= 4);
    }
});

test('verify capture outcomes from the root player perspective', {
    skip: !fs.existsSync(manifest) || sha256(manifest) !== captures.manifestSha256 ||
        JSON.parse(fs.readFileSync(manifest)).shards.some(s => !fs.existsSync('tablebases/endgames-large/' + s.file))
}, () => {
    const tb = TablebaseSet.load(manifest);
    function minimax(p, side) {
        const hit = tb.probeScore(p);
        if (hit) return (side === p.sideToMove ? hit.wdl : -hit.wdl) || 0;
        const legal = moves(p);
        assert.ok(legal.length && legal.every(m => m.capture));
        const scores = legal.map(m => minimax(after(p, m), side));
        return side === p.sideToMove ? Math.max(...scores) : Math.min(...scores);
    }
    try {
        for (const x of captures.cases) {
            const p = parsePosition(x.fen);
            const scores = Object.fromEntries(moves(p).map(m => [m.text, minimax(after(p, m), p.sideToMove)]));
            assert.deepEqual(scores, x.outcomes);
            assert.equal(Math.max(...Object.values(scores)), x.wdl);
            assert.ok(Math.min(...Object.values(scores)) < x.wdl);
            assert.deepEqual(Object.keys(scores).filter(k => scores[k] === x.wdl), x.best);
        }
    } finally { tb.close(); }
});
