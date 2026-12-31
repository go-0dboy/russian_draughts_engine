'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Searcher, SEARCH_CONFIG } = require('../search.js');
const { Position } = require('../position.js');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { createStrategicEvaluator } = require('../evaluate-strategic.js');
const model = require('../models/eval-strategic-domain-v1.json');
const item = require('./tactical.json').cases.find(row => row.id === 'king-midgame-reference');

test('historical profile is the original complete pre-SPSA baseline, independent of active config', () => {
    const bytes = fs.readFileSync(path.join(__dirname, 'fixtures/search-pre-spsa-v4.json'));
    assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),
        '508fa153e0615677e39658e50e0e77131efdacc44ed77e5a477cb9765384985f');
});

test('active search is repeatable and switches to its own configured time profile', () => {
    const position = new Position(); position.initializePosition();
    const s = new Searcher(16), legal = new MoveList();
    generateAllMoves(position, position.sideToMove, legal);
    const first = s.search(position, { depth: 8 });
    s.clear();
    const second = s.search(position, { depth: 8 });
    for (const key of ['moveLo', 'moveHi', 'score', 'depth', 'nodes', 'qnodes'])
        assert.equal(first[key], second[key]);
    assert.deepEqual(first.pv, second.pv);
    assert.equal(first.depth, 8); assert.ok(Number.isFinite(first.score));
    assert.ok(Array.from({ length: legal.count }, (_, i) => i)
        .some(i => legal.lo[i] === first.moveLo && legal.hi[i] === first.moveHi));
    s._configureForTime(250);
    assert.equal(s.activeMaxExtensions, SEARCH_CONFIG.adaptiveTimeManagement ? 0 : SEARCH_CONFIG.maxExtensions);
    assert.equal(s.activeLmrMinDepth, SEARCH_CONFIG.adaptiveTimeManagement ? SEARCH_CONFIG.timedLmrMinDepth : SEARCH_CONFIG.lmrMinDepth);
    assert.equal(s.activeLmrMoveIndex, SEARCH_CONFIG.adaptiveTimeManagement ? SEARCH_CONFIG.timedLmrMoveIndex : SEARCH_CONFIG.lmrMoveIndex);
    s._configureForTime(Infinity);
    assert.equal(s.activeMaxExtensions, SEARCH_CONFIG.maxExtensions);
    assert.equal(s.activeLmrMinDepth, SEARCH_CONFIG.lmrMinDepth);
});

test('active search preserves the oracle draw with and without LMR across horizons', () => {
    const evaluator = createStrategicEvaluator(model);
    for (const lmr of [SEARCH_CONFIG.lmr, false]) for (const depth of [8, 10, 12]) {
        const s = new Searcher(16, evaluator, { lmr });
        const result = s.search(parsePosition(item.fen), { depth });
        assert.equal(result.depth, depth);
        assert.ok(item.best.includes(move64ToString(result.moveLo, result.moveHi)), `lmr=${lmr}, depth=${depth}`);
    }
});

test('draw-preserving tactical moves match the SHA-bound four-piece tablebase exactly', async () => {
    const catalog = require('../tablebases/endgames-compact/tablebases.json');
    const oracle = catalog.shards.find(shard => shard.pieces === 4);
    const filename = path.resolve(__dirname, '../tablebases/endgames-compact', oracle.file);
    assert.equal(oracle.sourceSha256, item.oracle.shardSha256);
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
    assert.equal(hash.digest('hex'), oracle.sha256);
    const { TablebaseSet } = require('../tablebase-set.js');
    const tablebase = TablebaseSet.load(filename, { cacheMb: 1, memoryMb: 0 });
    try {
        const position = parsePosition(item.fen), list = new MoveList(), best = [], losing = [];
        assert.equal(tablebase.probe(position).wdl, item.oracle.wdl);
        generateAllMoves(position, position.sideToMove, list);
        for (let i = 0; i < list.count; i++) {
            const move = move64ToString(list.lo[i], list.hi[i]);
            position.doMove64(list.lo[i], list.hi[i]);
            const probe = tablebase.probe(position);
            assert.ok(probe);
            if (-probe.wdl === item.oracle.wdl) best.push(move); else losing.push(move);
            position.undoMove();
        }
        assert.deepEqual(best.sort(), [...item.best].sort());
        assert.deepEqual(losing.sort(), ['c3-d4', 'c3-f6', 'g3-d6']);
        const s = new Searcher(4, createStrategicEvaluator(model), { tablebase });
        const result = s.search(position, { depth: 10 });
        assert.equal(result.score, 0); assert.ok(result.tbHits > 0);
        assert.ok(best.includes(move64ToString(result.moveLo, result.moveHi)));
    } finally { tablebase.close(); }
});
