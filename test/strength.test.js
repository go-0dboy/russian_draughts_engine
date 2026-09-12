'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateRatings, interval } = require('../tools/depth-match.js');
const { wilson, makeRng } = require('../tools/human-agreement.js');

test('depth rating estimator orders stronger result above weaker', () => {
    const ratings = estimateRatings([4, 6, 8], [
        { a: 4, b: 6, games: 10, pointsA: 3 },
        { a: 4, b: 8, games: 10, pointsA: 1 },
        { a: 6, b: 8, games: 10, pointsA: 3 },
    ]);
    assert.ok(ratings[8] > ratings[6]);
    assert.ok(ratings[6] > ratings[4]);
});

test('confidence interval contains observed match score', () => {
    const ci = interval(7.5, 6.75, 10);
    assert.ok(ci.scoreLow < 0.75 && ci.scoreHigh > 0.75);
});

test('human agreement sampling helpers are deterministic and bounded', () => {
    const a = makeRng(42), b = makeRng(42);
    assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
    const ci = wilson(43, 100);
    assert.ok(ci.low < 0.43 && ci.high > 0.43 && ci.low >= 0 && ci.high <= 1);
});
