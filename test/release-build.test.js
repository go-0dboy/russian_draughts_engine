'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertSafeOutput, build, parseArgs, runtimeFiles, copyTablebaseAsset } = require('../tools/build-release.js');

const root = path.resolve(__dirname, '..'), dist = path.join(root, 'dist');

test('release cleanup is restricted to a child of dist', () => {
    assert.throws(() => assertSafeOutput(root));
    assert.throws(() => assertSafeOutput(dist));
    assert.throws(() => assertSafeOutput(path.join(dist, 'archive')), /archived/);
    assert.throws(() => assertSafeOutput(path.join(dist, 'archive', 'builds')), /archived/);
    assert.equal(assertSafeOutput(path.join(dist, 'safe-release')), path.join(dist, 'safe-release'));
});

test('extended release uses the shared output and requires an installed base before cleanup', () => {
    const standard = parseArgs([]), extended = parseArgs(['--extended']);
    assert.equal(extended.output, standard.output);
    assert.equal(path.basename(extended.gates), 'release-gates.large.json');
    const missingGate = path.join(os.tmpdir(), `missing-${crypto.randomUUID()}.json`);
    assert.throws(() => build({ ...extended, gates: missingGate }), /verified tablebase is required/);
});

test('release copies a verified tablebase set and rewrites shard paths', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-release-set-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const sourceDir = path.join(directory, 'source'), output = path.join(directory, 'release');
    fs.mkdirSync(sourceDir, { recursive: true });
    const shardFile = path.join(sourceDir, 'four.jstb3'); fs.writeFileSync(shardFile, 'compact tablebase');
    const shardHash = crypto.createHash('sha256').update(fs.readFileSync(shardFile)).digest('hex');
    const manifestFile = path.join(sourceDir, 'tablebases.json');
    fs.writeFileSync(manifestFile, JSON.stringify({ format: 'js-russian-draughts-tablebase-set-v2',
        version: 2, rules: 'russian-draughts', rulesRevision: 2, reversiblePlyLimit: 30,
        maxPieces: 4, shards: [{ format: 'compact-v3', pieces: 4, file: 'four.jstb3',
            bytes: fs.statSync(shardFile).size, sha256: shardHash }] }));
    const manifestHash = crypto.createHash('sha256').update(fs.readFileSync(manifestFile)).digest('hex');
    const gate = copyTablebaseAsset({ enabled: true, kind: 'set-v2', file: manifestFile,
        sha256: manifestHash }, output);
    assert.equal(gate.file, 'assets/tablebases.json');
    const released = JSON.parse(fs.readFileSync(path.join(output, gate.file), 'utf8'));
    assert.equal(gate.sha256, crypto.createHash('sha256').update(fs.readFileSync(path.join(output, gate.file))).digest('hex'));
    assert.notEqual(gate.sha256, manifestHash);
    assert.equal(released.shards[0].file, 'tablebases/00-four.jstb3');
    assert.equal(fs.readFileSync(path.join(output, 'assets', released.shards[0].file), 'utf8'), 'compact tablebase');
    const legacy = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    legacy.shards[0].format = 'dense-v2';
    fs.writeFileSync(manifestFile, JSON.stringify(legacy));
    assert.throws(() => copyTablebaseAsset({ enabled: true, kind: 'set-v2', file: manifestFile }, output),
        /compact-v3/);
});

test('runtime whitelist excludes development artifacts', () => {
    assert.ok(runtimeFiles.includes('LICENSE'));
    assert.ok(runtimeFiles.includes('engine.js'));
    assert.ok(runtimeFiles.includes('parallel-worker.js'));
    assert.ok(runtimeFiles.includes('config/search-config.json'));
    assert.ok(runtimeFiles.includes('tablebase.js'));
    assert.ok(runtimeFiles.includes('tablebase-set.js'));
    assert.ok(runtimeFiles.includes('play-cli.js'));
    assert.ok(runtimeFiles.includes('evaluate-strategic.js'));
    assert.ok(runtimeFiles.includes('evaluate-pattern.js'));
    assert.ok(!runtimeFiles.some(f=>f.includes('eval-pattern-')));
    for (const file of runtimeFiles) {
        assert.equal(file.startsWith('tools/'), false);
        assert.equal(file.startsWith('test/'), false);
        assert.equal(/\.(pdn|jsonl)$/.test(file), false);
    }
});
