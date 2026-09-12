'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Engine } = require('../engine.js');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { collectOpenings } = require('./depth-match.js');
const { Sprt } = require('../sprt.js');
const { PairedSequential } = require('./paired-sequential.js');
const { RULES_REVISION } = require('../tablebase.js');

const ROOT = path.resolve(__dirname, '..');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function hashFile(file) {
    const before = fs.statSync(file);
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    const after = fs.statSync(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino)
        throw new Error('File changed while hashing: ' + file);
    return hash.digest('hex');
}
function save(file, value) {
    fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(file + '.tmp', file);
}
function normalize(input = {}) {
    const o = { mode: 'root', threads: 2, timeMs: 250, maxGames: 400, maxPly: 200,
        depth: 64, hashMb: 32, batchSize: 1, warmDepth: 6, openingPly: 8, seed: 20260912,
        elo0: -5, elo1: 20, alpha: 0.05, beta: 0.05, shared: true, tablebase: true,
        pdn: path.join(ROOT, 'data/pdn/russian2012.pdn'), ...input };
    for (const [key, min, max] of [['threads', 2, 32], ['maxGames', 2, 100000], ['depth', 1, 126],
        ['maxPly', 1, 300], ['hashMb', 1, 1024], ['batchSize', 1, 256], ['warmDepth', 0, 12],
        ['openingPly', 1, 100], ['seed', 0, 2147483647]])
        if (!Number.isInteger(o[key]) || o[key] < min || o[key] > max) throw new Error('Invalid ' + key);
    if (o.maxGames % 2 || !Number.isFinite(o.timeMs) || o.timeMs <= 0 || !['root', 'lazy'].includes(o.mode))
        throw new Error('Invalid games/time/mode');
    new PairedSequential(o);
    o.outputDir = path.resolve(o.outputDir || path.join(ROOT, `reports/parallel-matches/${o.mode}-t${o.threads}-ms${o.timeMs}`));
    return o;
}

async function provenance(o, engine) {
    const files = fs.readdirSync(ROOT).filter(f => f.endsWith('.js')).map(f => path.join(ROOT, f));
    files.push(...['tools/parallel-match.js', 'tools/paired-sequential.js', 'tools/depth-match.js',
        'config/search-config.json', 'config/eval-params.json', 'config/eval-v2-params.json'].map(f => path.join(ROOT, f)));
    if (engine.evalFile) files.push(engine.evalFile);
    if (engine.tablebaseFile) {
        files.push(engine.tablebaseFile);
        for (const shard of engine.tablebase?.manifest?.shards || [])
            files.push(path.resolve(path.dirname(engine.tablebaseFile), shard.file));
    }
    const hashes = {};
    for (const file of [...new Set(files)].sort()) hashes[path.relative(ROOT, file)] = await hashFile(file);
    const pdnSha256 = o.openingsData ? null : await hashFile(o.pdn);
    const stamps = [...new Set([...files, ...(o.openingsData ? [] : [o.pdn])])].map(file => {
        const stat = fs.statSync(file); return { file, size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino };
    });
    o.assertUnchanged = () => {
        for (const item of stamps) {
            const stat = fs.statSync(item.file);
            if (stat.size !== item.size || stat.mtimeMs !== item.mtimeMs || stat.ino !== item.ino)
                throw new Error('Campaign source/asset changed; current game not saved: ' + item.file);
        }
    };
    const parameters = Object.fromEntries(['mode', 'threads', 'timeMs', 'maxPly', 'depth', 'hashMb',
        'batchSize', 'warmDepth', 'openingPly', 'seed', 'elo0', 'elo1', 'alpha', 'beta', 'shared', 'tablebase'].map(k => [k, o[k]]));
    return { parameters, hashes, pdnSha256,
        suppliedOpenings: o.openingsData ? digest(o.openingsData) : null,
        rulesRevision: RULES_REVISION, node: process.version, platform: process.platform, arch: process.arch,
        cpuModels: os.cpus().map(c => c.model), split: { mode: 'validation', validationModulo: 10, validationFold: 0 },
        searchParameters: engine.searcher.searchParameters, evalFile: engine.evalFile,
        tablebaseFile: engine.tablebaseFile, book: false };
}

function acquire(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const filename = path.join(dir, 'campaign.lock');
    if (fs.existsSync(filename)) {
        throw new Error('Campaign lock exists. Stop the other run; after a crash verify its PID before removing campaign.lock.');
    }
    const lock = JSON.stringify({ pid: process.pid, host: os.hostname(), nonce: crypto.randomUUID() });
    fs.writeFileSync(filename, lock, { flag: 'wx' });
    return () => { if (fs.existsSync(filename) && fs.readFileSync(filename, 'utf8') === lock) fs.unlinkSync(filename); };
}

