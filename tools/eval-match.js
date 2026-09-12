'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Searcher } = require('../search.js');
const { evaluate } = require('../evaluate.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { collectOpenings, playGame, interval } = require('./depth-match.js');

async function main() {
    const candidateFile = path.resolve(process.argv[2] || 'models/eval-params.tuned.json');
    const depth = Number(process.argv[3]) || 8, openingCount = Number(process.argv[4]) || 20;
    const pdn = path.resolve(process.argv[5] || 'data/pdn/russian2012.pdn');
    const output = path.resolve(process.argv[6] || 'reports/eval-match.json');
    const candidateParams = JSON.parse(fs.readFileSync(candidateFile, 'utf8'));
    const candidateEval = createClassicalEvaluator(candidateParams);
    const openings = await collectOpenings(pdn, openingCount, 8, 20260903);
    const totals = new Map([
        ['baseline', { searches: 0, nodes: 0, ms: 0 }],
        ['candidate', { searches: 0, nodes: 0, ms: 0 }],
    ]);
    const baseline = { depth, statKey: 'baseline', searcher: new Searcher(32, evaluate) };
    const candidate = { depth, statKey: 'candidate', searcher: new Searcher(32, candidateEval) };
    let points = 0, squares = 0, wins = 0, draws = 0, losses = 0;
    const games = [];
    for (let i = 0; i < openings.length; i++) for (let reverse = 0; reverse < 2; reverse++) {
        const white = reverse ? baseline : candidate, black = reverse ? candidate : baseline;
        const game = playGame(openings[i], white, black, { maxPly: 160 }, totals);
        const candidatePoints = reverse ? 1 - game.result : game.result;
        points += candidatePoints; squares += candidatePoints * candidatePoints;
        if (candidatePoints === 1) wins++; else if (candidatePoints === 0) losses++; else draws++;
        games.push({ opening: i + 1, candidateColor: reverse ? 'black' : 'white',
            result: game.result === 1 ? '1-0' : game.result === 0 ? '0-1' : '1/2-1/2',
            candidatePoints, reason: game.reason, plies: game.plies });
        process.stderr.write(`eval match ${games.length}/${openings.length * 2}\r`);
    }
    process.stderr.write('\n');
    const score = points / games.length, elo = Math.round(400 * Math.log10(Math.max(0.001, score) / Math.max(0.001, 1 - score)));
    const speed = Object.fromEntries([...totals].map(([name, stat]) => [name, { ...stat,
        nps: Math.round(stat.nodes * 1000 / stat.ms) }]));
    const report = { format: 'js-russian-draughts-eval-match-v1', candidate: path.basename(candidateFile),
        depth, openings: openingCount, games: games.length, wins, draws, losses, points, score, elo,
        confidence95: interval(points, squares, games.length), speed, gameResults: games };
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, output);
    console.log(JSON.stringify({ ...report, gameResults: undefined, output }, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
