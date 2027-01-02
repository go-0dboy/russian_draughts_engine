'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { parseArgs } = require('node:util');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { BitBoard, popcount, WHITE_PROMOTION_BB, BLACK_PROMOTION_BB } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { EndgameTablebase, RULES_REVISION } = require('../tablebase.js');
const { verifyTablebase } = require('./verify-tablebase.js');
const { TablebaseSet, DenseTablebaseShard, CompactTablebaseShard, COMPACT_FORMAT, STATE_INVALID, STATE_LOSS,
    STATE_WIN, DTM_UNKNOWN, denseSlotCount, wdlToCode, unrankSquares, sha256FileSync, parseManifest } =
    require('../tablebase-set.js');

const STAT_KEYS = ['positions', 'edges', 'wins', 'draws', 'losses', 'maxDtm'];
const CHECKPOINT_FORMAT = 'js-russian-draughts-tablebase-verification-progress-v1';
const REPORT_FORMAT = 'js-russian-draughts-tablebase-set-verification-v2';
const MAX_VERIFY_WORKERS = 32;

function atomicWriteJson(filename, value) {
    atomicWriteFile(filename, JSON.stringify(value, null, 2) + '\n');
}

function atomicWriteFile(filename, bytes) {
    const temporary = `${filename}.${randomUUID()}.tmp`;
    try {
        const fd = fs.openSync(temporary, 'wx');
        try {
            fs.writeFileSync(fd, bytes);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, filename);
        if (process.platform !== 'win32') {
            const directory = fs.openSync(path.dirname(filename), 'r');
            try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
        }
    } finally { fs.rmSync(temporary, { force: true }); }
}

function verificationIdentity(manifestSha256) {
    const verifierFiles = [__filename, require.resolve('./verify-tablebase.js'),
        require.resolve('../tablebase-set.js'), require.resolve('../tablebase.js'),
        require.resolve('../movegen.js'), require.resolve('../bitboard.js'), require.resolve('../types.js')];
    const verifierSha256 = createHash('sha256').update(verifierFiles.map(sha256FileSync).join('\n')).digest('hex');
    return { format: CHECKPOINT_FORMAT, rulesRevision: RULES_REVISION, manifestSha256, verifierSha256 };
}

function validStats(stats, limit = Number.MAX_SAFE_INTEGER) {
    return stats && STAT_KEYS.every(key => Number.isSafeInteger(stats[key]) && stats[key] >= 0)
        && stats.positions <= limit && stats.positions === stats.wins + stats.draws + stats.losses
        && stats.maxDtm < DTM_UNKNOWN;
}

function matchesExpected(stats, expected) {
    return ['slots', ...STAT_KEYS].every(key => expected[key] === undefined || expected[key] === stats[key]);
}

function validRange(range, start, slots) {
    return range && range.start === start && Number.isSafeInteger(range.end) && range.end > start
        && range.end <= slots && Number.isSafeInteger(range.nextSlot)
        && range.nextSlot >= start && range.nextSlot <= range.end && validStats(range, range.nextSlot - start);
}

function validProgress(current, entry) {
    if (current === null) return true;
    if (!entry || entry.format === 'legacy-v1' || current?.file !== entry.file) return false;
    const slots = denseSlotCount(entry.pieces);
    if (!Array.isArray(current.ranges))
        return Number.isSafeInteger(current.nextSlot) && current.nextSlot > 0
            && current.nextSlot < slots && validStats(current, current.nextSlot);
    let start = 0;
    for (const range of current.ranges) {
        if (!validRange(range, start, slots)) return false;
        start = range.end;
    }
    return start === slots;
}

function loadCheckpoint(filename, identity, ordered, onProgress) {
    const empty = { ...identity, shards: [], current: null };
    let saved;
    try {
        const { state, sha256 } = JSON.parse(fs.readFileSync(filename, 'utf8')) || {};
        if (state && sha256 === checkpointHash(state)) saved = state;
    }
    catch (error) {
        if (error.code === 'ENOENT') return empty;
        if (!(error instanceof SyntaxError)) throw error;
    }
    const valid = saved && Object.entries(identity).every(([key, value]) => saved[key] === value)
        && Array.isArray(saved.shards) && saved.shards.length <= ordered.length
        && saved.shards.every((shard, index) => {
            const entry = ordered[index];
            return validStats(shard) && shard.file === entry.file && shard.format === entry.format
                && shard.sha256 === entry.sha256 && shard.bytes === entry.bytes && matchesExpected(shard, entry)
                && (entry.format === 'legacy-v1' || (shard.pieceCount === entry.pieces
                    && shard.slots === denseSlotCount(entry.pieces) && shard.positions <= shard.slots));
        });
    if (valid && validProgress(saved.current, ordered[saved.shards.length])) return saved;
    onProgress?.(`verification checkpoint incompatible or damaged; starting from slot 0: ${filename}`);
    return empty;
}