function validateGame(game, opening, reverse, o) {
    if (!game || game.candidateColor !== (reverse ? 'black' : 'white') || game.opening !== opening.fen
        || ![0, 0.5, 1].includes(game.points) || !Array.isArray(game.moves) || game.moves.length > o.maxPly)
        throw new Error('Invalid saved game');
    const position = parsePosition(opening.fen), list = new MoveList();
    for (const move of game.moves) {
        generateAllMoves(position, position.sideToMove, list);
        const player = position.sideToMove === (reverse ? 1 : 0) ? 'candidate' : 'baseline';
        if (move.player !== player || move.move !== move64ToString(move.lo, move.hi)
            || move.forced !== (list.count === 1)) throw new Error('Incorrect saved move attribution');
        if (!Array.from({ length: list.count }, (_, i) => i).some(i => list.lo[i] === move.lo && list.hi[i] === move.hi))
            throw new Error('Illegal move in saved game');
        if (![move.score, move.depth, move.nodes, move.wallMs].every(Number.isFinite) || move.wallMs < 0 || move.nodes < 0
            || !Number.isInteger(move.depth) || move.depth < 0 || move.depth > o.depth)
            throw new Error('Invalid saved move statistics');
        position.doMove64(move.lo, move.hi);
    }
    generateAllMoves(position, position.sideToMove, list);
    let whitePoints, reason;
    if (!list.count) { whitePoints = position.sideToMove === 0 ? 0 : 1; reason = 'no-legal-moves'; }
    else if (position.repetitionCount() >= 3 || position.reversiblePly >= 30) { whitePoints = 0.5; reason = 'rule-draw'; }
    else if (game.moves.length === o.maxPly) { whitePoints = 0.5; reason = 'max-ply-adjudication'; }
    else throw new Error('Saved game is incomplete');
    if (game.reason !== reason || game.points !== (reverse ? 1 - whitePoints : whitePoints)) throw new Error('Incorrect saved result');
}

function aggregate(pairs, o) {
    const sprt = new Sprt(o), paired = new PairedSequential(o);
    const completed = pairs.filter(p => p?.games.length === 2), games = completed.flatMap(p => p.games);
    for (const pair of completed) {
        for (const game of pair.games) sprt.add(game.points);
        paired.add(...pair.games.map(g => g.points));
    }
    const stats = {};
    for (const side of ['baseline', 'candidate']) {
        const moves = games.flatMap(g => g.moves).filter(m => m.player === side && !m.forced);
        const totalMs = moves.reduce((s, m) => s + m.wallMs, 0), nodes = moves.reduce((s, m) => s + m.nodes, 0);
        stats[side] = { searches: moves.length, nodes, wallMs: totalMs,
            nps: totalMs ? Math.round(nodes * 1000 / totalMs) : 0,
            meanDepth: moves.length ? moves.reduce((s, m) => s + m.depth, 0) / moves.length : 0,
            overruns: moves.filter(m => m.wallMs > o.timeMs).length,
            severeOverruns: moves.filter(m => m.wallMs > o.timeMs * 1.5 + 10).length,
            maxWallMs: moves.reduce((n, m) => Math.max(n, m.wallMs), 0) };
    }
    return { maxGames: o.maxGames, completedPairs: completed.length, games: games.length,
        pendingGames: pairs.filter(p => p?.games.length === 1).length,
        wins: games.filter(g => g.points === 1).length, draws: games.filter(g => g.points === 0.5).length,
        losses: games.filter(g => g.points === 0).length,
        maxPlyDraws: games.filter(g => g.reason === 'max-ply-adjudication').length,
        sprtApproximate: sprt.report(), pairedSequential: paired.report(), stats,
        releaseEligible: false };
}

