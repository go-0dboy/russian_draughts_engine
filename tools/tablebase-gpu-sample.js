'use strict';

// First WDL pass on a deterministic sample of KKK versus KK positions.
const fs = require('node:fs');
const { BitBoard } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { TablebaseSet, STATE_UNKNOWN, STATE_LOSS, STATE_DRAW, STATE_WIN } = require('../tablebase-set.js');

function sample(source, output, count) {
    const start = performance.now();
    const lower = TablebaseSet.load(source, { verify: true });
    const board = new BitBoard(), list = new MoveList(), childMoves = new MoveList();
    const offsets = Buffer.alloc((count + 1) * 4), edges = Buffer.allocUnsafe(count * 256);
    const expected = Buffer.alloc(count);
    let length = 0, seed = 0xDFEB5013, evaluated = 0;
    function next() {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        return seed >>> 0;
    }
    try {
        for (let row = 0; row < count; row++) {
            let occupied = 0;
            board.b.fill(0);
            for (let piece = 0; piece < 5; piece++) {
                let square;
                do { square = 1 << (next() % 32); } while (occupied & square);
                occupied |= square;
                board.b[piece < 3 ? 1 : 3] |= square;
            }
            const side = next() & 1;
            generateAllMoves(board, side, list);
            let anyLoss = false, allWin = true;
            for (let move = 0; move < list.count; move++) {
                applyMove(board, list.lo[move], list.hi[move], side, 0);
                const captures = list.hi[move] !== 0;
                board.sideToMove = side ^ 1;
                let code;
                if (captures) {
                    const child = lower.probe(board);
                    if (!child) throw new Error('Missing lower-table child');
                    code = child.wdl > 0 ? STATE_WIN : child.wdl < 0 ? STATE_LOSS : STATE_DRAW;
                } else {
                    generateAllMoves(board, side ^ 1, childMoves);
                    code = childMoves.count === 0 ? STATE_LOSS : STATE_UNKNOWN;
                }
                undoMove(board, 0);
                edges[length++] = code;
                anyLoss ||= code === STATE_LOSS;
                allWin &&= code === STATE_WIN;
            }
            offsets.writeUInt32LE(length, (row + 1) * 4);
            expected[row] = anyLoss ? STATE_WIN : allWin ? STATE_LOSS : STATE_UNKNOWN;
            evaluated += Number(expected[row] !== STATE_UNKNOWN);
        }
    } finally { lower.close(); }
    fs.mkdirSync(output);
    fs.writeFileSync(output + '/offsets.u32', offsets);
    fs.writeFileSync(output + '/edges.u8', edges.subarray(0, length));
    fs.writeFileSync(output + '/expected.u8', expected);
    console.log(JSON.stringify({ count, edges: length, evaluated, preparationMs: performance.now() - start }));
}

const [, , source, output, count = '200000'] = process.argv;
if (!source || !output || !/^\d+$/.test(count) || Number(count) < 1 || Number(count) > 1000000)
    throw new Error('Usage: tablebase-gpu-sample.js <checked-manifest> <new-directory> [1..1000000]');
sample(source, output, Number(count));