function checkpointHash(state) {
    return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function saveCheckpoint(filename, state) {
    atomicWriteJson(filename, { sha256: checkpointHash(state), state });
}

function scanRange(shard, catalog, start, end, progress, checkpoint) {
    const { records, pieceCount } = shard;
    const slots = denseSlotCount(pieceCount);
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount);
    let { nextSlot = start, positions = 0, edges = 0, wins = 0, draws = 0, losses = 0, maxDtm = 0 } =
        checkpoint?.current || {};
    const variants = 4 ** pieceCount, slotsPerRank = variants * 2;
    let rankStart = nextSlot - nextSlot % slotsPerRank;
    let rankEnd = rankStart + slotsPerRank;
    if (nextSlot < end) unrankSquares(rankStart / slotsPerRank, pieceCount, squares);
    let nextProgress = performance.now() + 15000;
    const interval = checkpoint?.intervalMs ?? 30000;
    let nextSave = performance.now() + interval;
    let nextTick = progress || checkpoint ? nextSlot + 4096 : end;
    for (let slot = nextSlot; slot < end; slot++) {
        if (slot === nextTick) {
            nextTick += 4096;
            const now = performance.now();
            if (checkpoint && now >= nextSave) {
                checkpoint.save({ nextSlot: slot, positions, edges, wins, draws, losses, maxDtm });
                nextSave = now + interval;
            }
            if (progress && now >= nextProgress) {
                progress(`verify ${pieceCount} pieces | ${slot}/${slots} slots | ${(100 * slot / slots).toFixed(2)}%`);
                nextProgress = now + 15000;
            }
        }
        if (slot === rankEnd) {
            rankStart = rankEnd;
            rankEnd += slotsPerRank;
            unrankSquares(rankStart / slotsPerRank, pieceCount, squares);
        }
        const b = board.b; b.fill(0);
        let assignment = Math.floor((slot - rankStart) / 2);
        for (let i = 0; i < pieceCount; i++) {
            const type = assignment & 3; assignment = Math.floor(assignment / 4);
            b[type] = (b[type] | ((1 << squares[i]) >>> 0)) >>> 0;
        }
        const validBoard = (b[0] & WHITE_PROMOTION_BB) === 0 && (b[2] & BLACK_PROMOTION_BB) === 0;
        const side = slot % 2;
        board.sideToMove = side;
        board.pieceTotal = pieceCount;
        const hit = records ? null : shard.probe(board);
        const code = records ? records.getCode(slot) : hit ? wdlToCode(hit.wdl) : STATE_INVALID;
        const dtm = records ? records.getDtm(slot) : hit?.dtm ?? 0;
        if (!validBoard) {
            if (code !== STATE_INVALID) throw new Error(`Invalid board has data at ${pieceCount}:${slot}`);
            continue;
        }
        if (code < STATE_LOSS || code > STATE_WIN || dtm === DTM_UNKNOWN)
            throw new Error(`Unresolved valid state at ${pieceCount}:${slot}`);
        positions++; maxDtm = Math.max(maxDtm, dtm);
        generateAllMoves(board, side, list); edges += list.count;
        if (edges > Number.MAX_SAFE_INTEGER) throw new Error('Edge count exceeds safe integer range');
        let lossChildren = 0, drawChildren = 0, winChildren = 0;
        let minLossDtm = DTM_UNKNOWN, maxWinDtm = 0;
        for (let move = 0; move < list.count; move++) {
            applyMove(board, list.lo[move], list.hi[move], side, 0);
            board.sideToMove = side ^ 1; board.reversiblePly = 0;
            board.pieceTotal = popcount((b[0] | b[1] | b[2] | b[3]) >>> 0);
            const child = catalog.probe(board);
            undoMove(board, 0);
            if (!child) throw new Error(`Missing child from ${pieceCount}:${slot}`);
            if (child.wdl < 0) { lossChildren++; minLossDtm = Math.min(minLossDtm, child.dtm); }
            else if (child.wdl > 0) { winChildren++; maxWinDtm = Math.max(maxWinDtm, child.dtm); }
            else drawChildren++;
        }
        if (code === STATE_WIN) {
            wins++;
            if (!lossChildren || dtm !== minLossDtm + 1) throw new Error(`Invalid WIN/DTM at ${pieceCount}:${slot}`);
        } else if (code === STATE_LOSS) {
            losses++;
            if (list.count === 0 ? dtm !== 0 : winChildren !== list.count || dtm !== maxWinDtm + 1)
                throw new Error(`Invalid LOSS/DTM at ${pieceCount}:${slot}`);
        } else {
            draws++;
            if (lossChildren || !drawChildren || dtm !== 0) throw new Error(`Invalid DRAW at ${pieceCount}:${slot}`);
        }
    }
    return { positions, edges, wins, draws, losses, maxDtm };
}

