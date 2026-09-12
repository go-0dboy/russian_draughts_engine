'use strict';
const { Position } = require('../../position.js');
const { MoveList, generateAllMoves } = require('../../movegen.js');
const { formatPosition } = require('../../notation.js');

function policyRows(count) {
    const pos = new Position(), list = new MoveList(), rows = [];
    pos.initializePosition();
    let seed = 99123;
    for (let i = 0; i < count; i++) {
        generateAllMoves(pos, pos.sideToMove, list);
        if (!list.count || pos.historyPly() >= 80) {
            pos.initializePosition(); generateAllMoves(pos, pos.sideToMove, list);
        }
        const moves = Array.from({ length: list.count }, (_, j) => ({ lo: list.lo[j], hi: list.hi[j], policy: 1 / list.count }));
        rows.push({ fen: formatPosition(pos), visits: i % 13 + 1, moves });
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const selected = (seed >>> 0) % list.count;
        pos.doMove64(list.lo[selected], list.hi[selected]);
    }
    return rows;
}
module.exports = { policyRows };
