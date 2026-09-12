'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { TranspositionTable, TT_EXACT } = require('../tt.js');

test('shared TT rejects a slot replaced after probe', () => {
    const buffers = TranspositionTable.createShared(1);
    const writer = new TranspositionTable(buffers), reader = new TranspositionTable(buffers);
    const stride = writer.clusterMask + 1, hi = 777;
    for (let n = 0; n < 4; n++)
        writer.store(1 + n * stride, hi, n ? 10 : 1, 100 + n, TT_EXACT, 20 + n, 0);
    const slot = reader.probe(1, hi);
    assert.ok(slot >= 0);
    writer.store(1 + 4 * stride, hi, 20, 9999, TT_EXACT, 99, 0);
    assert.equal(reader.read(slot, 1, hi), null);
});

test('shared TT contention fails closed and clear never partially clears', () => {
    const tt = new TranspositionTable(TranspositionTable.createShared(1));
    tt.store(1, 2, 7, 42, 0, 99, 101);
    const slot = tt.probe(1, 2), cluster = slot >>> 2;
    Atomics.store(tt.locks, cluster, 1);
    assert.equal(tt.probe(1, 2), -1);
    assert.equal(tt.read(slot, 1, 2), null);
    assert.equal(tt.probeEntry(1, 2), null);
    tt.store(1, 2, 8, 999, 0, 0, 0);
    assert.throws(() => tt.clear(), /workers/);
    assert.ok(tt.locks.subarray(0, cluster).every(value => value === 0));
    Atomics.store(tt.locks, cluster, 0);
    assert.equal(tt.read(slot, 1, 2).value, 42);
    assert.deepEqual(tt.probeEntry(1, 2), tt.read(slot, 1, 2));
    assert.equal(tt.read(slot), null);
    assert.equal(tt.read(-1, 1, 2), null);
    tt.clear();
    assert.equal(tt.probe(1, 2), -1);
});

test('shared TT generation wrap stays usable for a newly attached reader', () => {
    const buffers = TranspositionTable.createShared(1);
    const writer = new TranspositionTable(buffers);
    for (let n = 0; n < 260; n++) writer.newSearch();
    const reader = new TranspositionTable(buffers);
    assert.equal(reader.generation, writer.generation);
    writer.store(0, 0, 8, -42, 2, -1, -2);
    assert.deepEqual(reader.read(reader.probe(0, 0), 0, 0),
        { depth: 8, value: -42, flag: 2, moveLo: -1, moveHi: -2 });
    const legacy = { ...buffers }; delete legacy.locks;
    assert.throws(() => new TranspositionTable(legacy), /cluster locks/);
});

test('shared TT multi-writer stress never returns mixed records', { timeout: 30000 }, async () => {
    const buffers = TranspositionTable.createShared(1);
    const control = new SharedArrayBuffer(8);
    const workers = Array.from({ length: 3 }, (_, id) => new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        const { TranspositionTable } = require(workerData.module);
        const tt = new TranspositionTable(workerData.buffers);
        const control = new Int32Array(workerData.control);
        Atomics.add(control, 0, 1);
        Atomics.wait(control, 1, 0);
        let hits = 0;
        for (let n = 0; n < 100000; n++) {
            const lo = 1 + (n % 8) * (tt.clusterMask + 1), hi = 777;
            const value = workerData.id * 100000 + n;
            tt.store(lo, hi, 7, value, 0, value ^ lo, ~value);
            const entry = n & 1 ? tt.read(tt.probe(lo, hi), lo, hi) : tt.probeEntry(lo, hi);
            if (entry) {
                hits++;
                if (entry.depth !== 7 || entry.flag !== 0 ||
                    entry.moveLo !== (entry.value ^ lo) || entry.moveHi !== ~entry.value)
                    throw new Error('Mixed shared TT record');
            }
        }
        parentPort.postMessage(hits);
    `, { eval: true, workerData: { buffers, control, id, module: require.resolve('../tt.js') } }));
    try {
        const results = workers.map(worker => new Promise((resolve, reject) => {
            worker.once('message', resolve); worker.once('error', reject);
            worker.once('exit', code => { if (code) reject(new Error(`Worker exited ${code}`)); });
        }));
        const counters = new Int32Array(control);
        while (Atomics.load(counters, 0) !== workers.length)
            await new Promise(resolve => setTimeout(resolve, 5));
        Atomics.store(counters, 1, 1); Atomics.notify(counters, 1);
        const hits = await Promise.all(results);
        // A try-lock intentionally has no fairness guarantee: one reader may
        // miss every attempt while other workers own this hot cluster. Require
        // substantial checked concurrent traffic, not per-worker acquisition.
        assert.ok(hits.reduce((sum, count) => sum + count, 0) > 300,
            `Insufficient successful reads across workers: ${hits}`);
    } finally { await Promise.all(workers.map(worker => worker.terminate())); }
});
