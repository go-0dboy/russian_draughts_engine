'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { BitBoard, popcount, WHITE_PROMOTION_BB, BLACK_PROMOTION_BB } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { EndgameTablebase, RULES_REVISION } = require('../tablebase.js');
const { verifyTablebase } = require('./verify-tablebase.js');
const { TablebaseSet, DenseTablebaseShard, CompactTablebaseShard, COMPACT_FORMAT, STATE_INVALID, STATE_LOSS,
    STATE_WIN, DTM_UNKNOWN, denseSlotCount, wdlToCode, decodeSlot, sha256FileSync, parseManifest } =
    require('../tablebase-set.js');

const STAT_KEYS = ['positions', 'edges', 'wins', 'draws', 'losses', 'maxDtm'];
const CHECKPOINT_FORMAT = 'js-russian-draughts-tablebase-verification-progress-v1';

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
    if (valid) {
        const entry = ordered[saved.shards.length], current = saved.current;
        if (current === null || (entry && entry.format !== 'legacy-v1' && current?.file === entry.file
            && Number.isSafeInteger(current.nextSlot) && current.nextSlot > 0
            && current.nextSlot < denseSlotCount(entry.pieces) && validStats(current, current.nextSlot))) return saved;
    }
    onProgress?.(`verification checkpoint incompatible or damaged; starting from slot 0: ${filename}`);
    return empty;
}

function checkpointHash(state) {
    return createHash('sha256').update(JSON.stringify(state)).digest('hex');
}

function saveCheckpoint(filename, state) {
    atomicWriteJson(filename, { sha256: checkpointHash(state), state });
}

function verifyDenseShard(shard, catalog, expected = {}, progress, checkpoint) {
    const { records, pieceCount } = shard;
    const slots = denseSlotCount(pieceCount);
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount);
    let { nextSlot = 0, positions = 0, edges = 0, wins = 0, draws = 0, losses = 0, maxDtm = 0 } =
        checkpoint?.current || {};
    let nextProgress = performance.now() + 15000;
    const interval = checkpoint?.intervalMs ?? 30000;
    let nextSave = performance.now() + interval;
    let nextTick = progress || checkpoint ? nextSlot + 4096 : slots;
    for (let slot = nextSlot; slot < slots; slot++) {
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
        const decoded = decodeSlot(slot, pieceCount, squares), b = board.b; b.fill(0);
        let assignment = decoded.assignment;
        for (let i = 0; i < pieceCount; i++) {
            const type = assignment & 3; assignment = Math.floor(assignment / 4);
            b[type] = (b[type] | ((1 << squares[i]) >>> 0)) >>> 0;
        }
        const validBoard = (b[0] & WHITE_PROMOTION_BB) === 0 && (b[2] & BLACK_PROMOTION_BB) === 0;
        const side = decoded.side;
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
    const result = { pieceCount, slots, positions, edges, wins, draws, losses, maxDtm };
    for (const key of ['slots', ...STAT_KEYS])
        if (expected[key] !== undefined && expected[key] !== result[key])
            throw new Error(`Manifest ${key} mismatch for ${pieceCount}-piece shard`);
    return result;
}

function verifySet(filename, options = {}) {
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
    const checkpointFile = options.checkpointFile && path.resolve(options.checkpointFile);
    const saved = checkpointFile
        ? loadCheckpoint(checkpointFile, verificationIdentity(manifestSha256), ordered, options.onProgress) : null;
    const catalog = new TablebaseSet(resolved), shardReports = [];
    const cacheMb = Math.max(1, Math.floor((options.cacheMb ?? 256) / manifest.shards.length));
    let totalPositions = 0, totalEdges = 0;
    try {
        for (const entry of ordered) {
            const shardFile = path.resolve(path.dirname(resolved), entry.file);
            if (fs.statSync(shardFile).size !== entry.bytes) throw new Error(`Size mismatch: ${entry.file}`);
            const sha256 = sha256FileSync(shardFile);
            if (entry.sha256 && entry.sha256 !== sha256) throw new Error(`SHA-256 mismatch: ${entry.file}`);
            const cached = saved?.shards[shardReports.length];
            let stats;
            if (entry.format === 'legacy-v1') {
                const provider = EndgameTablebase.load(shardFile);
                catalog.add(provider, entry.minPieces || 1, entry.maxPieces || provider.maxPieces);
                if (!cached) stats = verifyTablebase(provider.data);
            } else if (entry.format === 'dense-v2' || entry.format === COMPACT_FORMAT) {
                const Shard = entry.format === COMPACT_FORMAT ? CompactTablebaseShard : DenseTablebaseShard;
                const provider = Shard.load(shardFile, { mode: 'paged',
                    cacheMb, pageKb: options.pageKb || 1024 });
                catalog.add(provider, entry.pieces, entry.pieces);
                if (provider.pieceCount !== entry.pieces) throw new Error(`Piece count mismatch: ${entry.file}`);
                if (!cached) {
                    const current = saved?.current;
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
            const report = cached || { format: entry.format, file: entry.file, sha256, bytes: entry.bytes, ...stats };
            shardReports.push(report);
            totalPositions += report.positions; totalEdges += report.edges;
            if (!Number.isSafeInteger(totalEdges) || !Number.isSafeInteger(totalPositions))
                throw new Error('Catalog totals exceed safe integer range');
            if (cached) options.onProgress?.(`verified shard resumed: ${entry.file}`);
            else if (saved) {
                saved.shards.push(report);
                saved.current = null;
                saveCheckpoint(checkpointFile, saved);
            }
        }
    } finally { catalog.close(); }
    return { format: 'js-russian-draughts-tablebase-set-verification-v2',
        rulesRevision: RULES_REVISION, valid: true,
        manifest: path.basename(resolved), manifestSha256,
        maxPieces: manifest.maxPieces, positions: totalPositions, edges: totalEdges, shards: shardReports };
}

function main() {
    const args = process.argv.slice(2);
    const positional = args.filter(arg => arg !== '--resume');
    if (positional.length > 2 || positional.some(arg => arg.startsWith('--')))
        throw new Error('Usage: verify-tablebase-set.js [manifest] [report] [--resume]');
    const filename = positional[0] || 'tablebases/endgames-compact/tablebases.json';
    const reportFile = positional[1] || path.resolve(path.dirname(filename), 'tablebases.verify.json');
    if (path.resolve(filename) === path.resolve(reportFile)) throw new Error('Report and manifest must use different paths');
    const checkpointFile = args.includes('--resume') ? reportFile + '.progress.json' : undefined;
    const started = performance.now();
    const report = verifySet(filename, { checkpointFile, onProgress: message => console.error(message) });
    report.seconds = (performance.now() - started) / 1000;
    atomicWriteJson(reportFile, report);
    if (checkpointFile) fs.rmSync(checkpointFile, { force: true });
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { verifyDenseShard, verifySet, atomicWriteJson, atomicWriteFile };
