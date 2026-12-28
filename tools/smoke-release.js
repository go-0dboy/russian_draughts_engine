'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

function main() {
    const root = path.resolve(process.argv[2] || 'dist/russian-draughts-engine');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    const gates = JSON.parse(fs.readFileSync(path.join(root, 'release-gates.json'), 'utf8'));
    const version = require('../package.json').version;
    assert.equal(manifest.version, version);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version, version);
    assert.ok(fs.readFileSync(path.join(root, 'README.md'), 'utf8').split('\n')[0].endsWith(' v' + version));
    const hub = spawnSync(process.execPath, [path.join(root, 'bin', 'russian-draughts-engine.js')],
        { input: 'hub\nquit\n', encoding: 'utf8', cwd: root, timeout: 10000 });
    assert.equal(hub.status, 0, hub.stderr);
    assert.equal(hub.stdout.match(/\bversion=(\S+)/)?.[1], version);
    const api = require(path.join(root, 'index.js'));
    assert.equal(typeof api.Engine, 'function');
    assert.equal(typeof api.createEngine, 'function');
    assert.equal(typeof api.EndgameTablebase, 'function');
    assert.equal(typeof api.TablebaseSet, 'function');
    assert.equal(api.SEARCH_CONFIG.version, 4);
    const engine = api.createEngine({ hashMb: 2 });
    assert.equal(engine.legalMoves().length, 7);
    if (manifest.gates.book) {
        assert.equal(engine.book?.data.rulesRevision, 2);
        const bookMove = engine.search({ depth: 4 });
        assert.equal(bookMove.book, true);
        assert.equal(bookMove.nodes, 0);
    } else assert.equal(engine.book, null);
    const result = engine.search({ depth: 4, useBook: false });
    assert.match(result.bestMove, /^[a-h][1-8][-x][a-h][1-8]/);
    assert.equal(api.notation.formatPosition(engine.position), engine.fen());
    if (manifest.gates.tablebase) {
        const catalog = manifest.files[gates.tablebase.file];
        assert.equal(gates.tablebase.sha256, catalog.sha256);
        assert.equal(gates.tablebase.sha256, crypto.createHash('sha256')
            .update(fs.readFileSync(path.join(root, gates.tablebase.file))).digest('hex'));
        assert.equal(engine.tablebase?.maxPieces, gates.tablebase.maxPieces);
        engine.setPosition('W:Wc3:Bb4');
        const endgame = engine.search({ depth: 4, useBook: false });
        assert.equal(endgame.bestMove, 'c3xa5');
        assert.ok(endgame.tbHits > 0);
    } else assert.equal(engine.tablebase, null);

    const protocol = spawnSync(process.execPath, [path.join(root, 'bin', 'russian-draughts-engine.js')],
        { input: 'uci\nisready\nquit\n', encoding: 'utf8', cwd: root, timeout: 10000 });
    assert.equal(protocol.status, 0, protocol.stderr);
    assert.match(protocol.stdout, /id name JS Russian Draughts/);
    if (manifest.gates.book) assert.match(protocol.stdout, /option name BookFile/);
    else assert.doesNotMatch(protocol.stdout, /option name BookFile/);
    if (manifest.gates.tablebase) {
        assert.match(protocol.stdout, /option name TablebaseFile/);
        assert.match(protocol.stdout, /option name TablebaseCacheMB/);
        assert.match(protocol.stdout, /option name TablebaseMaxPieces/);
    } else assert.doesNotMatch(protocol.stdout, /option name TablebaseFile/);
    assert.match(protocol.stdout, /uciok/); assert.match(protocol.stdout, /readyok/);

    const play = spawnSync(process.execPath, [path.join(root, 'bin', 'russian-draughts-play.js'), '--help'],
        { encoding: 'utf8', cwd: root, timeout: 10000 });
    assert.equal(play.status, 0, play.stderr);
    assert.match(play.stdout, /--color white\|black/);
    assert.match(play.stdout, /--games FILE/);

    const verify = spawnSync(process.execPath, [path.join(root, 'verify-release.js')],
        { encoding: 'utf8', cwd: root, timeout: 10000 });
    assert.equal(verify.status, 0, verify.stderr);
    assert.match(verify.stdout, /release verified/);

    const forbidden = ['russian2012.pdn', 'nnue-dataset.train.jsonl', 'test', 'tools', '.DS_Store'];
    for (const name of forbidden) assert.equal(fs.existsSync(path.join(root, name)), false, `forbidden release entry: ${name}`);
    console.log(`release smoke passed: ${result.bestMove}, tablebase, protocol, console and manifest OK`);
}

try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
