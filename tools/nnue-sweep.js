'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { train } = require('./train-nnue-targets.js');
const { validate } = require('./validate-nnue-targets.js');
const { FEATURE_ABSOLUTE, FEATURE_SIDE_RELATIVE } = require('../nnue.js');

async function main() {
    const trainFile = path.resolve(process.argv[2] || 'data/nnue/dataset-v2.train.jsonl');
    const validation = path.resolve(process.argv[3] || 'data/nnue/dataset-v2.validation.jsonl');
    const outputDir = path.resolve(process.argv[4] || 'models/nnue');
    fs.mkdirSync(outputDir, { recursive: true });
    const configs = [
        { hidden: 32, rate: 0.0010, epochs: 8, batchSize: 64, featureSet: FEATURE_ABSOLUTE, seed: 20260904 },
        { hidden: 32, rate: 0.0010, epochs: 8, batchSize: 64, featureSet: FEATURE_SIDE_RELATIVE, seed: 20260905 },
        { hidden: 64, rate: 0.0007, epochs: 10, batchSize: 96, featureSet: FEATURE_SIDE_RELATIVE, seed: 20260906 },
        { hidden: 96, rate: 0.0005, epochs: 10, batchSize: 128, featureSet: FEATURE_SIDE_RELATIVE, seed: 20260907 },
    ];
    const candidates = [];
    for (let i = 0; i < configs.length; i++) {
        const config = configs[i], model = path.join(outputDir, `nnue-candidate-v2-${i + 1}.json`);
        const training = await train(trainFile, model, config), metrics = await validate(model, validation);
        candidates.push({ model: path.basename(model), config, training, validation: metrics });
        console.error(`candidate ${i + 1}/${configs.length}: mse=${metrics.mse.toFixed(6)}`);
    }
    candidates.sort((a, b) => a.validation.mse - b.validation.mse);
    const eligible = candidates.filter(candidate => candidate.validation.improvementVsZero > 0
        && candidate.validation.improvementVsClassical > 0);
    const report = { format: 'js-russian-draughts-nnue-sweep-v2', train: path.basename(trainFile),
        validation: path.basename(validation), winner: eligible[0]?.model || null,
        rejectedByValidation: eligible.length === 0, candidates };
    fs.writeFileSync(path.join(outputDir, 'nnue-sweep-v2.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    if (!report.winner) process.exitCode = 1;
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
