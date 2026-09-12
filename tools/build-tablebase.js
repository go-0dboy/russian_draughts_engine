'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { BitBoard, SQUARE_BB } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { HEADER_SIZE, RECORD_SIZE, MAGIC, FORMAT_VERSION, REVERSIBLE_PLY_LIMIT,
    RULES_REVISION, TablebaseIndex } = require('../tablebase.js');

const UNKNOWN = 2;
const WIN = 1;
const DRAW = 0;
const LOSS = -1;
const DTM_UNKNOWN = 0xFFFF;

function enumeratePositions(maxPieces, visitor) {
    const squares = new Int8Array(maxPieces);
    function assignments(pieceCount) {
        const variants = 1 << (pieceCount * 2);
        for (let encoded = 0; encoded < variants; encoded++) {
            let value = encoded, valid = true;
            const boards = [0, 0, 0, 0];
            for (let i = 0; i < pieceCount; i++) {
                const piece = (value & 3) + 1;
                value >>>= 2;
                const square = squares[i];
                if (piece === 1 && square < 4 || piece === 3 && square >= 28) {
                    valid = false;
                    break;
                }
                boards[piece - 1] = (boards[piece - 1] | SQUARE_BB[square]) >>> 0;
            }
            if (!valid) continue;
            visitor(boards[0], boards[1], boards[2], boards[3], 0);
            visitor(boards[0], boards[1], boards[2], boards[3], 1);
        }
    }
    function choose(pieceCount, depth, start) {
        if (depth === pieceCount) {
            assignments(pieceCount);
            return;
        }
        const remaining = pieceCount - depth;
        for (let square = start; square <= 32 - remaining; square++) {
            squares[depth] = square;
            choose(pieceCount, depth + 1, square + 1);
        }
    }
    for (let pieces = 1; pieces <= maxPieces; pieces++) choose(pieces, 0, 0);
}

function createStateSpace(maxPieces) {
    if (!Number.isInteger(maxPieces) || maxPieces < 1 || maxPieces > 3)
        throw new RangeError('Supported tablebase size is 1..3 pieces');
    let count = 0;
    enumeratePositions(maxPieces, () => count++);
    const data = { maxPieces, count, reversiblePlyLimit: REVERSIBLE_PLY_LIMIT,
        b0: new Uint32Array(count), b1: new Uint32Array(count),
        b2: new Uint32Array(count), b3: new Uint32Array(count),
        side: new Uint8Array(count), wdl: new Int8Array(count), dtm: new Uint16Array(count) };
    data.wdl.fill(UNKNOWN);
    let index = 0;
    enumeratePositions(maxPieces, (b0, b1, b2, b3, side) => {
        data.b0[index] = b0; data.b1[index] = b1;
        data.b2[index] = b2; data.b3[index] = b3;
        data.side[index] = side;
        index++;
    });
    return data;
}

function setBoard(board, data, index) {
    board.b[0] = data.b0[index]; board.b[1] = data.b1[index];
    board.b[2] = data.b2[index]; board.b[3] = data.b3[index];
}

function childIndex(board, side, moveList, move, index) {
    applyMove(board, moveList.lo[move], moveList.hi[move], side, 0);
    const child = index.get(board.b[0], board.b[1], board.b[2], board.b[3], side ^ 1);
    undoMove(board, 0);
    if (child < 0) throw new Error('Generated child is absent from tablebase state space');
    return child;
}

function solveWdl(data, options = {}) {
    const index = new TablebaseIndex(data), board = new BitBoard(), list = new MoveList();
    let terminals = 0;
    for (let state = 0; state < data.count; state++) {
        setBoard(board, data, state);
        generateAllMoves(board, data.side[state], list);
        if (list.count === 0) { data.wdl[state] = LOSS; terminals++; }
    }
    let pass = 0;
    while (true) {
        let changed = 0;
        for (let state = 0; state < data.count; state++) {
            if (data.wdl[state] !== UNKNOWN) continue;
            setBoard(board, data, state);
            const side = data.side[state];
            generateAllMoves(board, side, list);
            let hasLoss = false, allWin = true;
            for (let move = 0; move < list.count; move++) {
                const outcome = data.wdl[childIndex(board, side, list, move, index)];
                if (outcome === LOSS) { hasLoss = true; break; }
                if (outcome !== WIN) allWin = false;
            }
            if (hasLoss) { data.wdl[state] = WIN; changed++; }
            else if (allWin) { data.wdl[state] = LOSS; changed++; }
        }
        pass++;
        if (options.progress) options.progress({ phase: 'wdl', pass, changed });
        if (changed === 0) break;
    }
    for (let state = 0; state < data.count; state++)
        if (data.wdl[state] === UNKNOWN) data.wdl[state] = DRAW;
    return { index, terminals, passes: pass };
}

