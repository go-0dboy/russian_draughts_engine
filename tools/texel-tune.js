'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { whiteResult } = require('../book.js');
const { EVAL_PARAMS, FEATURE_NAMES, extractEvalFeatures } = require('../evaluate.js');

function prediction(features, weights, scale) {
    let score = 0;
    for (let i = 0; i < weights.length; i++) score += features[i] * weights[i];
    return Math.tanh(score / scale);
}

async function tune(input, output, options) {
    const weights = Float64Array.from(FEATURE_NAMES.map(name => EVAL_PARAMS[name]));
    const gradient = new Float64Array(weights.length), features = new Float64Array(weights.length);
    let games = 0, samples = 0, loss = 0;
    for await (const game of readGames(input)) {
        const index = games++;
        if (games > options.maxGames) break;
        if (index % options.modulo === options.fold) continue;
        const target = whiteResult(game.result);
        if (target == null) continue;
        replayGame(game, (pos, move, ply) => {
            if (ply < options.minPly || ply % options.stride) return;
            extractEvalFeatures(pos, features);
            const value = prediction(features, weights, EVAL_PARAMS.logisticScale);
            const error = value - target, sampleWeight = target === 0 ? options.drawWeight : 1;
            const common = sampleWeight * error * (1 - value * value) / EVAL_PARAMS.logisticScale;
            for (let i = 0; i < gradient.length; i++) gradient[i] += common * features[i];
            loss += sampleWeight * error * error; samples++;
            if (samples % options.batch === 0) {
                for (let i = 0; i < weights.length; i++) { weights[i] -= options.rate * gradient[i] / options.batch; gradient[i] = 0; }
            }
        });
    }
    const tuned = { ...EVAL_PARAMS, version: EVAL_PARAMS.version + 1 };
    for (let i = 0; i < FEATURE_NAMES.length; i++) tuned[FEATURE_NAMES[i]] = Number(weights[i].toFixed(6));
    tuned.training = { source: path.basename(input), games: Math.min(games, options.maxGames), samples,
        weightedMse: loss / samples, validationModulo: options.modulo, validationFold: options.fold };
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(tuned, null, 2) + '\n'); fs.renameSync(temp, output);
    return tuned;
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const output = path.resolve(process.argv[3] || 'models/eval-params.tuned.json');
    const maxGames = Number(process.argv[4]) || 50000;
    console.log(JSON.stringify(await tune(input, output, { maxGames, modulo: 10, fold: 0,
        minPly: 8, stride: 4, drawWeight: 0.35, batch: 1024, rate: 25 }), null, 2));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
