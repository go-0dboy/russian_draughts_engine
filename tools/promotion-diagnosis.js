'use strict';
const { Engine } = require('../engine');
const { cases } = require('../test/promotions.json');
for (const item of cases.filter(x => x.split === 'dev' && [55995, 40068, 67699].includes(x.gameId))) {
    console.log(item.gameId, item.fen, item.line);
    for (const depth of [4, 5, 6, 7, 8, 9, 10, 12]) {
        for (const lmr of [true, false]) {
            const engine = new Engine({ hashMb: 16, book: false, tablebase: false,
                evalFile: 'models/eval-strategic-domain-v1.json', searchOptions: { lmr } });
            engine.setPosition(item.fen);
            const r = engine.search({ depth });
            console.log(depth, lmr ? 'LMR' : 'off', item.best.includes(r.bestMove) ? '+' : '-',
                r.score, r.nodes, r.pvText.slice(0, 5).join(' '));
        }
    }
}