function solveDtm(data, index, options = {}) {
    const board = new BitBoard(), list = new MoveList();
    data.dtm.fill(DTM_UNKNOWN);
    for (let state = 0; state < data.count; state++) {
        if (data.wdl[state] !== LOSS) continue;
        setBoard(board, data, state);
        generateAllMoves(board, data.side[state], list);
        if (list.count === 0) data.dtm[state] = 0;
    }
    let pass = 0;
    while (true) {
        let changed = 0;
        for (let state = 0; state < data.count; state++) {
            const outcome = data.wdl[state];
            if (outcome === DRAW || outcome === LOSS && data.dtm[state] === 0) continue;
            setBoard(board, data, state);
            const side = data.side[state];
            generateAllMoves(board, side, list);
            if (outcome === WIN) {
                let best = DTM_UNKNOWN;
                for (let move = 0; move < list.count; move++) {
                    const child = childIndex(board, side, list, move, index);
                    if (data.wdl[child] === LOSS && data.dtm[child] !== DTM_UNKNOWN)
                        best = Math.min(best, data.dtm[child] + 1);
                }
                if (best < data.dtm[state]) { data.dtm[state] = best; changed++; }
            } else {
                let worst = 0, ready = true;
                for (let move = 0; move < list.count; move++) {
                    const child = childIndex(board, side, list, move, index);
                    if (data.wdl[child] !== WIN || data.dtm[child] === DTM_UNKNOWN) { ready = false; break; }
                    worst = Math.max(worst, data.dtm[child] + 1);
                }
                if (ready && worst < data.dtm[state]) { data.dtm[state] = worst; changed++; }
            }
        }
        pass++;
        if (options.progress) options.progress({ phase: 'dtm', pass, changed });
        if (changed === 0) break;
        if (pass > 1000) throw new Error('DTM solver did not converge');
    }
    for (let state = 0; state < data.count; state++) {
        if (data.wdl[state] === DRAW) data.dtm[state] = 0;
        else if (data.dtm[state] === DTM_UNKNOWN) throw new Error(`Unresolved DTM at state ${state}`);
    }
    return { passes: pass };
}

function buildTablebase(maxPieces, options = {}) {
    const data = createStateSpace(maxPieces);
    const wdl = solveWdl(data, options);
    const dtm = solveDtm(data, wdl.index, options);
    return { data, stats: tablebaseStats(data, { wdlPasses: wdl.passes, dtmPasses: dtm.passes,
        terminals: wdl.terminals }) };
}

function tablebaseStats(data, extra = {}) {
    let wins = 0, draws = 0, losses = 0, maxDtm = 0;
    for (let i = 0; i < data.count; i++) {
        if (data.wdl[i] > 0) wins++;
        else if (data.wdl[i] < 0) losses++;
        else draws++;
        maxDtm = Math.max(maxDtm, data.dtm[i]);
    }
    return { maxPieces: data.maxPieces, positions: data.count, wins, draws, losses, maxDtm, ...extra };
}

function encodeTablebase(data) {
    const buffer = Buffer.allocUnsafe(HEADER_SIZE + data.count * RECORD_SIZE);
    buffer.write(MAGIC, 0, 8, 'ascii');
    buffer.writeUInt32LE(FORMAT_VERSION, 8);
    buffer.writeUInt32LE(data.maxPieces, 12);
    buffer.writeUInt32LE(data.count, 16);
    buffer.writeUInt32LE(RECORD_SIZE, 20);
    buffer.writeUInt32LE(REVERSIBLE_PLY_LIMIT, 24);
    buffer.writeUInt32LE(RULES_REVISION, 28);
    for (let index = 0, offset = HEADER_SIZE; index < data.count; index++, offset += RECORD_SIZE) {
        buffer.writeUInt32LE(data.b0[index], offset); buffer.writeUInt32LE(data.b1[index], offset + 4);
        buffer.writeUInt32LE(data.b2[index], offset + 8); buffer.writeUInt32LE(data.b3[index], offset + 12);
        buffer[offset + 16] = data.side[index]; buffer.writeInt8(data.wdl[index], offset + 17);
        buffer.writeUInt16LE(data.dtm[index], offset + 18);
    }
    return buffer;
}

function main() {
    const maxPieces = Number(process.argv[2] || 2);
    const output = path.resolve(process.argv[3] || `tablebases/endgames-${maxPieces}.jstb`);
    const started = performance.now();
    const result = buildTablebase(maxPieces, { progress: info => {
        if (info.changed) console.log(`${info.phase} pass ${info.pass}: ${info.changed} resolved`);
    }});
    const buffer = encodeTablebase(result.data);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, buffer);
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const meta = { format: 'js-russian-draughts-tablebase-meta-v1', rulesRevision: RULES_REVISION,
        file: path.basename(output),
        bytes: buffer.length, sha256, seconds: (performance.now() - started) / 1000, ...result.stats };
    fs.writeFileSync(output + '.json', JSON.stringify(meta, null, 2) + '\n');
    console.log(JSON.stringify(meta, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { UNKNOWN, WIN, DRAW, LOSS, DTM_UNKNOWN, enumeratePositions, createStateSpace,
    solveWdl, solveDtm, buildTablebase, tablebaseStats, encodeTablebase, setBoard, childIndex };
