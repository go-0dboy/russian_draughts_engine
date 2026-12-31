'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BitBoard, popcount, WHITE_PROMOTION_BB, BLACK_PROMOTION_BB } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { EndgameTablebase, RULES_REVISION } = require('../tablebase.js');
const { verifyTablebase } = require('./verify-tablebase.js');
const { TablebaseSet, DenseTablebaseShard, CompactTablebaseShard, COMPACT_FORMAT, STATE_INVALID, STATE_LOSS,
    STATE_WIN, DTM_UNKNOWN, denseSlotCount, wdlToCode, decodeSlot, sha256FileSync, parseManifest } =
    require('../tablebase-set.js');

function verifyDenseShard(shard, catalog, expected = {}) {
    const { records, pieceCount } = shard;
    const slots = denseSlotCount(pieceCount);
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount);
    let positions = 0, edges = 0, wins = 0, draws = 0, losses = 0, maxDtm = 0;
    for (let slot = 0; slot < slots; slot++) {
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
    for (const key of ['slots', 'positions', 'edges', 'wins', 'draws', 'losses', 'maxDtm'])
        if (expected[key] !== undefined && expected[key] !== result[key])
            throw new Error(`Manifest ${key} mismatch for ${pieceCount}-piece shard`);
    return result;
}

function verifySet(filename, options = {}) {
    const resolved = path.resolve(filename), manifestBytes = fs.readFileSync(resolved);
    const manifest = parseManifest(JSON.parse(manifestBytes), resolved);
    const coverage = new Set();
    for (const shard of manifest.shards) {
        const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
        for (let pieces = min; pieces <= max; pieces++) coverage.add(pieces);
    }
    for (let pieces = 1; pieces <= manifest.maxPieces; pieces++)
        if (!coverage.has(pieces)) throw new Error(`Manifest does not cover ${pieces}-piece positions`);
    const catalog = new TablebaseSet(resolved), shardReports = [];
    let totalPositions = 0, totalEdges = 0;
    try {
        const ordered = [...manifest.shards].sort((a, b) => (a.maxPieces || a.pieces) - (b.maxPieces || b.pieces));
        for (const entry of ordered) {
            const shardFile = path.resolve(path.dirname(resolved), entry.file);
            if (fs.statSync(shardFile).size !== entry.bytes) throw new Error(`Size mismatch: ${entry.file}`);
            const sha256 = sha256FileSync(shardFile);
            if (entry.sha256 && entry.sha256 !== sha256) throw new Error(`SHA-256 mismatch: ${entry.file}`);
            if (entry.format === 'legacy-v1') {
                const provider = EndgameTablebase.load(shardFile), stats = verifyTablebase(provider.data);
                catalog.add(provider, entry.minPieces || 1, entry.maxPieces || provider.maxPieces);
                shardReports.push({ format: entry.format, file: entry.file, sha256,
                    bytes: fs.statSync(shardFile).size, ...stats });
                totalPositions += stats.positions; totalEdges += stats.edges;
            } else if (entry.format === 'dense-v2' || entry.format === COMPACT_FORMAT) {
                const Shard = entry.format === COMPACT_FORMAT ? CompactTablebaseShard : DenseTablebaseShard;
                const provider = Shard.load(shardFile, { mode: 'paged',
                    cacheMb: options.cacheMb || 256, pageKb: options.pageKb || 1024 });
                catalog.add(provider, entry.pieces, entry.pieces);
                if (provider.pieceCount !== entry.pieces) throw new Error(`Piece count mismatch: ${entry.file}`);
                const stats = verifyDenseShard(provider, catalog, entry);
                shardReports.push({ format: entry.format, file: entry.file, sha256,
                    bytes: fs.statSync(shardFile).size, ...stats });
                totalPositions += stats.positions; totalEdges += stats.edges;
            } else throw new Error(`Unsupported shard format: ${entry.format}`);
        }
    } finally { catalog.close(); }
    return { format: 'js-russian-draughts-tablebase-set-verification-v2',
        rulesRevision: RULES_REVISION, valid: true,
        manifest: path.basename(resolved), manifestSha256: sha256FileSync(resolved),
        maxPieces: manifest.maxPieces, positions: totalPositions, edges: totalEdges, shards: shardReports };
}

function main() {
    const filename = process.argv[2] || 'tablebases/endgames-compact/tablebases.json';
    const reportFile = process.argv[3] || path.resolve(path.dirname(filename), 'tablebases.verify.json');
    const started = performance.now(), report = verifySet(filename);
    report.seconds = (performance.now() - started) / 1000;
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { verifyDenseShard, verifySet };
