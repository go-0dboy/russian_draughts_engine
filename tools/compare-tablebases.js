'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { Engine } = require('../engine.js');
const { formatPosition } = require('../notation.js');
const { readGames, replayGame } = require('../pdn.js');
const { positionPieceCount, RULES_REVISION } = require('../tablebase.js');
const { TablebaseSet, COMPACT_FORMAT, parseManifest, sha256FileSync } = require('../tablebase-set.js');
const { key, moves, after } = require('./promotion-suite.js');
const { atomicWriteJson } = require('./verify-tablebase-set.js');

const GROUPS = ['W1', 'W0', 'B1', 'B0'];
const VERIFY_FORMAT = 'js-russian-draughts-tablebase-set-verification-v2';
const PROVIDER_CACHE_MB = 16;
const HASH_MB = 16;
const EVAL_FILE = path.resolve(__dirname, '../models/eval-strategic-domain-v1.json');

function catalog(filename) {
    const manifest = parseManifest(JSON.parse(fs.readFileSync(filename, 'utf8')), filename);
    const verification = path.join(path.dirname(filename), 'tablebases.verify.json');
    const report = JSON.parse(fs.readFileSync(verification, 'utf8'));
    const sha256 = sha256FileSync(filename);
    assert.equal(report.format, VERIFY_FORMAT, `Unsupported verification report: ${verification}`);
    assert.equal(report.rulesRevision, RULES_REVISION);
    assert.equal(report.valid, true, `Unverified catalog: ${filename}`);
    assert.equal(report.manifestSha256, sha256, `Verification report has a different catalog: ${filename}`);
    assert.equal(report.maxPieces, manifest.maxPieces);
    assert.equal(manifest.shards.length, manifest.maxPieces);
    assert.equal(report.shards?.length, manifest.shards.length);
    const verified = new Map(report.shards.map(shard => [shard.file, shard]));
    const hashes = new Map();
    for (const shard of manifest.shards) {
        assert.equal(shard.format, COMPACT_FORMAT, `Expected compact shard: ${shard.file}`);
        assert.equal(verified.get(shard.file)?.pieceCount, shard.pieces);
        assert.equal(verified.get(shard.file)?.sha256, shard.sha256);
        assert.equal(verified.get(shard.file)?.bytes, shard.bytes);
        hashes.set(shard.pieces, shard.sha256);
    }
    return { filename, manifest, hashes, sha256, verificationSha256: sha256FileSync(verification) };
}

function classify(oracle, position) {
    const root = oracle.probeScore(position);
    if (!root || root.wdl < 0) return null;
    const legal = moves(position);
    if (legal.length < 2) return null;
    const outcomes = [];
    for (const move of legal) {
        const child = oracle.probeScore(after(position, move), 1);
        if (!child) return null;
        outcomes.push({ lo: move.lo, hi: move.hi, move: move.text, wdl: -child.wdl || 0, dtm: child.dtm + 1 });
    }
    const best = Math.max(...outcomes.map(outcome => outcome.wdl));
    assert.equal(best, root.wdl, formatPosition(position));
    if (outcomes.every(outcome => outcome.wdl === best)) return null;
    if (best > 0)
        assert.equal(Math.min(...outcomes.filter(outcome => outcome.wdl === best).map(outcome => outcome.dtm)),
            root.dtm, formatPosition(position));
    return { wdl: best, dtm: root.dtm, outcomes };
}

async function collect(pdn, oracle, pieces, fold, countPerGroup) {
    const groups = Object.fromEntries(GROUPS.map(group => [group, 0]));
    const target = GROUPS.length * countPerGroup;
    const positions = new Set(), samples = [];
    let games = 0, replayed = 0;
    for await (const game of readGames(pdn)) {
        if (++games % 10 !== fold || game.result === '*') continue;
        replayed++;
        let sample;
        const replay = replayGame(game, (position, _, ply) => {
            if (sample || position.reversiblePly || positionPieceCount(position) !== pieces) return;
            const fen = formatPosition(position);
            const canonical = key(fen);
            if (positions.has(canonical)) return;
            const result = classify(oracle, position);
            if (!result) return;
            const group = fen[0] + result.wdl;
            if (groups[group] < countPerGroup) sample = { game: games, ply: ply + 1, fen, canonical, group, ...result };
        });
        if (!sample || !replay.ok) continue;
        positions.add(sample.canonical);
        groups[sample.group]++;
        samples.push(sample);
        if (samples.length === target) break;
    }
    assert.equal(samples.length, target, `Insufficient eligible positions: ${JSON.stringify(groups)}`);
    return { samples, groups, games, replayed };
}

function summarize(results) {
    const times = results.map(row => row.wallMs).sort((a, b) => a - b);
    const mid = times.length >> 1;
    return {
        kept: results.filter(row => row.expectedWdl === row.wdl).length,
        winToDraw: results.filter(row => row.expectedWdl === 1 && row.wdl === 0).length,
        winToLoss: results.filter(row => row.expectedWdl === 1 && row.wdl === -1).length,
        drawToLoss: results.filter(row => row.expectedWdl === 0 && row.wdl === -1).length,
        shortestWins: results.filter(row => row.shortestWin).length,
        nodes: results.reduce((sum, row) => sum + row.nodes, 0),
        medianMs: (times[(times.length - 1) >> 1] + times[mid]) / 2,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1],
        maxMs: times.at(-1),
    };
}

