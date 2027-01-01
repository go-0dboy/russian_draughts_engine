'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { Engine } = require('../engine.js');
const { parsePosition, formatPosition } = require('../notation.js');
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
        lazySharedGeneration: false, baselineLazy: false, pairWorkers: 1,
        pdn: path.join(ROOT, 'data/pdn/russian2012.pdn'), ...input };
    if (o.clockMs !== undefined || o.incrementMs !== undefined) {
        if (!Number.isSafeInteger(o.clockMs) || o.clockMs <= 0
            || o.incrementMs !== undefined && (!Number.isSafeInteger(o.incrementMs) || o.incrementMs < 0)
            || input.timeMs !== undefined)
            throw new Error('Expected positive clock-ms and nonnegative increment-ms without time-ms');
        o.incrementMs ??= 0;
    }
    if (o.extendUnstableTime !== undefined && (o.extendUnstableTime !== true || !o.clockMs || o.threads !== 1
        || o.candidateEvalFile || o.selectiveV1 || o.freshBounds || o.baselineLazy || o.lazySharedGeneration))
        throw new Error('extend-unstable-time requires clocked single-thread matches and identical evaluation');
    if (o.fixedConfirmation && o.maxGames !== 800) throw Error("Fixed confirmation requires 800 games");
    const custom = o.baselineSearch !== undefined || o.candidateSearch !== undefined;
    if (custom) {
        if (o.threads !== 1 || o.freshBounds || o.selectiveV1 || o.baselineLazy || o.candidateEvalFile)
            throw Error('Search comparison requires one thread and identical evaluation');
        const { DEFINITIONS, resolveSearchParameters } = require('../search-params');
        for (const side of ['baselineSearch','candidateSearch']) {
            const opts = o[side] === undefined ? {} : o[side];
            if (!opts || typeof opts !== 'object' || Array.isArray(opts))
                throw Error('Expected search options object');
            for (const [k,v] of Object.entries(opts)) {
                if (k === 'profile' ? !['auto','fixed','timed'].includes(v) :
                    !Object.hasOwn(DEFINITIONS,k) || v == null)
                    throw Error('Invalid search option '+k);
            }
            resolveSearchParameters(opts);
            o[side] = {...opts};
        }
    }
    for (const [key, min, max] of [['threads', custom || o.clockMs || o.candidateEvalFile || o.selectiveV1 || o.freshBounds ? 1 : 2, 32], ['maxGames', 2, 100000], ['depth', 1, 126],
        ['maxPly', 1, 300], ['hashMb', 1, 1024], ['batchSize', 1, 256], ['warmDepth', 0, 12],
        ['openingPly', 1, 100], ['seed', 0, 2147483647], ['pairWorkers', 1, 32]])
        if (!Number.isInteger(o[key]) || o[key] < min || o[key] > max) throw new Error('Invalid ' + key);
    if (o.maxGames % 2 || !Number.isFinite(o.timeMs) || o.timeMs <= 0 || !['root', 'lazy'].includes(o.mode))
        throw new Error('Invalid games/time/mode');
    new PairedSequential(o);
    if (typeof o.lazySharedGeneration !== 'boolean' || o.lazySharedGeneration && (o.mode !== 'lazy' || !o.shared))
        throw new Error('lazySharedGeneration requires Lazy SMP with shared TT');
    if (typeof o.baselineLazy !== 'boolean' || o.baselineLazy && o.mode !== 'lazy')
        throw new Error('baselineLazy requires Lazy SMP');
    if (o.freshBounds !== undefined && (o.freshBounds !== true || o.threads !== 1 || o.selectiveV1
        || o.candidateEvalFile || o.baselineLazy || o.lazySharedGeneration))
        throw new Error('freshBounds requires single-thread baseline settings');
    if (o.selectiveV1 !== undefined && (o.selectiveV1 !== true || o.threads !== 1
        || o.candidateEvalFile || o.baselineLazy || o.lazySharedGeneration))
        throw new Error('Selective v1 requires --threads 1 and the baseline evaluator');
    if (o.candidateEvalFile !== undefined) {
        if (typeof o.candidateEvalFile !== 'string' || !o.candidateEvalFile
            || o.threads !== 1 || o.baselineLazy || o.lazySharedGeneration)
            throw new Error('Evaluation comparison requires --threads 1 and identical search settings');
        o.candidateEvalFile = path.resolve(o.candidateEvalFile);
    }
    if (o.clockMs && o.clockMs + o.maxPly * o.incrementMs > Number.MAX_SAFE_INTEGER)
        throw new Error('Clock can exceed the safe integer range');
    const control = o.clockMs ? `clock-${o.clockMs}+${o.incrementMs}` : `ms${o.timeMs}`;
    o.outputDir = path.resolve(o.outputDir || path.join(ROOT, `reports/parallel-matches/${o.mode}-t${o.threads}-${control}`));
    return o;
}

