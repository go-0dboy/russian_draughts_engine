'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { evaluate } = require('../evaluate.js');
const { formatPosition, parsePosition } = require('../notation.js');
const { NnueEvaluator, NnuePosition } = require('../nnue.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const modelFile = path.resolve(process.argv[3] || 'models/nnue/candidate-v2.q.json');
    const count = Number(process.argv[4]) || 10000;
    const fens = [];
    for await (const game of readGames(input)) {
        replayGame(game, (pos, move, ply) => { if (fens.length < count && ply >= 8 && !(ply & 3)) fens.push(formatPosition(pos)); });
        if (fens.length >= count) break;
    }
    const positions = fens.map(parsePosition), model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
    const isNnue = String(model.format).startsWith('js-russian-draughts-nnue-');
    const nnue = isNnue ? new NnueEvaluator(model) : null;
    const candidate = nnue ? position => nnue.evaluate(position) : createClassicalEvaluator(model);
    const measure = fn => {
        let checksum = 0;
        for (let warm = 0; warm < 2; warm++) for (const pos of positions) checksum += fn(pos);
        const start = performance.now();
        for (const pos of positions) checksum += fn(pos);
        const ms = performance.now() - start;
        return { positions: positions.length, ms, evaluationsPerSecond: Math.round(positions.length * 1000 / ms), checksum };
    };
    const report = { model: path.basename(modelFile), format: model.format,
        classical: measure(evaluate), candidate: measure(candidate) };
    if (nnue) {
        const incremental = positions.map(pos => NnuePosition.from(pos, nnue));
        const saved = positions.splice(0, positions.length, ...incremental);
        report.incrementalNnue = measure(candidate);
        positions.splice(0, positions.length, ...saved);
    }
    console.log(JSON.stringify(report, null, 2));
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
