'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { NnueEvaluator } = require('../nnue.js');
const { evaluate } = require('../evaluate.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { RULES_REVISION } = require('../tablebase.js');
const { sha256 } = require('./sprt-match.js');

async function validate(modelFile, dataset, baselineFile = null) {
    const modelSha256 = sha256(modelFile);
    const nnue = NnueEvaluator.load(modelFile);
    const classicalEvaluator = baselineFile
        ? createClassicalEvaluator(JSON.parse(fs.readFileSync(baselineFile, 'utf8'))) : evaluate;
    if (nnue.data.rulesRevision !== RULES_REVISION)
        throw new Error(`NNUE model rules revision ${nnue.data.rulesRevision ?? 'missing'}; expected ${RULES_REVISION}`);
    const lines = readline.createInterface({ input: fs.createReadStream(dataset, 'utf8'), crlfDelay: Infinity });
    let count = 0, squared = 0, absolute = 0, zeroSquared = 0, classicalSquared = 0;
    let sumX = 0, sumY = 0, sumXX = 0, sumYY = 0, sumXY = 0;
    for await (const line of lines) {
        if (!line.trim()) continue;
        const sample = JSON.parse(line), pos = parsePosition(sample.fen);
        if (typeof sample.target !== 'number' || !Number.isFinite(sample.target))
            throw new Error(`NNUE target is missing or non-finite for ${sample.fen || 'unknown position'}`);
        const target = sample.target;
        if (sample.rulesRevision !== RULES_REVISION)
            throw new Error(`NNUE target rules revision ${sample.rulesRevision ?? 'missing'}; expected ${RULES_REVISION}`);
        const prediction = nnue.predictWhite(pos);
        const error = prediction - target; count++; squared += error * error; absolute += Math.abs(error);
        zeroSquared += target * target;
        const classical = Math.tanh((pos.sideToMove === 0 ? classicalEvaluator(pos) : -classicalEvaluator(pos)) / 400);
        classicalSquared += (classical - target) ** 2;
        sumX += prediction; sumY += target; sumXX += prediction * prediction; sumYY += target * target; sumXY += prediction * target;
    }
    if (!count) throw new Error(`NNUE validation dataset is empty: ${dataset}`);
    const covariance = sumXY - sumX * sumY / count;
    const correlation = covariance / Math.sqrt((sumXX - sumX * sumX / count) * (sumYY - sumY * sumY / count));
    return { format: 'js-russian-draughts-nnue-validation-v1', rulesRevision: RULES_REVISION,
        model: modelFile, modelSha256, dataset,
        baseline: baselineFile ? path.basename(baselineFile) : 'evaluate.js', positions: count,
        mse: squared / count, mae: absolute / count, correlation,
        baselines: { zeroMse: zeroSquared / count, classicalMse: classicalSquared / count },
        improvementVsZero: 1 - squared / zeroSquared,
        improvementVsClassical: 1 - squared / classicalSquared };
}

if (require.main === module) validate(process.argv[2] || 'models/nnue/candidate-v2.q.json',
    process.argv[3] || 'data/nnue/dataset-v2.validation.jsonl', process.argv[5] || null)
    .then(result => {
        const output = process.argv[4];
        if (output) { const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(result, null, 2) + '\n'); fs.renameSync(temp, output); }
        console.log(JSON.stringify(result, null, 2));
    })
    .catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { validate };
