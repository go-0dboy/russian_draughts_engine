'use strict';
const { Engine } = require('../engine');
const { search } = require('./search-state-audit');
const { formatPosition } = require('../notation');
const assert = require('node:assert/strict');
const dir = '../reports/selective-server-20261226/reports/selective-v1/';
for (const item of require('../test/selective-review.json')) {
    const game = require(dir + 'pair-' + String(item.pair).padStart(6,'0') + '.json').pair.games[1];
    for (const freshBounds of [false,true]) {
        const e = new Engine({ book: false, hashMb: 32, searchOptions: { freshBounds },
            evalFile: 'models/eval-strategic-domain-v1.json', tablebaseFile: 'tablebases/endgames-compact/tablebases.json' });
        e.setPosition(game.opening);
        let nodes = 0;
        for (const [i,m] of game.moves.slice(0,item.ply).entries()) {
            if (m.player === 'candidate' && !m.forced) {
                const r = search(e,m.depth);
                nodes += r.nodes;
                if (i === item.ply - 1) {
                    assert.equal(formatPosition(e.position), item.fen);
                    console.log({ pair: item.pair, freshBounds, depth: r.depth, move: r.move, score: r.score, nodes });
                }
            }
            e.position.doMove64(m.lo,m.hi);
        }
    }
}
