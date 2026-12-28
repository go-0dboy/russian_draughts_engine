'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { moves, after, key } = require('../tools/promotion-suite');
const { parsePosition } = require('../notation');
const { bounds } = require('../tools/quiet-proof');
const { sha256 } = require('../tools/sprt-match');
const { cases } = require('./quiet-combinations.json');

test('quiet combination sources, split and legal PDN lines', () => {
    assert.equal(sha256('test/quiet-combinations.json'), '43e2ed578eed7a3926bb6b1f6edba55eb10a3fe250e272d9f7f0823371a9b977');
    const all = [...cases, ...require('./promotions.json').cases, ...require('./promotion-captures.json').cases];
    assert.equal(new Set(all.map(x => x.gameId)).size, 189);
    assert.equal(new Set(all.map(x => key(x.fen))).size, 189);
    for (let pieces = 5; pieces <= 14; pieces++) for (const color of ['W','B']) {
        const group = cases.filter(x => x.pieces === pieces && x.fen[0] === color);
        assert.deepEqual(group.map(x => x.split), ['dev', 'dev', 'holdout']);
    }
    for (const x of cases) {
        let p = parsePosition(x.fen);
        assert.equal(p.pieceCount[0] + p.pieceCount[1], x.pieces);
        assert.ok(moves(p).length > 1);
        const line = x.line.map(text => {
            const m = moves(p).find(m => m.text === text);
            assert.ok(m);
            p = after(p, m);
            return m;
        });
        assert.ok(line.slice(0, 3).every(m => !m.capture && !m.promo));
        assert.ok(line[3].hi & (1 << line[2].to));
        assert.ok(line[4].promo);
    }
});

test('unresolved branches cannot turn a possible draw into a proven win', () => {
    const p = parsePosition('W:Wc3:Bb6');
    const fake = { probeScore: q => q.sideToMove ? { wdl: 0 } : null };
    assert.deepEqual(bounds(p, fake, 1, { nodes: 2 }), [0, 1]);
    assert.deepEqual(bounds(p, fake, 1, { nodes: 3 }), [0, 0]);
    assert.deepEqual(bounds(p, { probeScore: () => null }, 0, { nodes: 3 }), [-1, 1]);
});

test('quiet scan excludes earlier games and rotated boards even under a different game ID', () => {
    const { remaining } = require('../tools/quiet-scan');
    const other = { gameId: 3, fen: 'B:Wc3:Ba7' };
    assert.deepEqual(remaining([{ gameId: 1, fen: 'W:Wa1:Bb6' },
        { gameId: 2, fen: 'B:Wd6:BKa1,d2' }, other],
    [{ gameId: 1, fen: 'W:WKh8,e7:Be3' }]), [other]);
});