async function provenance(o, engine) {
    const files = fs.readdirSync(ROOT).filter(f => f.endsWith('.js')).map(f => path.join(ROOT, f));
    files.push(...['tools/parallel-match.js', 'tools/paired-sequential.js', 'tools/depth-match.js',
        'config/search-config.json', 'config/eval-params.json', 'config/eval-v2-params.json'].map(f => path.join(ROOT, f)));
    if (o.fixedConfirmation) files.push(path.join(ROOT, 'tools/pair-calibration.js'));
    if (engine.evalFile) files.push(engine.evalFile);
    if (o.candidateEvalFile) files.push(o.candidateEvalFile);
    if (engine.tablebaseFile) {
        files.push(engine.tablebaseFile);
        for (const shard of engine.tablebase?.manifest?.shards || [])
            files.push(path.resolve(path.dirname(engine.tablebaseFile), shard.file));
    }
    const hashes = {};
    for (const file of [...new Set(files)].sort()) hashes[path.relative(ROOT, file)] = await hashFile(file);
    const pdnSha256 = o.openingsData ? null : await hashFile(o.pdn);
    const datasetFiles = o.openingsData ? [] : [o.pdn];
    if (o.excludeOpenings) datasetFiles.push(o.excludeOpenings);
    const stamps = [...new Set([...files, ...datasetFiles])].map(file => {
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
        'batchSize', 'warmDepth', 'openingPly', 'seed', 'elo0', 'elo1', 'alpha', 'beta', 'shared', 'tablebase',
        'lazySharedGeneration', 'baselineLazy', 'pairWorkers'].map(k => [k, o[k]]));
    if (o.clockMs) {
        delete parameters.timeMs;
        parameters.clockMs = o.clockMs;
        parameters.incrementMs = o.incrementMs;
        if (o.extendUnstableTime) parameters.extendUnstableTime = true;
    }
    if (o.fixedConfirmation) parameters.fixedConfirmation = true;
    if (o.playAll) parameters.playAll = true;
    if (o.baselineSearch) {
        parameters.baselineSearch = o.baselineSearch;
        parameters.candidateSearch = o.candidateSearch;
    }
    if (o.freshBounds) parameters.freshBounds = true;
    if (o.selectiveV1) parameters.selectiveV1 = true;
    return { parameters, hashes, pdnSha256,
        ...(o.excludeOpenings ? { excludedOpeningsSha256: digest(o.excludedFens) } : {}),
        suppliedOpenings: o.openingsData ? digest(o.openingsData) : null,
        rulesRevision: RULES_REVISION, node: process.version, platform: process.platform, arch: process.arch,
        cpuModels: os.cpus().map(c => c.model), split: { mode: 'validation', validationModulo: 10, validationFold: 0,
            uniquePositions: true },
        searchParameters: engine.searcher.searchParameters, evalFile: engine.evalFile,
        candidateEvalFile: o.candidateEvalFile ?? engine.evalFile,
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
    const remainingMs = o.clockMs ? [o.clockMs, o.clockMs] : null;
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
        if (remainingMs) {
            const color = position.sideToMove, before = remainingMs[color];
            const after = before - move.wallMs + o.incrementMs;
            if (position.repetitionCount() >= 3 || position.reversiblePly >= 30
                || move.wallMs >= before || !validBudget(move, before) || move.clockAfterMs !== after)
                throw new Error('Invalid saved move clock');
            if (move.timeExtended !== undefined && (move.timeExtended !== true || !o.extendUnstableTime
                || player !== 'candidate' || move.forced || move.depth < 5
                || extendedBudget(before, move.budgetMs) <= move.budgetMs))
                throw new Error('Invalid saved time extension');
            remainingMs[color] = after;
        }
        position.doMove64(move.lo, move.hi);
    }
    generateAllMoves(position, position.sideToMove, list);
    let whitePoints, reason;
    if (!list.count) { whitePoints = position.sideToMove === 0 ? 0 : 1; reason = 'no-legal-moves'; }
    else if (position.repetitionCount() >= 3 || position.reversiblePly >= 30) { whitePoints = 0.5; reason = 'rule-draw'; }
    else if (game.moves.length === o.maxPly) { whitePoints = 0.5; reason = 'max-ply-adjudication'; }
    else if (remainingMs && game.reason === 'flag-fall') {
        const color = position.sideToMove, flag = game.flag, before = remainingMs[color];
        if (!flag || flag.color !== color || !validBudget(flag, before)
            || !Number.isFinite(flag.wallMs) || flag.wallMs < before)
            throw new Error('Invalid saved flag fall');
        remainingMs[color] = 0;
        whitePoints = color;
        reason = 'flag-fall';
    } else throw new Error('Saved game is incomplete');
    if (remainingMs && (!Array.isArray(game.remainingMs) || game.remainingMs.length !== 2
        || game.remainingMs.some((ms, i) => ms !== remainingMs[i])
        || reason !== 'flag-fall' && game.flag !== undefined))
        throw new Error('Invalid final clocks');
    if (game.reason !== reason || game.points !== (reverse ? 1 - whitePoints : whitePoints)) throw new Error('Incorrect saved result');
}