async function play(opening, reverse, o, baseline, candidate, onMove) {
    baseline.setPosition(opening.fen); candidate.setPosition(opening.fen);
    baseline.searcher.clear(); await candidate.parallelSearcher.clear();
    const moves = [], candidateColor = reverse ? 1 : 0;
    while (true) {
        const status = baseline.status();
        if (status.over || moves.length >= o.maxPly) {
            const whitePoints = status.over ? status.result === '1-0' ? 1 : status.result === '0-1' ? 0 : 0.5 : 0.5;
            return { opening: opening.fen, candidateColor: reverse ? 'black' : 'white',
                points: reverse ? 1 - whitePoints : whitePoints,
                reason: !status.over ? 'max-ply-adjudication' : status.reason === 'no legal moves' ? 'no-legal-moves' : 'rule-draw', moves };
        }
        const isCandidate = baseline.position.sideToMove === candidateColor;
        const player = isCandidate ? candidate : baseline;
        const start = performance.now();
        const result = isCandidate ? await player.searchParallel({ depth: o.depth, timeMs: o.timeMs,
            mode: o.mode, threads: o.threads, shared: o.shared, batchSize: o.batchSize, useBook: false })
            : player.search({ depth: o.depth, timeMs: o.timeMs, useBook: false });
        const wallMs = performance.now() - start;
        const list = new MoveList(); generateAllMoves(player.position, player.position.sideToMove, list);
        if (!Array.from({ length: list.count }, (_, i) => i).some(i => list.lo[i] === result.moveLo && list.hi[i] === result.moveHi)
            || !Number.isFinite(result.score) || !Number.isFinite(result.depth)) throw new Error('Invalid search result; game not counted');
        const pvPosition = parsePosition(player.fen());
        for (const move of result.pv || []) {
            generateAllMoves(pvPosition, pvPosition.sideToMove, list);
            if (!Array.from({ length: list.count }, (_, i) => i).some(i => list.lo[i] === move.lo && list.hi[i] === move.hi))
                throw new Error('Illegal PV; game not counted');
            pvPosition.doMove64(move.lo, move.hi);
        }
        moves.push({ lo: result.moveLo, hi: result.moveHi, move: result.bestMove,
            player: isCandidate ? 'candidate' : 'baseline', score: result.score, depth: result.depth,
            nodes: result.nodes, wallMs, searchMs: result.timeMs, tbHits: result.tbHits || 0,
            forced: result.forced === true, pv: result.pvText });
        baseline.position.doMove64(result.moveLo, result.moveHi);
        candidate.position.doMove64(result.moveLo, result.moveHi);
        onMove?.(moves.length);
        await new Promise(resolve => setImmediate(resolve));
    }
}

async function run(input = {}) {
    const o = normalize(input), release = acquire(o.outputDir);
    let baseline, candidate;
    try {
        baseline = new Engine({ hashMb: o.hashMb, book: false, tablebase: o.tablebase === false ? false : undefined });
        const identityData = await provenance(o, baseline), identity = digest(identityData);
        const manifestFile = path.join(o.outputDir, 'campaign.json');
        let manifest;
        if (fs.existsSync(manifestFile)) {
            if (!o.resume) throw new Error('Existing campaign: use --resume or a new output-dir');
            manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
            if (manifest.format !== 'js-russian-draughts-parallel-match-v1' || manifest.identity !== identity
                || digest(manifest.identityData) !== identity || manifest.openingsSha256 !== digest(manifest.openings)
                || !Array.isArray(manifest.openings) || manifest.openings.length > o.maxGames / 2)
                throw new Error('Incompatible/corrupt campaign; existing results were not changed');
        } else {
            if (fs.readdirSync(o.outputDir).some(f => f !== 'campaign.lock')) throw new Error('Output directory is not empty');
            o.onProgress?.({ phase: 'prepare-openings' });
            const openings = o.openingsData ? o.openingsData.slice(0, o.maxGames / 2)
                : await collectOpenings(o.pdn, o.maxGames / 2, o.openingPly, o.seed, identityData.split);
            if (openings.length !== o.maxGames / 2) throw new Error('Wrong opening count');
            manifest = { format: 'js-russian-draughts-parallel-match-v1', identity, identityData,
                openings, openingsSha256: digest(openings) };
            o.assertUnchanged();
            save(manifestFile, manifest);
        }
        const pairs = manifest.openings.map((opening, i) => {
            const file = path.join(o.outputDir, `pair-${String(i).padStart(6, '0')}.json`);
            if (!fs.existsSync(file)) return null;
            const record = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (record.identity !== identity || record.sha256 !== digest(record.pair) || record.pair.index !== i
                || !Array.isArray(record.pair.games) || ![1, 2].includes(record.pair.games.length)) throw new Error('Corrupt pair checkpoint');
            record.pair.games.forEach((game, reverse) => validateGame(game, opening, reverse, o));
            return record.pair;
        });
        // Contiguous progress makes statistical stopping/replay unambiguous.
        let gap = false;
        for (const pair of pairs) { if (gap && pair) throw new Error('Noncontiguous checkpoint'); if (!pair || pair.games.length < 2) gap = true; }
        let report = { ...aggregate(pairs, o), identity, format: manifest.format };
        o.assertUnchanged();
        if (manifest.openings.length < o.maxGames / 2 && report.pairedSequential.status === 'continue') {
            o.onProgress?.({ phase: 'extend-openings' });
            const extended = o.openingsData ? o.openingsData.slice(0, o.maxGames / 2)
                : await collectOpenings(o.pdn, o.maxGames / 2, o.openingPly, o.seed, identityData.split);
            if (extended.length !== o.maxGames / 2 || digest(extended.slice(0, manifest.openings.length)) !== manifest.openingsSha256)
                throw new Error('Extended openings do not preserve the original prefix');
            o.assertUnchanged();
            manifest.openings = extended; manifest.openingsSha256 = digest(extended);
            save(manifestFile, manifest);
            while (pairs.length < extended.length) pairs.push(null);
        }
        save(path.join(o.outputDir, 'report.json'), report);
        if (report.pairedSequential.status !== 'continue' || report.games === o.maxGames) return report;
        candidate = new Engine({ hashMb: o.hashMb, book: false,
            evalFile: baseline.evalFile || false, tablebase: o.tablebase === false ? false : undefined,
            tablebaseFile: baseline.tablebaseFile || undefined });
        await candidate.prepareParallel({ threads: o.threads, shared: o.shared, mode: o.mode });
        if (o.warmDepth) {
            baseline.search({ depth: o.warmDepth, searchForced: true, useBook: false });
            await candidate.searchParallel({ depth: o.warmDepth, searchForced: true, useBook: false,
                threads: o.threads, shared: o.shared, mode: o.mode });
        }
        outer: for (let i = 0; i < pairs.length; i++) {
            if (pairs[i]?.games.length === 2) continue;
            const pair = pairs[i] || { index: i, games: [] };
            for (let reverse = pair.games.length; reverse < 2; reverse++) {
                if (o.shouldStop?.()) break outer;
                o.assertUnchanged();
                const gameNumber = i * 2 + reverse + 1;
                o.onProgress?.({ phase: 'game', game: gameNumber, maxGames: o.maxGames, ply: 0 });
                const game = await play(manifest.openings[i], reverse, o, baseline, candidate,
                    ply => o.onProgress?.({ phase: 'move', game: gameNumber, maxGames: o.maxGames, ply }));
                validateGame(game, manifest.openings[i], reverse, o);
                o.assertUnchanged();
                pair.games.push(game); pairs[i] = pair;
                save(path.join(o.outputDir, `pair-${String(i).padStart(6, '0')}.json`), { identity, pair, sha256: digest(pair) });
                report = { ...aggregate(pairs, o), identity, format: manifest.format };
                save(path.join(o.outputDir, 'report.json'), report);
                o.onProgress?.({ phase: 'saved', game: gameNumber, maxGames: o.maxGames, report });
                if (pair.games.length === 2 && report.pairedSequential.status !== 'continue') break outer;
            }
        }
        return report;
    } finally { await candidate?.close(); await baseline?.close(); release(); }
}

