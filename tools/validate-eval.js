'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { whiteResult } = require('../book.js');
const { EVAL_PARAMS, evaluateWithParams } = require('../evaluate.js');

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const candidate = JSON.parse(fs.readFileSync(path.resolve(process.argv[3] || 'models/eval-params.tuned.json'), 'utf8'));
    const maxGames = Number(process.argv[4]) || Infinity;
    let seen = 0, games = 0, samples = 0, baseLoss = 0, candidateLoss = 0;
    for await (const game of readGames(input)) {
        const index = seen++;
        if (seen > maxGames) break;
        if (index % 10 !== 0) continue;
        const target = whiteResult(game.result); if (target == null) continue;
        games++;
        replayGame(game, (pos, move, ply) => {
            if (ply < 8 || ply % 4) return;
            const base = Math.tanh((pos.sideToMove === 0 ? evaluateWithParams(pos, EVAL_PARAMS) : -evaluateWithParams(pos, EVAL_PARAMS)) / EVAL_PARAMS.logisticScale);
            const next = Math.tanh((pos.sideToMove === 0 ? evaluateWithParams(pos, candidate) : -evaluateWithParams(pos, candidate)) / candidate.logisticScale);
            baseLoss += (base - target) ** 2; candidateLoss += (next - target) ** 2; samples++;
        });
    }
    console.log(JSON.stringify({ games, samples, baselineMse: baseLoss / samples,
        candidateMse: candidateLoss / samples, improvement: (baseLoss - candidateLoss) / baseLoss }, null, 2));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