function validBudget(turn, before) {
    return turn.clockBeforeMs === before && Number.isFinite(turn.budgetMs)
        && turn.budgetMs > 0 && turn.budgetMs <= before;
}

function extendedBudget(remainingMs, budgetMs) {
    return Math.max(budgetMs, Math.min(budgetMs * 1.5, remainingMs * 0.25));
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
            ...(o.extendUnstableTime ? { timeExtensions: moves.filter(m => m.timeExtended).length } : {}),
            ...(!o.clockMs ? {
                overruns: moves.filter(m => m.wallMs > o.timeMs).length,
                severeOverruns: moves.filter(m => m.wallMs > o.timeMs * 1.5 + 10).length,
            } : {
                flagFalls: games.filter(g => g.flag &&
                    ((g.flag.color === (g.candidateColor === 'white' ? 0 : 1)) === (side === 'candidate'))).length,
                meanRemainingMs: games.length ? games.reduce((sum, g) => {
                    const color = g.candidateColor === 'white' ? 0 : 1;
                    return sum + g.remainingMs[side === 'candidate' ? color : color ^ 1];
                }, 0) / games.length : null,
            }),
            maxWallMs: moves.reduce((n, m) => Math.max(n, m.wallMs), 0) };
    }
    const report = { maxGames: o.maxGames, completedPairs: completed.length, games: games.length,
        pendingGames: pairs.filter(p => p?.games.length === 1).length,
        wins: games.filter(g => g.points === 1).length, draws: games.filter(g => g.points === 0.5).length,
        losses: games.filter(g => g.points === 0).length,
        maxPlyDraws: games.filter(g => g.reason === 'max-ply-adjudication').length,
        sprtApproximate: sprt.report(), pairedSequential: paired.report(), stats,
        ...(o.clockMs ? { timeControl: { initialMs: o.clockMs, incrementMs: o.incrementMs } } : {}),
        releaseEligible: false };
    if (o.fixedConfirmation) {
        const { fixedDecision } = require('./pair-calibration');
        report.fixedConfirmation = { method: 'paired-fixed-400-v1', pairs: completed.length,
            status: completed.length < 400 ? 'continue' : fixedDecision(report.pairedSequential.pentanomial, 400)
                ? 'passed' : 'inconclusive' };
    }
    return report;
}

