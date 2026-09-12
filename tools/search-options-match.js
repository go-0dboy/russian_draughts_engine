'use strict';

const path = require('node:path');
const { Searcher } = require('../search.js');
const { collectOpenings, playGame, interval } = require('./depth-match.js');

async function main() {
    const depth = Number(process.argv[2]) || 6, openingCount = Number(process.argv[3]) || 50;
    const pdn = path.resolve(process.argv[4] || 'data/pdn/russian2012.pdn');
    const openings = await collectOpenings(pdn, openingCount, 8, 20260903);
    const totals = new Map([['baseline', { searches: 0, nodes: 0, ms: 0 }], ['rootTt', { searches: 0, nodes: 0, ms: 0 }]]);
    const baseline = { depth, statKey: 'baseline', searcher: new Searcher(32, undefined, { rootTtMove: false }) };
    const candidate = { depth, statKey: 'rootTt', searcher: new Searcher(32, undefined, { rootTtMove: true }) };
    let points = 0, squares = 0, wins = 0, draws = 0, losses = 0;
    for (let i = 0; i < openings.length; i++) for (let reverse = 0; reverse < 2; reverse++) {
        const game = playGame(openings[i], reverse ? baseline : candidate, reverse ? candidate : baseline,
            { maxPly: 160 }, totals);
        const score = reverse ? 1 - game.result : game.result;
        points += score; squares += score * score;
        if (score === 1) wins++; else if (score === 0) losses++; else draws++;
        process.stderr.write(`root TT match ${i * 2 + reverse + 1}/${openings.length * 2}\r`);
    }
    process.stderr.write('\n');
    const score = points / (openings.length * 2);
    console.log(JSON.stringify({ depth, games: openings.length * 2, wins, draws, losses, score,
        elo: Math.round(400 * Math.log10(Math.max(0.001, score) / Math.max(0.001, 1 - score))),
        confidence95: interval(points, squares, openings.length * 2),
        speed: Object.fromEntries([...totals].map(([key, value]) => [key, { ...value,
            nps: Math.round(value.nodes * 1000 / value.ms) }])) }, null, 2));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
