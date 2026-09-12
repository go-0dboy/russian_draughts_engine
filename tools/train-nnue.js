'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { whiteResult } = require('../book.js');
const { activeFeatures, INPUTS } = require('../nnue.js');
const { RULES_REVISION } = require('../tablebase.js');

function rng(seed = 0x9e3779b9) {
    let state = seed | 0;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
}

async function train(input, output, options) {
    const hidden = options.hidden, random = rng(options.seed);
    const iw = new Float32Array(INPUTS * hidden), hb = new Float32Array(hidden);
    const ow = new Float32Array(hidden);
    for (let i = 0; i < iw.length; i++) iw[i] = (random() - 0.5) * 0.02;
    for (let i = 0; i < ow.length; i++) ow[i] = (random() - 0.5) * 0.02;
    let ob = 0, seen = 0, games = 0, samples = 0, loss = 0;
    const features = [], activation = new Float32Array(hidden), pre = new Float32Array(hidden);

    for await (const game of readGames(input)) {
        const gameIndex = seen++;
        if (seen > options.maxGames) break;
        if (gameIndex % options.validationModulo === options.validationFold) continue;
        const target = whiteResult(game.result);
        if (target == null) continue;
        games++;
        replayGame(game, (pos, move, ply) => {
            if (ply < options.minPly || ply % options.stride) return;
            activeFeatures(pos, features);
            for (let j = 0; j < hidden; j++) pre[j] = hb[j];
            for (const f of features) {
                const base = f * hidden;
                for (let j = 0; j < hidden; j++) pre[j] += iw[base + j];
            }
            let raw = ob;
            for (let j = 0; j < hidden; j++) {
                activation[j] = Math.max(0, Math.min(1, pre[j]));
                raw += activation[j] * ow[j];
            }
            const prediction = Math.tanh(raw), error = prediction - target;
            const sampleWeight = target === 0 ? options.drawWeight : 1;
            loss += sampleWeight * error * error; samples++;
            const gradient = Math.max(-1, Math.min(1, sampleWeight * error * (1 - prediction * prediction)));
            for (let j = 0; j < hidden; j++) {
                const old = ow[j];
                ow[j] -= options.rate * gradient * activation[j];
                if (pre[j] > 0 && pre[j] < 1) {
                    const g = options.rate * gradient * old;
                    hb[j] -= g;
                    for (const f of features) iw[f * hidden + j] -= g;
                }
            }
            ob -= options.rate * gradient;
        });
    }
    const model = { format: 'js-russian-draughts-nnue-v1', rulesRevision: RULES_REVISION,
        inputs: INPUTS, hidden,
        inputWeights: Array.from(iw), hiddenBias: Array.from(hb), outputWeights: Array.from(ow), outputBias: ob,
        training: { games, seen: Math.min(seen, options.maxGames), samples, mse: samples ? loss / samples : null,
            seed: options.seed, validationModulo: options.validationModulo,
            validationFold: options.validationFold, source: path.basename(input) } };
    const temp = output + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(model)); fs.renameSync(temp, output);
    return model.training;
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const output = path.resolve(process.argv[3] || 'models/nnue/nnue-wdl.json');
    const maxGames = Number(process.argv[4]) || 10000;
    const stats = await train(input, output, { hidden: 32, maxGames, minPly: 8, stride: 4,
        rate: 0.0005, drawWeight: 0.35, seed: 20260903, validationModulo: 10, validationFold: 0 });
    console.log(JSON.stringify({ output, ...stats }, null, 2));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