async function play(opening, reverse, o, baseline, candidate, onMove) {
    baseline.setPosition(opening.fen); candidate.setPosition(opening.fen);
    baseline.searcher.clear();
    if (candidate.parallelSearcher) await candidate.parallelSearcher.clear();
    else candidate.searcher.clear();
    if (o.baselineLazy) await baseline.parallelSearcher.clear();
    const moves = [], candidateColor = reverse ? 1 : 0;
    const remainingMs = o.clockMs ? [o.clockMs, o.clockMs] : null;
    function finish(whitePoints, reason) {
        return { opening: opening.fen, candidateColor: reverse ? 'black' : 'white',
            points: reverse ? 1 - whitePoints : whitePoints, reason, moves,
            ...(remainingMs ? { remainingMs } : {}) };
    }
    while (true) {
        const status = baseline.status();
        if (status.over || moves.length >= o.maxPly) {
            const whitePoints = status.over ? status.result === '1-0' ? 1 : status.result === '0-1' ? 0 : 0.5 : 0.5;
            return finish(whitePoints, !status.over ? 'max-ply-adjudication' :
                status.reason === 'no legal moves' ? 'no-legal-moves' : 'rule-draw');
        }
        const color = baseline.position.sideToMove, isCandidate = color === candidateColor;
        const player = isCandidate ? candidate : baseline;
        const clockBeforeMs = remainingMs?.[color];
        const budgetMs = remainingMs
            ? Math.min(clockBeforeMs, player.allocateTime(clockBeforeMs, o.incrementMs)) : o.timeMs;
        const unstableTimeMs = o.extendUnstableTime && isCandidate
            ? extendedBudget(clockBeforeMs, budgetMs) : undefined;
        if (remainingMs && !validBudget({ clockBeforeMs, budgetMs }, clockBeforeMs))
            throw new Error('Invalid clock budget');
        const start = performance.now();
        const result = isCandidate || o.baselineLazy ? await player.searchParallel({ depth: o.depth, timeMs: budgetMs,
            unstableTimeMs,
            mode: o.mode, threads: o.threads, shared: o.shared, batchSize: o.batchSize,
            lazySharedGeneration: isCandidate && o.lazySharedGeneration, useBook: false })
            : player.search({ depth: o.depth, timeMs: budgetMs, useBook: false });
        const wallMs = performance.now() - start;
        if (remainingMs && wallMs >= clockBeforeMs) {
            remainingMs[color] = 0;
            return { ...finish(color, 'flag-fall'), flag: { color, clockBeforeMs, budgetMs, wallMs } };
        }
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
        if (remainingMs) remainingMs[color] = clockBeforeMs - wallMs + o.incrementMs;
        moves.push({ lo: result.moveLo, hi: result.moveHi, move: result.bestMove,
            player: isCandidate ? 'candidate' : 'baseline', score: result.score, depth: result.depth,
            nodes: result.nodes, wallMs, searchMs: result.timeMs, tbHits: result.tbHits || 0,
            ...(remainingMs ? { clockBeforeMs, budgetMs, clockAfterMs: remainingMs[color] } : {}),
            ...(result.timeExtended ? { timeExtended: true } : {}),
            ...(o.baselineSearch ? { policy: result.forced ? null : {
                profile: player.searcher.activeProfile, lmr: player.searcher.lmr,
                minDepth: player.searcher.activeLmrMinDepth, moveIndex: player.searcher.activeLmrMoveIndex,
                maxExtensions: player.searcher.activeMaxExtensions,
                forcedExtensions: player.searcher.forcedExtensions,
                promotionExtensions: player.searcher.promotionExtensions,
                ttHits: result.ttHits, hashfull: result.hashfull
            }} : {}),
            forced: result.forced === true, pv: result.pvText });
        baseline.position.doMove64(result.moveLo, result.moveHi);
        candidate.position.doMove64(result.moveLo, result.moveHi);
        onMove?.(moves.length, remainingMs?.slice());
        await new Promise(resolve => setImmediate(resolve));
    }
}

function matchStatus(report) {
    return (report.fixedConfirmation || report.pairedSequential).status;
}

function stopOnDecision(report, o) {
    return (!o.playAll || o.fixedConfirmation) && matchStatus(report) !== 'continue';
}

