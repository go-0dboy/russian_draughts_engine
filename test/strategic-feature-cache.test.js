'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { policyRows } = require('./fixtures/policy-cache-data.cjs');
const { prepareCache, readRecords } = require('../tools/strategic-feature-cache.js');
const { policyFit } = require('../tools/train-strategic-eval.js');
const model = require('../models/eval-strategic-domain-v1.json');
const { FEATURE_NAMES } = require('../evaluate-strategic.js');

function fixture(rows) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strategic-cache-test-'));
    const source = path.join(dir, 'policy.jsonl'), cache = path.join(dir, 'cache');
    fs.writeFileSync(source, rows.map(row => JSON.stringify(row)).join('\n'));
    return { source, cache, dir };
}
const controls = { temperature: 50, rate: 2, l2: 0.5, epochs: 3, batchSize: 7 };
const initial = FEATURE_NAMES.map(name => model.weights[name]);

test('cached policy optimizer exactly preserves every weight, loss and counter', async () => {
    const rows = policyRows(120);
    rows[0].moves.push({ ...rows[0].moves[0], policy: 0.23 }); // Preserve Map last-write behavior.
    rows[1].moves.pop(); // Missing target remains zero.
    const data = fixture(rows);
    for (const epochs of [0, 1, 3]) for (const batchSize of [1, 7, 256]) {
        const options = { ...controls, epochs, batchSize };
        assert.deepEqual(await policyFit(data.source, model.psqt, initial, { ...options, featureCache: data.cache }),
            await policyFit(data.source, model.psqt, initial, options));
    }
});

test('cache is content-addressed by source and PSQT, rejects corrupt data without replacing it', async () => {
    const data = fixture(policyRows(20));
    const first = await prepareCache(data.source, model.psqt, data.cache);
    assert.equal(first.reused, false);
    const copy = path.join(data.dir, 'copy.jsonl'); fs.copyFileSync(data.source, copy);
    assert.equal((await prepareCache(copy, model.psqt, data.cache)).reused, true);
    const otherPsqt = structuredClone(model.psqt); otherPsqt.man[0]++;
    assert.notEqual((await prepareCache(data.source, otherPsqt, data.cache)).binary, first.binary);
    fs.appendFileSync(copy, '\n');
    assert.notEqual((await prepareCache(copy, model.psqt, data.cache)).binary, first.binary);
    const bytes = fs.readFileSync(first.binary); bytes[bytes.length - 1] ^= 1;
    fs.writeFileSync(first.binary, bytes);
    await assert.rejects(prepareCache(data.source, model.psqt, data.cache), /Invalid feature cache/);
    assert.deepEqual(fs.readFileSync(first.binary), bytes);
});

test('binary blocks cross stream boundaries without changing training and empty data is supported', async () => {
    const data = fixture(policyRows(3000));
    const cache = await prepareCache(data.source, model.psqt, data.cache);
    assert.ok(cache.bytes > 1024 * 1024);
    let rows = 0;
    for await (const row of readRecords(cache)) { assert.ok(row[0] >= 2); rows++; }
    assert.equal(rows, cache.positions);
    assert.deepEqual(await policyFit(data.source, model.psqt, initial, { ...controls, epochs: 1, featureCache: data.cache }),
        await policyFit(data.source, model.psqt, initial, { ...controls, epochs: 1 }));
    const empty = fixture([]);
    assert.deepEqual(await policyFit(empty.source, model.psqt, initial, { ...controls, featureCache: empty.cache }),
        await policyFit(empty.source, model.psqt, initial, controls));
});

test('failed build and incomplete publication do not become a usable cache', async () => {
    const data = fixture([]); fs.writeFileSync(data.source, '{broken');
    await assert.rejects(prepareCache(data.source, model.psqt, data.cache), SyntaxError);
    assert.deepEqual(fs.readdirSync(data.cache), []);
    fs.writeFileSync(data.source, policyRows(3).map(row => JSON.stringify(row)).join('\n'));
    const cache = await prepareCache(data.source, model.psqt, data.cache);
    fs.unlinkSync(cache.binary.replace(/\.bin$/, '.json'));
    await assert.rejects(prepareCache(data.source, model.psqt, data.cache), /Incomplete feature cache/);
    assert.ok(fs.existsSync(cache.binary));
});
