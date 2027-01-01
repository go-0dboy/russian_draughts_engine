'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Searcher, SEARCH_CONFIG } = require('../search.js');
const { Position } = require('../position.js');
const { move64ToString } = require('../movegen.js');
const { DEFINITIONS, resolveSearchParameters } = require('../search-params.js');
const HISTORICAL = require('./fixtures/search-pre-spsa-v4.json');

test('frozen pre-SPSA depth-8 profile retains its verified signature', () => {
    const pos = new Position(); pos.initializePosition();
    const result = new Searcher(16, undefined, HISTORICAL).search(pos, { depth: 8 });
    assert.equal(move64ToString(result.moveLo, result.moveHi), 'c3-b4');
    assert.equal(result.score, 8);
    assert.equal(result.nodes, 29801);
});

test('search v4 is versioned and the historical baseline remains reproducible', () => {
    assert.equal(SEARCH_CONFIG.format, 'js-russian-draughts-search-v4');
    assert.equal(SEARCH_CONFIG.version, 4);
    assert.equal(HISTORICAL.maxExtensions, 1);
    assert.equal(HISTORICAL.adaptiveTimeManagement, true);

    const pos = new Position(); pos.initializePosition();
    const legacy = new Searcher(16, undefined, {
        ...HISTORICAL,
        threatQuiescence: false,
        forcedExtensions: false,
        promotionExtensions: false,
        maxExtensions: 0,
        lmr: true,
        lmrMinDepth: 3,
        lmrMoveIndex: 3
    });
    const result = legacy.search(pos, { depth: 8 });
    assert.equal(move64ToString(result.moveLo, result.moveHi), 'c3-b4');
    assert.equal(result.score, -1);
    assert.equal(result.nodes, 10772);
});

test('every search parameter is explicit, bounded, and accepted by the runtime', () => {
    const resolved = resolveSearchParameters(SEARCH_CONFIG);
    assert.equal(Object.keys(resolved).length, Object.keys(DEFINITIONS).length);
    assert.equal(Object.keys(DEFINITIONS).length >= 50, true);
    assert.throws(() => resolveSearchParameters({ ...SEARCH_CONFIG, lmrMinDepth: 999 }), /outside/);
    assert.throws(() => resolveSearchParameters({ ...SEARCH_CONFIG, razoring: 1 }), /boolean/);
});

test('frozen pre-SPSA finite-time profile retains the verified selective budget', () => {
    const searcher = new Searcher(16, undefined, { ...HISTORICAL, rootPvFirst: false });
    const pos = new Position(); pos.initializePosition();
    const timed = searcher.search(pos, { depth: 8, timeMs: 10000 });
    assert.equal(move64ToString(timed.moveLo, timed.moveHi), 'c3-b4');
    assert.equal(timed.score, -1);
    assert.equal(timed.nodes, 10772);
    assert.equal(searcher.activeMaxExtensions, 0);
    assert.equal(searcher.activeLmrMinDepth, 3);
    assert.equal(searcher.activeLmrMoveIndex, 3);
    searcher.search(pos, { depth: 2 });
    assert.equal(searcher.activeMaxExtensions, 1);
    assert.equal(searcher.activeLmrMinDepth, 4);
});
