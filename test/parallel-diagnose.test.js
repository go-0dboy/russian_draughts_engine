'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, classify, PROFILES } = require('../tools/parallel-diagnose.js');
const { Searcher } = require('../search.js');
const { TranspositionTable } = require('../tt.js');
const { parsePosition } = require('../notation.js');

test('diagnostic TT ablation disables private and shared entries, not normal defaults', () => {
    for (const storage of [1, TranspositionTable.createShared(1)]) {
        const searcher = new Searcher(storage, undefined, { useTT: false });
        searcher.tt.store(1, 2, 7, 30, 0, 99, 0);
        assert.equal(searcher.tt.probe(1, 2), -1);
        assert.equal(searcher.tt.probeEntry(1, 2), null);
        searcher.search(parsePosition('W:Wc3:Bb4'), { depth: 3 });
        assert.equal(searcher.ttHits, 0);
    }
    const normal = new Searcher(1);
    normal.tt.store(1, 2, 7, 30, 0, 99, 0);
    assert.ok(normal.tt.probe(1, 2) >= 0);
});

test('diagnosis distinguishes proven ties from unverified equal scores', () => {
    const a = { bestMove: 'a', score: 10 }, b = { bestMove: 'b', score: 10 };
    assert.equal(classify(a, b).classification, 'move-difference');
    assert.equal(classify(a, b, ['a', 'b']).classification, 'verified-tie');
    assert.equal(classify(a, { ...b, score: 11 }, ['a', 'b']).classification, 'score-difference');
    assert.equal(classify(a, b, ['a']).oracleOptimal, false);
    assert.equal(PROFILES['uniform-no-tt'].lmr, false);
    assert.equal(PROFILES['uniform-no-tt'].maxExtensions, 0);
});

test('diagnostic matrix actually compares root/lazy and private/shared workers', async () => {
    const report = await run({ depths: [3], profiles: ['uniform-no-tt'], runs: 1, warmDepth: 2,
        positions: [{ id: 'capture', fen: 'B:WKe5,e3:Bg7,Kg1' }], quiet: true });
    assert.equal(report.records.length, 4);
    assert.equal(report.summary.scoreDifferences, 0);
    assert.equal(report.summary.oracleFailures, 0);
    assert.equal(report.configuration.book, false);
    assert.equal(report.configuration.tablebase, false);
    assert.equal(report.configuration.warmDepth, 2);
    assert.equal(report.configuration.privateHashMb, 4);
    assert.equal(report.summary.matchedCacheScoreDifferences, 0);
    assert.ok(report.sourceSha256['search.js']);
    assert.ok(report.records.every(record => record.oracleOptimal === true));
});
