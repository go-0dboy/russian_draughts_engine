'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { run, recordPasses } = require('../tools/parallel-gate.js');
const { loadReleaseGates } = require('../release-gates.js');
const path = require('node:path');

test('parallel gate compares the same assets and real searches instead of book replies', async () => {
    const result = await run({ depths: [3], threads: 2, hashMb: 2,
        batchSize: 2, runs: 1, minSpeedup: 1.05, quiet: true });
    const gates = loadReleaseGates();
    assert.equal(result.format, 'js-russian-draughts-parallel-gate-v3');
    assert.equal(result.configuration.book, false);
    assert.equal(result.configuration.evalFile, path.resolve(gates.eval.file));
    assert.equal(result.configuration.tablebaseFile, path.resolve(gates.tablebase.file));
    assert.ok(result.configuration.evalSha256);
    assert.ok(result.configuration.tablebaseSha256);
    assert.equal(result.records[0].completed, true);
    assert.ok(result.records[0].single.nodes > 0);
    assert.ok(result.records[0].parallel.nodes > 0);
    assert.equal(result.passed, false, 'depths 11,12,13 have not been checked');
});

test('parallel acceptance rejects incomplete search, score changes and non-finite timing', () => {
    const valid = { completed: true, sameMove: true, sameScore: true, speedup: 1.1 };
    assert.equal(recordPasses(valid, 1.05), true);
    for (const key of ['completed', 'sameMove', 'sameScore'])
        assert.equal(recordPasses({ ...valid, [key]: false }, 1.05), false);
    assert.equal(recordPasses({ ...valid, speedup: Infinity }, 1.05), false);
    assert.equal(recordPasses({ ...valid, speedup: 1.01 }, 1.05), false);
});
