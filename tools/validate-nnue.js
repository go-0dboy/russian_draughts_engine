'use strict';

const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { whiteResult } = require('../book.js');
const { evaluate } = require('../evaluate.js');
const { NnueEvaluator } = require('../nnue.js');

async function validate(input, modelFile, options = {}) {
    const nnue = NnueEvaluator.load(modelFile);
    const modulo = nnue.data.training?.validationModulo || 10;
    const fold = nnue.data.training?.validationFold || 0;
    let seen = 0, games = 0, samples = 0, nnueSquared = 0, classicalSquared = 0;
    let nnueCorrect = 0, classicalCorrect = 0, decisive = 0;
    for await (const game of readGames(input)) {
        const index = seen++;
        if (seen > (options.maxGames || Infinity)) break;
        if (index % modulo !== fold) continue;
        const target = whiteResult(game.result);
        if (target == null) continue;
        games++;
        replayGame(game, (pos, move, ply) => {
            if (ply < (options.minPly || 8) || ply % (options.stride || 4)) return;
            const prediction = nnue.predictWhite(pos);
            const stmCp = evaluate(pos);
            const whiteCp = pos.sideToMove === 0 ? stmCp : -stmCp;
            const classical = Math.tanh(whiteCp / 400);
            nnueSquared += (prediction - target) ** 2;
            classicalSquared += (classical - target) ** 2;
            if (target !== 0) {
                decisive++;
                if (Math.sign(prediction) === target) nnueCorrect++;
                if (Math.sign(classical) === target) classicalCorrect++;
            }
            samples++;
        });
    }
    return { games, samples, validationFold: `${fold}/${modulo}`,
        nnue: { mse: nnueSquared / samples, decisiveAccuracy: nnueCorrect / decisive },
        classical: { mse: classicalSquared / samples, decisiveAccuracy: classicalCorrect / decisive } };
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const model = path.resolve(process.argv[3] || 'models/nnue/nnue-wdl.json');
    const maxGames = Number(process.argv[4]) || Infinity;
    console.log(JSON.stringify(await validate(input, model, { maxGames }), null, 2));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
