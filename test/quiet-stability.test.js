'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Searcher } = require('../search');
const { parsePosition } = require('../notation');
const { moves } = require('../tools/promotion-suite');
const { profiles } = require('../tools/quiet-stability');
const cases = require('./quiet-stability.json');

test('stability suite has two distinct legal choices and excludes earlier games', () => {
    const reserved = new Set(require('./quiet-combinations.json').cases.map(x => x.gameId));
    assert.equal(cases.length, 42);
    assert.equal(new Set(cases.map(x => x.gameId)).size, 42);
    for (const x of cases) {
        assert.ok(!reserved.has(x.gameId));
        const legal = moves(parsePosition(x.fen)).map(m => m.text);
        assert.ok(legal.includes(x.fast) && legal.includes(x.slow) && x.fast !== x.slow);
        assert.ok(x.deltas.length === 2 && [1,-1].some(s => x.deltas.every(d => d*s >= 50)));
    }
});

test('clock-free timed profile reproduces the live search settings and completed iteration', () => {
    const live = new Searcher(1), fixed = new Searcher(1, undefined, profiles.timed);
    const p = parsePosition(cases[0].fen);
    const a = live.search(p, { depth: 6, timeMs: 60000 });
    const b = fixed.search(p, { depth: 6 });
    for (const k of ['activeLmrMinDepth','activeLmrMoveIndex','activeMaxExtensions'])
        assert.equal(live[k], fixed[k]);
    for (const k of ['depth','score','moveLo','moveHi','nodes']) assert.equal(a[k], b[k]);
});
