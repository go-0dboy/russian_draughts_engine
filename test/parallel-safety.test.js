'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../engine.js');
const { ParallelSearcher } = require('../parallel.js');
const { Searcher } = require('../search.js');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { snapshotPosition, restorePosition } = require('../parallel-state.js');
const { NnueEvaluator } = require('../nnue.js');
const { parseArgs } = require('../tools/parallel-search.js');

function legalPv(position, pv) {
    const copy = restorePosition(snapshotPosition(position));
    for (const move of pv) {
        const list = new MoveList(); generateAllMoves(copy, copy.sideToMove, list);
        assert.ok(Array.from({ length: list.count }, (_, i) => i)
            .some(i => list.lo[i] === move.lo && list.hi[i] === move.hi), 'PV contains an illegal move');
        copy.doMove64(move.lo, move.hi);
    }
}

test('worker snapshots preserve repetition keys, clock, and position without aliasing', async () => {
    const engine = new Engine({ book: false, tablebase: false });
    try {
        engine.setPosition('W:WKc3:BKa7', ['c3-b2', 'a7-b8', 'b2-c3', 'b8-a7']);
        assert.ok(engine.position.isRepetition());
        const snapshot = snapshotPosition(engine.position), copy = restorePosition(structuredClone(snapshot));
        assert.equal(copy.isRepetition(), true);
        assert.equal(copy.repetitionCount(), engine.position.repetitionCount());
        assert.equal(copy.reversiblePly, 4);
        assert.deepEqual(snapshotPosition(copy), snapshot);
        const pool = new ParallelSearcher({ threads: 2, hashMb: 1 });
        try {
            await pool.ready;
            const actual = await pool._rpc(pool.workers[0], { mode: 'prepare', position: snapshot });
            assert.deepEqual(actual, { key: copy.key, keyHi: copy.keyHi,
                reversiblePly: 4, historyPly: 4, repetitions: 2 });
        } finally { await pool.close(); }
        const nnue = new NnueEvaluator({ format: 'js-russian-draughts-nnue-v1', rulesRevision: 2,
            inputs: 129, hidden: 1, inputWeights: Array(129).fill(0.01), hiddenBias: [0],
            outputWeights: [1], outputBias: 0 });
        const incremental = restorePosition(snapshot, nnue);
        assert.deepEqual(snapshotPosition(incremental), snapshot);
        assert.equal(incremental.isRepetition(), true);
        const list = new MoveList(); generateAllMoves(incremental, incremental.sideToMove, list);
        incremental.doMove64(list.lo[0], list.hi[0]);
        incremental.undoMove();
        assert.deepEqual(snapshotPosition(incremental), snapshot);
        assert.equal(nnue.evaluate(incremental), nnue.evaluate(copy));
        copy._histKey[0] ^= 1;
        assert.notEqual(copy._histKey[0], engine.position._histKey[0]);
    } finally { await engine.close(); }
});

test('root workers agree with full-width single search on both colors and capture continuations', async () => {
    const searchOptions = { lmr: false, aspirationEnabled: false, maxExtensions: 0 };
    for (const fen of ['startpos', 'B:Wa3,c3:Bb6,d6', 'B:WKe5,e3:Bg7,Kg1', 'W:WKc3:BKa7']) {
        // Equal fresh TT/history, not unrelated caches left by preceding positions.
        const engine = new Engine({ book: false, tablebase: false, searchOptions, hashMb: 4 });
        const pool = new ParallelSearcher({ threads: 3, hashMb: 4, evalFile: engine.evalFile, searchOptions });
        try {
            engine.setPosition(fen);
            const before = snapshotPosition(engine.position);
            const single = engine.search({ depth: 5, searchForced: true });
            const result = await pool.search(engine.position, { depth: 5, batchSize: 1 });
            assert.equal(result.score, single.score, fen);
            assert.ok(engine.legalMoves().includes(move64ToString(result.moveLo, result.moveHi)));
            legalPv(engine.position, result.pv);
            assert.deepEqual(snapshotPosition(engine.position), before);
            assert.ok(result.rootResults.every(item => item.completed));
            assert.equal(new Set(result.rootResults.map(item => item.id)).size, result.rootResults.length);
        } finally { await pool.close(); await engine.close(); }
    }
});

test('root and lazy searches preserve the reversible draw clock in every worker', async () => {
    const pos = parsePosition('W:WKc3,Kg3:BKa7,Ke7');
    pos.reversiblePly = 29;
    const pool = new ParallelSearcher({ threads: 3, hashMb: 2 });
    try {
        for (const fn of ['search', 'searchLazy']) {
            const result = await pool[fn](pos, { depth: 5 });
            assert.equal(result.score, 0);
            assert.equal(result.depth, 5);
            assert.ok(result.rootResults.every(item => !item.depth || item.score === 0));
            assert.equal(pos.reversiblePly, 29);
        }
    } finally { await pool.close(); }
});