async function main() {
    const args = process.argv.slice(2), options = {};
    const keys = { '--mode': 'mode', '--threads': 'threads', '--time-ms': 'timeMs', '--games': 'maxGames',
        '--max-ply': 'maxPly', '--depth': 'depth', '--hash-mb': 'hashMb', '--batch-size': 'batchSize',
        '--warm-depth': 'warmDepth', '--seed': 'seed', '--pdn': 'pdn', '--output-dir': 'outputDir' };
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--resume') { options.resume = true; continue; }
        if (args[i] === '--no-tablebase') { options.tablebase = false; continue; }
        if (args[i] === '--private-tt') { options.shared = false; continue; }
        const key = keys[args[i]];
        if (!key || args[i + 1] === undefined) throw new Error('Unknown/missing argument: ' + args[i]);
        options[key] = ['mode', 'pdn', 'outputDir'].includes(key) ? args[++i] : Number(args[++i]);
    }
    let stop = false, lastProgress = 0;
    const onSignal = () => { stop = true; console.error('Stopping after the current game is saved. A second Ctrl+C forces exit.'); process.once('SIGINT', () => process.exit(130)); };
    process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
    try {
        console.error('Parallel match: sequential games; checking code/assets/dataset identity.');
        const report = await run({ ...options, shouldStop: () => stop, onProgress: p => {
            if (p.phase === 'move' && Date.now() - lastProgress < 2000) return;
            lastProgress = Date.now();
            console.error(p.report ? `saved ${p.game}/${p.maxGames} | W-D-L ${p.report.wins}-${p.report.draws}-${p.report.losses} | pairs ${p.report.completedPairs} | ${p.report.pairedSequential.status}`
                : p.game ? `game ${p.game}/${p.maxGames} | ply ${p.ply}` : p.phase);
        } });
        console.log(JSON.stringify(report, null, 2));
    } finally { process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal); }
}
if (require.main === module) main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
module.exports = { normalize, run, play, validateGame, aggregate, acquire, digest };
