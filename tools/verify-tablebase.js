'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { BitBoard, popcount, WHITE_PROMOTION_BB, BLACK_PROMOTION_BB } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { parseTablebase, TablebaseIndex, RULES_REVISION } = require('../tablebase.js');

function verifyTablebase(data) {
    const index = new TablebaseIndex(data), board = new BitBoard(), list = new MoveList();
    let edges = 0, wins = 0, draws = 0, losses = 0, maxDtm = 0;
    for (let state = 0; state < data.count; state++) {
        const masks = [data.b0[state], data.b1[state], data.b2[state], data.b3[state]];
        const occupied = (masks[0] | masks[1] | masks[2] | masks[3]) >>> 0;
        if (popcount(occupied) < 1 || popcount(occupied) > data.maxPieces
            || popcount(occupied) !== masks.reduce((sum, mask) => sum + popcount(mask), 0))
            throw new Error(`Invalid board at state ${state}`);
        if ((masks[0] & WHITE_PROMOTION_BB) !== 0 || (masks[2] & BLACK_PROMOTION_BB) !== 0)
            throw new Error(`Unpromoted man on a promotion square at state ${state}`);
        board.b.set(masks);
        const side = data.side[state], outcome = data.wdl[state], dtm = data.dtm[state];
        generateAllMoves(board, side, list);
        edges += list.count;
        let lossChildren = 0, drawChildren = 0, winChildren = 0;
        let minLossDtm = 0xFFFF, maxWinDtm = 0;
        for (let move = 0; move < list.count; move++) {
            applyMove(board, list.lo[move], list.hi[move], side, 0);
            const child = index.get(board.b[0], board.b[1], board.b[2], board.b[3], side ^ 1);
            undoMove(board, 0);
            if (child < 0) throw new Error(`Missing child from state ${state}`);
            if (data.wdl[child] < 0) { lossChildren++; minLossDtm = Math.min(minLossDtm, data.dtm[child]); }
            else if (data.wdl[child] > 0) { winChildren++; maxWinDtm = Math.max(maxWinDtm, data.dtm[child]); }
            else drawChildren++;
        }
        if (outcome > 0) {
            wins++;
            if (!lossChildren || dtm !== minLossDtm + 1) throw new Error(`Invalid WIN/DTM at state ${state}`);
        } else if (outcome < 0) {
            losses++;
            if (list.count === 0) {
                if (dtm !== 0) throw new Error(`Terminal DTM is not zero at state ${state}`);
            } else if (winChildren !== list.count || dtm !== maxWinDtm + 1)
                throw new Error(`Invalid LOSS/DTM at state ${state}`);
        } else {
            draws++;
            if (lossChildren || !drawChildren || dtm !== 0) throw new Error(`Invalid DRAW at state ${state}`);
        }
        maxDtm = Math.max(maxDtm, dtm);
    }
    return { maxPieces: data.maxPieces, positions: data.count, edges, wins, draws, losses, maxDtm };
}

function main() {
    const filename = path.resolve(process.argv[2] || 'tablebases/endgames-2.jstb');
    const buffer = fs.readFileSync(filename), data = parseTablebase(buffer);
    const started = performance.now(), result = verifyTablebase(data);
    const report = { format: 'js-russian-draughts-tablebase-verification-v1', rulesRevision: RULES_REVISION, valid: true,
        file: path.basename(filename), bytes: buffer.length,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        seconds: (performance.now() - started) / 1000, ...result };
    if (process.argv[3]) fs.writeFileSync(path.resolve(process.argv[3]), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { verifyTablebase };
