'use strict';
const fs = require('node:fs');
const { Engine } = require('../engine');
const { moves } = require('./promotion-suite');
const { sha256 } = require('./sprt-match');
const report = JSON.parse(fs.readFileSync('reports/quiet-bench.json', 'utf8'));
const evalFile = 'models/eval-strategic-domain-v1.json';
const tablebaseFile = 'tablebases/endgames-compact/tablebases.json';
if (report.suite !== sha256('test/quiet-combinations.json') || report.eval !== sha256(evalFile)
    || report.bases !== sha256(tablebaseFile) || report.search !== sha256('config/search-config.json'))
    throw Error('Run quiet:bench with the current files first');
for (const { gameId, fen, fast, slow } of report.results) {
    if (fast.move === slow.move) continue;
    const depth = Math.min(17, slow.depth - 1);
    for (const move of [fast.move, slow.move]) {
        const engine = new Engine({ book: false, hashMb: 16, evalFile, tablebaseFile });
        engine.setPosition(fen);
        const m = moves(engine.position).find(m => m.text === move);
        engine.position.doMove64(m.lo, m.hi);
        const r = engine.searcher.search(engine.position, { depth });
        console.log(gameId, move, r.depth, -r.score, r.nodes);
    }
}
