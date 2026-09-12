'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BloomFilter, parseArgs } = require('../tools/deep-corpus-targets.js');

test('deep target defaults cover every ply with a substantial search depth', () => {
    const options = parseArgs([]);
    assert.equal(options.depth, 14);
    assert.equal(options.minPly, 0);
    assert.equal(options.maxPly, 0);
    assert.equal(options.plyStride, 1);
    assert.equal(options.wdlWeight, 0.2);
    assert.equal(options.scoreHumanMove, true);
});

test('validation dedupe bloom has no false negatives', () => {
    const bloom = new BloomFilter(1000), values = [];
    for (let index = 0; index < 1000; index++) {
        const value = `W:Wc3,e3,K${index % 32}:Bd6,f6;${index}`;
        values.push(value); bloom.add(value);
    }
    assert.ok(values.every(value => bloom.has(value)));
    assert.ok(bloom.falsePositiveEstimate(values.length) < 0.01);
});
