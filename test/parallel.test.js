'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TranspositionTable, TT_EXACT } = require('../tt.js');
const { ParallelSearcher } = require('../parallel.js');
const { Position } = require('../position.js');
const { move64ToString, MoveList, generateAllMoves } = require('../movegen.js');

test('SharedArrayBuffer TT publishes complete entries between views', () => {
    const buffers = TranspositionTable.createShared(1);
    const writer = new TranspositionTable(buffers), reader = new TranspositionTable(buffers);
    writer.newSearch(); writer.store(123, 456, 7, 42, TT_EXACT, 99, 101);
    const hit = reader.probe(123, 456), entry = reader.read(hit, 123, 456);
    assert.ok(hit >= 0); assert.deepEqual(entry && { depth: entry.depth, value: entry.value,
        flag: entry.flag, moveLo: entry.moveLo, moveHi: entry.moveHi },
    { depth: 7, value: 42, flag: TT_EXACT, moveLo: 99, moveHi: 101 });
});

test('persistent root-split pool can search twice and close', async () => {
    const pos = new Position(); pos.initializePosition();
    const pool = new ParallelSearcher({ threads: 2, hashMb: 2, shared: true });
    try {
        const first = await pool.search(pos, { depth: 5 });
        const second = await pool.search(pos, { depth: 5 });
        const legal = new MoveList(); generateAllMoves(pos, pos.sideToMove, legal);
        assert.equal(first.rootResults.length, legal.count);
        assert.ok(first.rootResults.every(Boolean));
        assert.equal(first.mode, 'root-work-stealing');
        assert.ok(first.rootResults.some(result => result.mainThread));
        assert.equal(new Set(first.rootResults.map(result => result.id)).size, legal.count);
        assert.ok(first.rootResults.every(result => result.completed && result.depth === first.depth));
        assert.equal(first.threads, 2);
        assert.equal(first.workers, 1);
        assert.equal(move64ToString(first.moveLo, first.moveHi), move64ToString(second.moveLo, second.moveHi));
        assert.equal(first.score, second.score);
        const lazy = await pool.searchLazy(pos, { depth: 4 });
        assert.equal(lazy.mode, 'lazy-smp');
        assert.equal(lazy.rootResults.length, 2);
    } finally { await pool.close(); }
});