async function compare({ baseline, candidate, pdn, output, timeMs, countPerGroup, fold }) {
    const catalogs = [catalog(baseline), catalog(candidate)];
    const [control, upgraded] = catalogs, pieces = upgraded.manifest.maxPieces;
    assert.equal(control.manifest.maxPieces, pieces - 1, 'Expected one additional piece of coverage');
    for (const [level, hash] of control.hashes)
        assert.equal(upgraded.hashes.get(level), hash, `Different lower shard for ${level} pieces`);
    const options = ({ manifest }) => ({ verify: true, mode: 'paged', cacheMb: PROVIDER_CACHE_MB * manifest.maxPieces });
    const pdnSha256 = sha256FileSync(pdn);
    const oracle = TablebaseSet.load(candidate, options(upgraded));
    let input;
    try { input = await collect(pdn, oracle, pieces, fold, countPerGroup); }
    finally { oracle.close(); }
    assert.equal(sha256FileSync(pdn), pdnSha256, 'PDN changed during position selection');

    const engines = [];
    const results = [];
    try {
        for (const item of catalogs) {
            const engine = new Engine({ book: false, tablebase: false, hashMb: HASH_MB, evalFile: EVAL_FILE });
            engines.push(engine);
            await engine.loadTablebaseAsync(item.filename, options(item));
            assert.equal(engine.tablebase.maxPieces, item.manifest.maxPieces);
            // Warm the search without looking up the measured positions.
            engine.search({ depth: 8, timeMs });
        }
        for (const [index, sample] of input.samples.entries()) {
            const pair = [];
            for (const side of index % 2 ? [1, 0] : [0, 1]) {
                const engine = engines[side];
                engine.searcher.clear();
                engine.setPosition(sample.fen);
                const start = performance.now();
                const found = engine.search({ depth: 64, timeMs, useBook: false });
                const wallMs = performance.now() - start;
                const chosen = sample.outcomes.find(move => move.lo === found.moveLo && move.hi === found.moveHi);
                assert.ok(chosen, `Search returned an illegal move: ${sample.fen}`);
                pair[side] = { move: found.bestMove, expectedWdl: sample.wdl, wdl: chosen.wdl,
                    dtm: chosen.dtm, shortestWin: chosen.wdl === 1 && chosen.dtm === sample.dtm,
                    wallMs, depth: found.depth, nodes: found.nodes, tbHits: found.tbHits || 0 };
            }
            results.push(pair);
            if ((index + 1) % 30 === 0) console.log(`${index + 1}/${input.samples.length}`);
        }
    } finally { await Promise.all(engines.map(engine => engine.close())); }

    const bySide = Object.fromEntries(['baseline', 'candidate'].map((side, index) =>
        [side, summarize(results.map(pair => pair[index]))]));
    const outcomes = { improvedWdl: 0, equalWdl: 0, degradedWdl: 0 };
    for (const [before, after] of results)
        outcomes[after.wdl > before.wdl ? 'improvedWdl' : after.wdl < before.wdl ? 'degradedWdl' : 'equalWdl']++;
    const report = { format: 'js-russian-draughts-tablebase-pdn-comparison-v1', rulesRevision: RULES_REVISION,
        node: process.version, platform: process.platform, arch: process.arch, timeMs, maxDepth: 64,
        hashMb: HASH_MB, cacheMbPerShard: PROVIDER_CACHE_MB, fold, countPerGroup, pdn, pdnSha256,
        sourceHashes: Object.fromEntries(['search.js', 'engine.js', 'movegen.js', 'position.js', 'tablebase-set.js',
            'tablebase.js', 'tt.js', 'evaluate-strategic.js', 'config/search-config.json', EVAL_FILE, __filename]
            .map(file => [path.relative(process.cwd(), file), sha256FileSync(file)])),
        catalogs: catalogs.map(({ filename, sha256, verificationSha256, manifest }) =>
            ({ filename, sha256, verificationSha256, maxPieces: manifest.maxPieces })),
        counts: { games: input.games, replayed: input.replayed, groups: input.groups }, summary: { ...bySide, ...outcomes },
        samples: input.samples.map((sample, index) => ({ ...sample, results: results[index] })) };
    fs.mkdirSync(path.dirname(output), { recursive: true });
    atomicWriteJson(output, report);
    return report;
}

function integer(value, name, min, max) {
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < min || number > max)
        throw new RangeError(`--${name} must be an integer in [${min}, ${max}]`);
    return number;
}

async function main(args = process.argv.slice(2)) {
    const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
        'time-ms': { type: 'string', default: '250' },
        'per-group': { type: 'string', default: '30' },
        fold: { type: 'string', default: '2' },
    } });
    if (positionals.length !== 4)
        throw new Error('Usage: compare-tablebases.js <baseline-manifest> <candidate-manifest> <pdn> <report> [--time-ms 250] [--per-group 30] [--fold 2]');
    const [baseline, candidate, pdn, output] = positionals.map(file => path.resolve(file));
    assert(!fs.existsSync(output), `Report already exists: ${output}`);
    const report = await compare({ baseline, candidate, pdn, output,
        timeMs: integer(values['time-ms'], 'time-ms', 1, 60000),
        countPerGroup: integer(values['per-group'], 'per-group', 1, 1000),
        fold: integer(values.fold, 'fold', 0, 9) });
    console.log(JSON.stringify(report.summary, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