function shardStats(pieceCount, expected, parts) {
    const result = { pieceCount, slots: denseSlotCount(pieceCount), positions: 0, edges: 0,
        wins: 0, draws: 0, losses: 0, maxDtm: 0 };
    for (const part of parts) for (const key of STAT_KEYS)
        result[key] = key === 'maxDtm' ? Math.max(result[key], part[key]) : result[key] + part[key];
    if (!validStats(result, result.slots)) throw new Error(`Invalid statistics for ${pieceCount}-piece shard`);
    for (const key of ['slots', ...STAT_KEYS])
        if (expected[key] !== undefined && expected[key] !== result[key])
            throw new Error(`Manifest ${key} mismatch for ${pieceCount}-piece shard`);
    return result;
}

function verifyDenseShard(shard, catalog, expected = {}, progress, checkpoint) {
    const stats = scanRange(shard, catalog, 0, denseSlotCount(shard.pieceCount), progress, checkpoint);
    return shardStats(shard.pieceCount, expected, [stats]);
}

function readManifest(filename) {
    const resolved = path.resolve(filename), manifestBytes = fs.readFileSync(resolved);
    const manifest = parseManifest(JSON.parse(manifestBytes), resolved);
    const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
    const coverage = new Set();
    for (const shard of manifest.shards) {
        const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
        for (let pieces = min; pieces <= max; pieces++) coverage.add(pieces);
    }
    for (let pieces = 1; pieces <= manifest.maxPieces; pieces++)
        if (!coverage.has(pieces)) throw new Error(`Manifest does not cover ${pieces}-piece positions`);
    const ordered = [...manifest.shards].sort((a, b) => (a.maxPieces || a.pieces) - (b.maxPieces || b.pieces));
    return { resolved, manifest, manifestSha256, ordered };
}

function checkShard(directory, entry) {
    const filename = path.resolve(directory, entry.file);
    if (fs.statSync(filename).size !== entry.bytes) throw new Error(`Size mismatch: ${entry.file}`);
    if (sha256FileSync(filename) !== entry.sha256.toLowerCase()) throw new Error(`SHA-256 mismatch: ${entry.file}`);
    return filename;
}

function makeReport({ resolved, manifest, manifestSha256 }, shards) {
    const positions = shards.reduce((sum, shard) => sum + shard.positions, 0);
    const edges = shards.reduce((sum, shard) => sum + shard.edges, 0);
    if (!Number.isSafeInteger(positions) || !Number.isSafeInteger(edges))
        throw new Error('Catalog totals exceed safe integer range');
    return { format: REPORT_FORMAT, rulesRevision: RULES_REVISION, valid: true,
        manifest: path.basename(resolved), manifestSha256, maxPieces: manifest.maxPieces, positions, edges, shards };
}

function verifySet(filename, options = {}) {
    const input = readManifest(filename);
    const { resolved, manifestSha256, ordered } = input;
    const checkpointFile = options.checkpointFile && path.resolve(options.checkpointFile);
    const saved = checkpointFile
        ? loadCheckpoint(checkpointFile, verificationIdentity(manifestSha256), ordered, options.onProgress) : null;
    const catalog = new TablebaseSet(resolved), shardReports = [];
    const cacheMb = Math.max(1, Math.floor((options.cacheMb ?? 256) / ordered.length));
    try {
        for (const entry of ordered) {
            const shardFile = checkShard(path.dirname(resolved), entry);
            const cached = saved?.shards[shardReports.length];
            let stats;
            if (entry.format === 'legacy-v1') {
                const provider = EndgameTablebase.load(shardFile);
                catalog.add(provider, entry.minPieces || 1, entry.maxPieces || provider.maxPieces);
                if (!cached) stats = verifyTablebase(provider.data);
            } else if (entry.format === 'dense-v2' || entry.format === COMPACT_FORMAT) {
                const Shard = entry.format === COMPACT_FORMAT ? CompactTablebaseShard : DenseTablebaseShard;
                const provider = Shard.load(shardFile, providerOptions(cacheMb, options.pageKb));
                catalog.add(provider, entry.pieces, entry.pieces);
                if (provider.pieceCount !== entry.pieces) throw new Error(`Piece count mismatch: ${entry.file}`);
                if (!cached) {
                    const current = saved?.current?.nextSlot ? saved.current : null;
                    options.onProgress?.(`verify ${entry.pieces} pieces | ${entry.format}`
                        + (current ? ` | resume slot ${current.nextSlot}` : ''));
                    stats = verifyDenseShard(provider, catalog, entry, options.onProgress, saved && {
                        current, intervalMs: options.checkpointIntervalMs,
                        save(state) {
                            saved.current = { file: entry.file, ...state };
                            saveCheckpoint(checkpointFile, saved);
                            options.onCheckpoint?.(saved.current);
                        },
                    });
                }
            } else throw new Error(`Unsupported shard format: ${entry.format}`);
            const report = cached || { format: entry.format, file: entry.file, sha256: entry.sha256, bytes: entry.bytes, ...stats };
            shardReports.push(report);
            if (cached) options.onProgress?.(`verified shard resumed: ${entry.file}`);
            else if (saved) {
                saved.shards.push(report);
                saved.current = null;
                saveCheckpoint(checkpointFile, saved);
            }
        }
    } finally { catalog.close(); }
    return makeReport(input, shardReports);
}

