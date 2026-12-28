'use strict';
const fs = require('node:fs');
const { readGames, replayGame } = require('../pdn');
const { formatPosition } = require('../notation');

async function main() {
    const reserved = new Set([...JSON.parse(fs.readFileSync('reports/quiet-pool.json', 'utf8')),
        ...require('../test/promotions.json').cases, ...require('../test/promotion-captures.json').cases]
        .map(x => x.gameId));
    const exclude = new Set();
    let id = 0;
    for await (const game of readGames('data/pdn/russian2012.pdn')) {
        if (!reserved.has(++id)) continue;
        replayGame(game, (p, m, ply) => { if (ply === 8) exclude.add(formatPosition(p)); });
    }
    if (reserved.size !== 2622 || id !== 109617) throw Error('Unexpected corpus or pool');
    fs.writeFileSync('reports/selective-exclude.json', JSON.stringify([...exclude]));
    console.log('Excluded opening positions:', exclude.size);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