function orderedReport(pairs, o) {
    const sequential = new PairedSequential(o);
    let end = 0;
    while (pairs[end]?.games.length === 2) {
        const status = sequential.add(...pairs[end++].games.map(game => game.points));
        if (!o.fixedConfirmation && !o.playAll && status !== 'continue') break;
    }
    const report = aggregate(pairs.slice(0, end), o);
    report.pendingGames = pairs.filter(pair => pair?.games.length === 1).length;
    report.bufferedPairs = pairs.slice(end).filter(pair => pair?.games.length === 2).length;
    return report;
}

async function preparePlayers(o, baseline) {
    const candidate = new Engine({ hashMb: o.hashMb, book: false,
        searchOptions: { ...o.candidateSearch, freshBounds: o.freshBounds === true, selectiveV1: o.selectiveV1 === true },
        evalFile: o.candidateEvalFile ?? (baseline.evalFile || false), tablebase: o.tablebase === false ? false : undefined,
        tablebaseFile: baseline.tablebaseFile || undefined });
    try {
        await candidate.prepareParallel({ threads: o.threads, shared: o.shared, mode: o.mode });
        if (o.baselineLazy) await baseline.prepareParallel({ threads: o.threads, shared: o.shared, mode: 'lazy' });
        if (o.warmDepth) {
            if (o.baselineLazy) await baseline.searchParallel({ depth: o.warmDepth, searchForced: true,
                useBook: false, threads: o.threads, shared: o.shared, mode: 'lazy' });
            else baseline.search({ depth: o.warmDepth, searchForced: true, useBook: false });
            await candidate.searchParallel({ depth: o.warmDepth, searchForced: true, useBook: false,
                threads: o.threads, shared: o.shared, mode: o.mode, lazySharedGeneration: o.lazySharedGeneration });
        }
        return candidate;
    } catch (error) {
        await candidate.close();
        throw error;
    }
}

async function runPairWorkers(o, openings, pairs, saveGame, getReport) {
    const pool = [];
    const serializable = Object.fromEntries(Object.entries(o).filter(([, value]) => typeof value !== 'function'));
    delete serializable.openingsData;
    let cursor = 0, running = 0, failed = false;
    try {
        await new Promise((resolve, reject) => {
            function fail(error) { failed = true; reject(error); }
            function assign(worker) {
                while (cursor < pairs.length && pairs[cursor]?.games.length === 2) cursor++;
                const report = getReport();
                if (failed || o.shouldStop?.() || stopOnDecision(report, o) || cursor === pairs.length) {
                    if (!running) resolve();
                    return;
                }
                if (cursor >= report.completedPairs + o.pairWorkers && running) return;
                const index = cursor++, reverse = pairs[index]?.games.length || 0;
                worker.assignment = { index, reverse };
                running++;
                worker.postMessage({ index, reverse, opening: openings[index] });
            }
            for (let i = 0; i < Math.min(o.pairWorkers, pairs.filter(pair => pair?.games.length !== 2).length); i++) {
                const worker = new Worker(__filename, { workerData: { parallelMatch: serializable } });
                pool.push(worker);
                worker.on('error', fail);
                worker.on('exit', code => fail(new Error('Pair worker exited: ' + code)));
                worker.on('message', message => {
                    if (failed) return;
                    try {
                        if (message.error) throw new Error(message.error);
                        const assignment = worker.assignment;
                        if (!assignment || message.index !== assignment.index || message.reverse !== assignment.reverse)
                            throw new Error('Unexpected result from pair worker');
                        saveGame(message.index, message.reverse, message.game);
                        assignment.reverse++;
                        if (assignment.reverse === 2) {
                            worker.assignment = null;
                            running--;
                            for (const idle of pool) if (!idle.assignment) assign(idle);
                        }
                    } catch (error) { fail(error); }
                });
                assign(worker);
            }
            if (!running) resolve();
        });
    } finally {
        await Promise.all(pool.map(worker => worker.terminate()));
    }
}

