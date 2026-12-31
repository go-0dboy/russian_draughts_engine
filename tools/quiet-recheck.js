'use strict';

const fs = require('node:fs');
const { Engine } = require('../engine');
const { moves } = require('./promotion-suite');
const { profiles } = require('./quiet-stability');
const cases = require('../test/quiet-stability.json');

function scores(item, move, depth) {
    const e = new Engine({ hashMb: 16, book: false, evalFile: 'models/eval-strategic-domain-v1.json',
        tablebaseFile: 'tablebases/endgames-compact/tablebases.json', searchOptions: profiles.timed });
    e.setPosition(item.fen);
    const m = moves(e.position).find(m => m.text === move);
    e.position.doMove64(m.lo, m.hi);
    const trace = [];
    e.searcher.search(e.position, { depth, onInfo(r) { trace.push(-r.score); } });
    return trace;
}

const results = cases.map(item => {
    const d = Math.max(3, Math.min(17, item.slowDepth - 1));
    const fast = scores(item, item.fast, d), slow = scores(item, item.slow, d);
    if (fast.length !== d || slow.length !== d) throw Error('Incomplete depth ' + item.gameId);
    const timed = [d - 3, d - 1].map(i => slow[i] - fast[i]);
    console.log(item.gameId, item.deltas, timed);
    return { ...item, timed, fastScores: fast, slowScores: slow };
});
fs.mkdirSync('reports', { recursive: true });
fs.writeFileSync('reports/quiet-recheck.json', JSON.stringify(results, null, 2) + '\n');
