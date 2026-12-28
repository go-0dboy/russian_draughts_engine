'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TranspositionTable, TT_LOWER } = require('../tt.js');
const { ParallelSearcher } = require('../parallel.js');
const { parsePosition } = require('../notation.js');
const { normalize } = require('../tools/parallel-match.js');

test('joining one shared generation protects fresh deep bounds from shallow peer writes', () => {
    for (const coordinated of [false, true]) {
        const buffers = TranspositionTable.createShared(1);
        const main = new TranspositionTable(buffers), peer = new TranspositionTable(buffers);
        main.newSearch();
        peer.newSearch(coordinated ? main.generation : undefined);
        peer.store(123, 456, 12, 50, TT_LOWER, 7, 0);
        main.store(123, 456, 2, 10, TT_LOWER, 9, 0);
        assert.equal(main.probeEntry(123, 456).depth, coordinated ? 12 : 2);
    }
});

test('generation attachment does not advance shared epoch, including wraparound', () => {
    const buffers = TranspositionTable.createShared(1);
    const owner = new TranspositionTable(buffers), peer = new TranspositionTable(buffers);
    for (let i = 0; i < 520; i++) {
        owner.newSearch(); const before = Atomics.load(owner._sharedGeneration, 0);
        peer.newSearch(owner.generation);
        assert.equal(peer.generation, owner.generation);
        assert.equal(Atomics.load(owner._sharedGeneration, 0), before);
    }
    for (const value of [0, 256, NaN, 1.5]) assert.throws(() => peer.newSearch(value), /generation/);
    assert.throws(() => new TranspositionTable(1).newSearch(2), /generation/);
});

test('persistent Lazy workers use one epoch per job and primary keeps ownership', async () => {
    const pool = new ParallelSearcher({ threads: 3, hashMb: 2 });
    const pos = parsePosition('W:Wa3,c3,e3,g3:Bb6,d6,f6,h6');
    try {
        for (let i = 0; i < 3; i++) {
            const before = Atomics.load(pool.mainSearcher.tt._sharedGeneration, 0);
            const result = await pool.searchLazy(pos, { depth: 5, lazySharedGeneration: true });
            assert.equal(Atomics.load(pool.mainSearcher.tt._sharedGeneration, 0), before + 1);
            assert.equal(new Set(result.rootResults.map(r => r.ttGeneration)).size, 1);
            const primary = result.rootResults[0];
            assert.equal(result.moveLo, primary.moveLo); assert.equal(result.moveHi, primary.moveHi);
            assert.equal(result.depth, primary.depth); assert.equal(result.score, primary.score);
        }
        await pool.clear();
        const legacy = await pool.searchLazy(pos, { depth: 4 });
        assert.equal(legacy.lazySharedGeneration, false);
        assert.equal(new Set(legacy.rootResults.map(r => r.ttGeneration)).size, 3);
        await assert.rejects(pool.search(pos, { depth: 2, lazySharedGeneration: true }), /requires/);
    } finally { await pool.close(); }
});

test('match configuration rejects incompatible epoch experiments', () => {
    assert.throws(() => normalize({ lazySharedGeneration: true }), /requires/);
    assert.throws(() => normalize({ mode: 'lazy', shared: false, lazySharedGeneration: true }), /requires/);
    assert.equal(normalize({ mode: 'lazy', lazySharedGeneration: true }).lazySharedGeneration, true);
});
