'use strict';
const fs = require('node:fs');
const { Engine } = require('../engine');
const { sha256 } = require('./sprt-match');
const suite = require('../test/quiet-combinations.json');
const evalFile = 'models/eval-strategic-domain-v1.json';
const tablebaseFile = 'tablebases/endgames-compact/tablebases.json';

function search(fen, timeMs) {
    const engine = new Engine({ hashMb: 16, book: false, evalFile, tablebaseFile });
    engine.setPosition(fen);
    const r = engine.search({ timeMs });
    return { move: r.bestMove, depth: r.depth, score: r.score, pv: r.pvText,
        nodes: r.nodes, ms: r.timeMs, tbHits: r.tbHits };
}

const results = [];
for (const item of suite.cases.filter(x => x.split === 'dev')) {
    const fast = search(item.fen, 250);
    const slow = search(item.fen, 1000);
    results.push({ ...item, fast, slow });
    console.log(item.gameId, fast.move, slow.move, fast.depth, slow.depth, fast.score, slow.score);
}
fs.mkdirSync('reports', { recursive: true });
fs.writeFileSync('reports/quiet-bench.json', JSON.stringify({ suite: sha256('test/quiet-combinations.json'),
    eval: sha256(evalFile), bases: sha256(tablebaseFile), search: sha256('config/search-config.json'),
    results }, null, 2) + '\n');