function rangeWorker(data, update) {
    const catalog = new TablebaseSet(data.resolved);
    try {
        for (const entry of data.entries) {
            const filename = path.resolve(path.dirname(data.resolved), entry.file);
            const Shard = entry.format === COMPACT_FORMAT ? CompactTablebaseShard : DenseTablebaseShard;
            const provider = Shard.load(filename, providerOptions(data.cacheMb, data.pageKb));
            catalog.add(provider, entry.pieces, entry.pieces);
            if (provider.pieceCount !== entry.pieces) throw new Error(`Piece count mismatch: ${entry.file}`);
        }
        const { range, pieces } = data;
        const stats = scanRange(catalog.providers.get(pieces), catalog, range.start, range.end, null, {
            current: range, intervalMs: data.intervalMs, save: update,
        });
        return { ...stats, nextSlot: range.end };
    } finally { catalog.close(); }
}

function splitRanges(slots, workers) {
    const count = Math.min(workers, Math.max(1, Math.ceil(slots / 8192)));
    const empty = Object.fromEntries(STAT_KEYS.map(key => [key, 0]));
    const span = Math.floor(slots / count), remainder = slots % count;
    return Array.from({ length: count }, (_, i) => {
        const start = i * span + Math.min(i, remainder);
        return { start, end: start + span + Number(i < remainder), nextSlot: start, ...empty };
    });
}

function providerOptions(cacheMb, pageKb) {
    // A page must fit even when the total budget is split among workers.
    return { mode: 'paged', cacheMb, pageKb: Math.min(pageKb || 1024, 1024 * cacheMb) };
}

async function verifyRanges(input, entry, index, ranges, workers, options, save) {
    const entries = input.ordered.slice(0, index + 1);
    const jobs = ranges.filter(range => range.nextSlot < range.end);
    const active = new Set();
    const cacheMb = Math.max(1, Math.floor((options.cacheMb ?? 256) / (workers * entries.length)));
    const slots = denseSlotCount(entry.pieces);
    let nextProgress = 0;
    let failure;
    function verifyRange(range) {
        const worker = new Worker(__filename, { workerData: { resolved: input.resolved, entries,
            pieces: entry.pieces, range, cacheMb, pageKb: options.pageKb, intervalMs: options.checkpointIntervalMs } });
        active.add(worker);
        return new Promise((resolve, reject) => {
            worker.on('error', reject);
            worker.on('message', ({ stats, done }) => {
                if (failure) return;
                try {
                    const snapshot = { ...range, ...stats };
                    if (!validRange(snapshot, range.start, slots) || snapshot.nextSlot < range.nextSlot
                        || snapshot.end !== range.end
                        || done !== (snapshot.nextSlot === range.end))
                        throw new Error('Invalid verification worker progress');
                    Object.assign(range, stats);
                    save();
                    if (performance.now() >= nextProgress) {
                        const covered = ranges.reduce((sum, item) => sum + item.nextSlot - item.start, 0);
                        options.onProgress?.(`verify ${entry.pieces} pieces | ${covered}/${slots} slots | ${(covered / slots * 100).toFixed(2)}%`);
                        nextProgress = performance.now() + 15000;
                    }
                } catch (error) { failure = error; reject(error); }
            });
            worker.once('exit', code => {
                active.delete(worker);
                if (code || range.nextSlot !== range.end) reject(new Error(`Verification worker exited before the range was committed (code ${code})`));
                else resolve();
            });
        });
    }
    try {
        await Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, async () => {
            while (jobs.length && !failure) {
                try { await verifyRange(jobs.shift()); }
                catch (error) { failure = error; throw error; }
            }
        }));
    } finally { await Promise.allSettled([...active].map(worker => worker.terminate())); }
    return shardStats(entry.pieces, entry, ranges);
}

