'use strict';
const { REVERSIBLE_PLY_LIMIT } = require('../tablebase');
const { TablebaseSet } = require('../tablebase-set');
const { parsePosition } = require('../notation');
const { moves, after } = require('./promotion-suite');

// Unknown leaves contribute the entire WDL interval. Only a collapsed
// interval is exact. Stop before repetition or reversible-clock ambiguity.
function bounds(p, tb, remaining, budget, path = new Set()) {
    if (--budget.nodes < 0 || p.reversiblePly >= REVERSIBLE_PLY_LIMIT) return [-1, 1];
    const id = p.sideToMove + ':' + p.b.join(',');
    if (path.has(id)) return [-1, 1];
    const hit = tb.probeScore(p);
    if (hit) return [hit.wdl, hit.wdl];
    const legal = moves(p);
    if (!legal.length) return [-1, -1];
    if (!remaining) return [-1, 1];
    path.add(id);
    let low = -1, high = -1;
    for (const m of legal) {
        const [a, b] = bounds(after(p, m), tb, remaining - 1, budget, path);
        low = Math.max(low, -b || 0);
        high = Math.max(high, -a || 0);
        if (low === 1) break;
    }
    path.delete(id);
    return [low, high];
}

function prove(fen, tb) {
    const p = parsePosition(fen);
    return Object.fromEntries(moves(p).map(m => {
        const [a, b] = bounds(after(p, m), tb, 5, { nodes: 3000 },
            new Set([p.sideToMove + ':' + p.b.join(',')]));
        return [m.text, [-b || 0, -a || 0]];
    }));
}

if (require.main === module) {
    const tb = TablebaseSet.load('tablebases/endgames-compact/tablebases.json');
    try {
        for (const x of require('../test/quiet-combinations.json').cases.filter(x => x.split === 'dev'))
            console.log(x.gameId, JSON.stringify(prove(x.fen, tb)));
    } finally { tb.close(); }
}
module.exports = { bounds, prove };