test('one deadline per move, completed-depth reporting, legal fallback and persistent reuse', async () => {
    const engine = new Engine({ book: false, tablebase: false });
    const pool = new ParallelSearcher({ threads: 4, hashMb: 4, evalFile: engine.evalFile });
    try {
        await pool.search(engine.position, { depth: 5 });
        for (const fn of ['search', 'searchLazy']) {
            const infos = [], start = performance.now();
            const result = await pool[fn](engine.position, { depth: 100, timeMs: 50,
                batchSize: 4, onInfo: info => infos.push(info.depth) });
            // Generous scheduling allowance for loaded CI; never a separate 50ms budget per move/depth.
            assert.ok(performance.now() - start < 2000);
            assert.ok(result.depth < 100);
            assert.equal(result.depth, infos.at(-1) || 0);
            assert.ok(engine.legalMoves().includes(move64ToString(result.moveLo, result.moveHi)));
            legalPv(engine.position, result.pv);
            const next = await pool[fn](engine.position, { depth: 4 });
            assert.equal(next.depth, 4);
        }
        const fallback = await pool.search(engine.position, { depth: 100, timeMs: Number.MIN_VALUE });
        assert.equal(fallback.depth, 0);
        legalPv(engine.position, fallback.pv);
    } finally { await pool.close(); await engine.close(); }
});

test('cancel, reject overlapping requests, close while preparing, and reject reuse after close', async () => {
    const pos = parsePosition('W:WKc3:BKa7');
    const pool = new ParallelSearcher({ threads: 2, hashMb: 1 });
    try {
        const pending = pool.search(pos, { depth: 100 });
        await assert.rejects(pool.search(pos, { depth: 1 }), /already searching/);
        pool.requestStop();
        const result = await pending;
        assert.equal(result.depth, 0);
        await pool.search(pos, { depth: 2 });
    } finally { await pool.close(); }
    await assert.rejects(pool.search(pos), /closed/);
    const closing = new ParallelSearcher({ threads: 2, hashMb: 1 });
    const rejected = assert.rejects(closing.search(pos, { depth: 100 }), /closed/);
    await closing.close();
    await rejected;
});

test('unexpected worker exit rejects a job instead of leaving it hanging', async () => {
    const pool = new ParallelSearcher({ threads: 2, hashMb: 1 });
    try {
        await pool.ready;
        const rejected = assert.rejects(pool.search(parsePosition('W:WKc3:BKa7'), { depth: 100 }), /exited/);
        await pool.workers[0].terminate();
        await rejected;
        await assert.rejects(pool.search(parsePosition('W:WKc3:BKa7')), /exited|closed/);
    } finally { await pool.close(); }
});

test('interrupted root probe never claims exact score or requested depth', () => {
    const searcher = new Searcher(1), pos = parsePosition('W:WKc3:BKa7');
    const list = new MoveList(); generateAllMoves(pos, pos.sideToMove, list);
    searcher.stopSignal = new Int32Array(new SharedArrayBuffer(4));
    Atomics.store(searcher.stopSignal, 0, 1);
    const before = snapshotPosition(pos);
    const result = searcher.searchRootMove(pos, list.lo[0], list.hi[0], 50);
    assert.equal(result.completed, false);
    assert.equal(result.exact, false);
    assert.equal(result.depth, 0);
    assert.deepEqual(snapshotPosition(pos), before);
});

test('parallel engine keeps book and forced fast paths and supports explicit one thread', async () => {
    const engine = new Engine();
    try {
        const book = await engine.searchParallel({ threads: 2, depth: 6 });
        assert.equal(book.book, true);
        assert.equal(engine.parallelSearcher, null);
        engine.setPosition('W:Wc3:Bb4');
        const forced = await engine.searchParallel({ threads: 2, depth: 6 });
        assert.equal(forced.forced, true);
        assert.equal(engine.parallelSearcher, null);
        engine.setPosition('startpos');
        const single = await engine.searchParallel({ threads: 1, depth: 3, useBook: false });
        assert.equal(single.depth, 3);
        assert.equal(engine.parallelSearcher, null);
    } finally { await engine.close(); }
});

test('explicit preparation reuses a ready pool without searching or changing the position', async () => {
    const engine = new Engine({ book: false, tablebase: false, hashMb: 2 });
    try {
        const before = snapshotPosition(engine.position);
        await engine.prepareParallel({ threads: 2 });
        const pool = engine.parallelSearcher;
        assert.equal(pool.mainSearcher.nodes, 0);
        assert.deepEqual(snapshotPosition(engine.position), before);
        const result = await engine.searchParallel({ threads: 2, depth: 4 });
        assert.equal(result.depth, 4);
        assert.equal(engine.parallelSearcher, pool);
        assert.deepEqual(snapshotPosition(engine.position), before);
        await assert.rejects(engine.prepareParallel({ threads: 2.5 }), /integer/);
    } finally { await engine.close(); }
});

test('parallel CLI rejects invalid budgets and accepts both analysis modes', () => {
    assert.equal(parseArgs(['--threads', '2', '--mode', 'lazy']).mode, 'lazy');
    assert.equal(parseArgs(['--time-ms', 'Infinity']).timeMs, Infinity);
    for (const args of [['--threads', 'NaN'], ['--depth', '0'], ['--batch-size', '0'],
        ['--time-ms', '-1'], ['--mode', 'wrong'], ['--fen']])
        assert.throws(() => parseArgs(args));
});