async function verifySetParallel(filename, options = {}) {
    const workers = options.workers ?? 1;
    if (!Number.isInteger(workers) || workers < 1 || workers > MAX_VERIFY_WORKERS)
        throw new Error(`Expected 1–${MAX_VERIFY_WORKERS} verification workers`);
    const input = readManifest(filename);
    if (input.ordered.some(entry => entry.format === 'legacy-v1')) return verifySet(filename, options);
    const { resolved, manifestSha256, ordered } = input;
    const checkpointFile = options.checkpointFile && path.resolve(options.checkpointFile);
    const saved = checkpointFile ? loadCheckpoint(checkpointFile, verificationIdentity(manifestSha256), ordered,
        options.onProgress) : { shards: [], current: null };
    const resumeRanges = saved.current?.ranges;
    if (workers === 1 && !resumeRanges) return verifySet(filename, options);
    const shards = [];
    const save = () => { if (checkpointFile) saveCheckpoint(checkpointFile, saved); };
    for (const [index, entry] of ordered.entries()) {
        checkShard(path.dirname(resolved), entry);
        let report = saved.shards[index];
        if (!report) {
            const slots = denseSlotCount(entry.pieces);
            const activeWorkers = Math.min(workers, Math.max(1, Math.floor((options.cacheMb ?? 256) / (index + 1))));
            // Keep existing ranges on restart so only assignment of workers changes.
            const ranges = saved.current?.ranges || (saved.current
                ? [{ start: 0, end: slots, ...Object.fromEntries(STAT_KEYS.map(key => [key, saved.current[key]])),
                    nextSlot: saved.current.nextSlot }] : splitRanges(slots, activeWorkers));
            saved.current = { file: entry.file, ranges };
            save();
            const covered = ranges.reduce((sum, range) => sum + range.nextSlot - range.start, 0);
            options.onProgress?.(`verify ${entry.pieces} pieces | ${Math.min(activeWorkers, ranges.length)} workers`
                + (covered ? ` | resume ${covered}/${slots} slots` : ''));
            const stats = await verifyRanges(input, entry, index, ranges, activeWorkers, options, () => {
                save();
                options.onCheckpoint?.(saved.current);
            });
            report = { format: entry.format, file: entry.file, sha256: entry.sha256, bytes: entry.bytes, ...stats };
            saved.shards.push(report);
            saved.current = null;
            save();
        } else options.onProgress?.(`verified shard resumed: ${entry.file}`);
        shards.push(report);
    }
    return makeReport(input, shards);
}

async function main() {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
        resume: { type: 'boolean' }, workers: { type: 'string' }, 'cache-mb': { type: 'string' },
    } });
    if (positionals.length > 2)
        throw new Error('Usage: verify-tablebase-set.js [manifest] [report] [--resume] [--workers N] [--cache-mb N]');
    const filename = positionals[0] || 'tablebases/endgames-compact/tablebases.json';
    const reportFile = positionals[1] || path.resolve(path.dirname(filename), 'tablebases.verify.json');
    if (path.resolve(filename) === path.resolve(reportFile)) throw new Error('Report and manifest must use different paths');
    const checkpointFile = values.resume ? reportFile + '.progress.json' : undefined;
    const cacheMb = Number(values['cache-mb'] ?? 256);
    if (!Number.isSafeInteger(cacheMb) || cacheMb < 1) throw new Error('Expected positive --cache-mb');
    const started = performance.now();
    const report = await verifySetParallel(filename, { checkpointFile, workers: Number(values.workers ?? 1),
        cacheMb, onProgress: message => console.error(message) });
    report.seconds = (performance.now() - started) / 1000;
    atomicWriteJson(reportFile, report);
    if (checkpointFile) fs.rmSync(checkpointFile, { force: true });
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) {
    if (!isMainThread) {
        const stats = rangeWorker(workerData, progress => parentPort.postMessage({ stats: progress, done: false }));
        parentPort.postMessage({ stats, done: true });
    } else main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
}
module.exports = { verifyDenseShard, verifySet, verifySetParallel, atomicWriteJson, atomicWriteFile,
    readManifest, checkShard, makeReport, matchesExpected, validStats, REPORT_FORMAT };