function servePairs(o) {
    let baseline, candidate;
    parentPort.on('message', async ({ index, reverse, opening }) => {
        try {
            baseline ||= new Engine({ hashMb: o.hashMb, book: false, searchOptions: o.baselineSearch, tablebase: o.tablebase === false ? false : undefined });
            candidate ||= await preparePlayers(o, baseline);
            for (; reverse < 2; reverse++) {
                const game = await play(opening, reverse, o, baseline, candidate);
                parentPort.postMessage({ index, reverse, game });
            }
        } catch (error) { parentPort.postMessage({ error: error.stack || String(error) }); }
    });
}

async function run(input = {}) {
    const o = normalize(input), release = acquire(o.outputDir);
    let baseline, candidate;
    try {
        if (o.excludeOpenings) {
            o.excludeOpenings = path.resolve(o.excludeOpenings);
            o.excludedFens = JSON.parse(fs.readFileSync(o.excludeOpenings, 'utf8'));
            if (!Array.isArray(o.excludedFens) || o.excludedFens.some(fen => typeof fen !== 'string')
                || o.openingsData) throw new Error('Expected a JSON array of excluded FENs and a PDN input');
            o.excludedFens = [...new Set(o.excludedFens.map(fen => formatPosition(parsePosition(fen))))].sort();
        }
        baseline = new Engine({ hashMb: o.hashMb, book: false, searchOptions: o.baselineSearch, tablebase: o.tablebase === false ? false : undefined });
        const identityData = await provenance(o, baseline), identity = digest(identityData);
        const manifestFile = path.join(o.outputDir, 'campaign.json');
        const collect = async () => {
            if (o.openingsData) return o.openingsData.slice(0, o.maxGames / 2);
            return collectOpenings(o.pdn, o.maxGames / 2, o.openingPly, o.seed,
                { ...identityData.split, excludedFens: o.excludedFens });
        };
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
            const openings = await collect();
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
        if (o.pairWorkers === 1) {
            let gap = false;
            for (const pair of pairs) {
                if (gap && pair) throw new Error('Noncontiguous checkpoint');
                if (!pair || pair.games.length < 2) gap = true;
            }
        }
        const summarize = () => ({ ...(o.pairWorkers > 1 ? orderedReport(pairs, o) : aggregate(pairs, o)),
            identity, format: manifest.format });
        let report = summarize();
        o.assertUnchanged();
        if (manifest.openings.length < o.maxGames / 2 && !stopOnDecision(report, o)) {
            o.onProgress?.({ phase: 'extend-openings' });
            const extended = await collect();
            if (extended.length !== o.maxGames / 2 || digest(extended.slice(0, manifest.openings.length)) !== manifest.openingsSha256)
                throw new Error('Extended openings do not preserve the original prefix');
            o.assertUnchanged();
            manifest.openings = extended; manifest.openingsSha256 = digest(extended);
            save(manifestFile, manifest);
            while (pairs.length < extended.length) pairs.push(null);
        }
        save(path.join(o.outputDir, 'report.json'), report);
        if (stopOnDecision(report, o) || report.games === o.maxGames) return report;
        function saveGame(index, reverse, game) {
            const pair = pairs[index] || { index, games: [] };
            if (pair.games.length !== reverse) throw new Error('Duplicate game checkpoint');
            validateGame(game, manifest.openings[index], reverse, o);
            o.assertUnchanged();
            pair.games.push(game); pairs[index] = pair;
            save(path.join(o.outputDir, `pair-${String(index).padStart(6, '0')}.json`), { identity, pair, sha256: digest(pair) });
            report = summarize();
            save(path.join(o.outputDir, 'report.json'), report);
            o.onProgress?.({ phase: 'saved', game: index * 2 + reverse + 1, maxGames: o.maxGames, report });
        }
        if (o.pairWorkers > 1) {
            await runPairWorkers(o, manifest.openings, pairs, saveGame, () => report);
            return report;
        }
        candidate = await preparePlayers(o, baseline);
        outer: for (let i = 0; i < pairs.length; i++) {
            if (pairs[i]?.games.length === 2) continue;
            const pair = pairs[i] || { index: i, games: [] };
            for (let reverse = pair.games.length; reverse < 2; reverse++) {
                if (o.shouldStop?.()) break outer;
                o.assertUnchanged();
                const gameNumber = i * 2 + reverse + 1;
                o.onProgress?.({ phase: 'game', game: gameNumber, maxGames: o.maxGames, ply: 0 });
                const game = await play(manifest.openings[i], reverse, o, baseline, candidate,
                    (ply, remainingMs) => o.onProgress?.({ phase: 'move', game: gameNumber,
                        maxGames: o.maxGames, ply, remainingMs }));
                saveGame(i, reverse, game);
                if (stopOnDecision(report, o)) break outer;
            }
        }
        return report;
    } finally { await candidate?.close(); await baseline?.close(); release(); }
}

async function main() {
    const args = process.argv.slice(2), options = {};
    const keys = { '--mode': 'mode', '--threads': 'threads', '--time-ms': 'timeMs', '--games': 'maxGames',
        '--max-ply': 'maxPly', '--depth': 'depth', '--hash-mb': 'hashMb', '--batch-size': 'batchSize',
        '--warm-depth': 'warmDepth', '--seed': 'seed', '--pdn': 'pdn', '--output-dir': 'outputDir',
        '--pair-workers': 'pairWorkers', '--candidate-eval': 'candidateEvalFile',
        '--exclude-openings': 'excludeOpenings', '--clock-ms': 'clockMs', '--increment-ms': 'incrementMs' };
    for (let i = 0; i < args.length; i++) {
        if (args[i] === '--baseline-search' || args[i] === '--candidate-search') {
            const side = args[i] === '--baseline-search' ? 'baselineSearch' : 'candidateSearch';
            options[side] = JSON.parse(fs.readFileSync(args[++i], 'utf8'));
            continue;
        }
        if (args[i] === '--fresh-bounds') { options.freshBounds = true; continue; }
        if (args[i] === '--selective-v1') { options.selectiveV1 = true; continue; }
        if (args[i] === '--fixed-confirmation') { options.fixedConfirmation = true; continue; }
        if (args[i] === '--play-all') { options.playAll = true; continue; }
        if (args[i] === '--extend-unstable-time') { options.extendUnstableTime = true; continue; }
        if (args[i] === '--resume') { options.resume = true; continue; }
        if (args[i] === '--no-tablebase') { options.tablebase = false; continue; }
        if (args[i] === '--private-tt') { options.shared = false; continue; }
        if (args[i] === '--lazy-shared-generation') { options.lazySharedGeneration = true; continue; }
        if (args[i] === '--baseline-lazy') { options.baselineLazy = true; continue; }
        const key = keys[args[i]];
        if (!key || args[i + 1] === undefined) throw new Error('Unknown/missing argument: ' + args[i]);
        options[key] = ['mode', 'pdn', 'outputDir', 'candidateEvalFile', 'excludeOpenings'].includes(key)
            ? args[++i] : Number(args[++i]);
    }
    let stop = false, lastProgress = 0;
    const onSignal = () => { stop = true; console.error('Stopping after active work is saved. A second Ctrl+C forces exit.'); process.once('SIGINT', () => process.exit(130)); };
    process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);
    try {
        console.error('Parallel match: checking code/assets/dataset identity.');
        const report = await run({ ...options, shouldStop: () => stop, onProgress: p => {
            if (p.phase === 'move' && Date.now() - lastProgress < 2000) return;
            lastProgress = Date.now();
            console.error(p.report ? `saved ${p.game}/${p.maxGames} | W-D-L ${p.report.wins}-${p.report.draws}-${p.report.losses} | pairs ${p.report.completedPairs} | ${matchStatus(p.report)}`
                : p.game ? `game ${p.game}/${p.maxGames} | ply ${p.ply}${p.remainingMs
                    ? ` | clock W/B ${p.remainingMs.map(ms => (ms / 1000).toFixed(2)).join('/')}s` : ''}` : p.phase);
        } });
        console.log(JSON.stringify(report, null, 2));
    } finally { process.removeListener('SIGINT', onSignal); process.removeListener('SIGTERM', onSignal); }
}
if (!isMainThread && workerData?.parallelMatch) servePairs(workerData.parallelMatch);
else if (require.main === module) main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
module.exports = { normalize, run, play, validateGame, aggregate, orderedReport, acquire, digest };
