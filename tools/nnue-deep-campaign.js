'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { train } = require('./train-nnue-targets.js');
const { validate } = require('./validate-nnue-targets.js');
const { quantize } = require('./quantize-nnue.js');
const { run: tactical } = require('./tactical.js');
const { FEATURE_SIDE_RELATIVE } = require('../nnue.js');
const { RULES_REVISION } = require('../tablebase.js');

function parseArgs(argv) {
    const options = { train: 'data/training/deep-corpus-v1/dataset.train.augmented.jsonl',
        validation: 'data/training/deep-corpus-v1/dataset.validation.jsonl',
        outputDir: 'models/nnue/deep-corpus-v1', tactical: 'test/tactical.json',
        baseline: 'models/eval-strategic-domain-v1.json',
        shuffleBuffer: 65536, only: null };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === '--train') options.train = argv[++i];
        else if (key === '--validation') options.validation = argv[++i];
        else if (key === '--output-dir') options.outputDir = argv[++i];
        else if (key === '--tactical') options.tactical = argv[++i];
        else if (key === '--baseline') options.baseline = argv[++i];
        else if (key === '--shuffle-buffer') options.shuffleBuffer = Number(argv[++i]);
        else if (key === '--only') options.only = argv[++i];
        else throw new Error(`Unknown argument: ${key}`);
    }
    return options;
}
function atomicJson(filename, value) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(temporary, filename);
}
function sha256(filename) {
    const hash = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
    try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0)
        hash.update(buffer.subarray(0, count)); }
    finally { fs.closeSync(fd); }
    return hash.digest('hex');
}
function campaignConfigs() {
    return [
        { name: 'sr64', hidden: 64, epochs: 16, rate: 0.0005, batchSize: 256, seed: 20260910 },
        { name: 'sr96', hidden: 96, epochs: 20, rate: 0.00035, batchSize: 384, seed: 20260911 },
        { name: 'sr128', hidden: 128, epochs: 24, rate: 0.00025, batchSize: 512, seed: 20260912 },
    ].map(value => ({ ...value, featureSet: FEATURE_SIDE_RELATIVE }));
}

async function runCandidate(options, config, provenance) {
    const model = path.join(options.outputDir, `${config.name}.json`);
    const quantizedFile = path.join(options.outputDir, `${config.name}.q.json`);
    const progressFile = path.join(options.outputDir, `${config.name}.progress.json`);
    let progress = fs.existsSync(progressFile) ? JSON.parse(fs.readFileSync(progressFile, 'utf8'))
        : { format: 'js-russian-draughts-nnue-deep-progress-v1', rulesRevision: RULES_REVISION,
            provenance, config, completedEpochs: 0, epochs: [] };
    if (JSON.stringify(progress.provenance) !== JSON.stringify(provenance)
        || JSON.stringify(progress.config) !== JSON.stringify(config))
        throw new Error(`Campaign changed for ${config.name}; use another --output-dir`);
    while (progress.completedEpochs < config.epochs) {
        const epoch = progress.completedEpochs + 1;
        const epochModel = path.join(options.outputDir, `${config.name}.epoch-${String(epoch).padStart(3, '0')}.json`);
        const previousModel = epoch > 1
            ? path.join(options.outputDir, `${config.name}.epoch-${String(epoch - 1).padStart(3, '0')}.json`) : null;
        let training;
        if (fs.existsSync(epochModel)) training = JSON.parse(fs.readFileSync(epochModel, 'utf8')).training;
        else training = await train(options.train, epochModel, { hidden: config.hidden, epochs: 1,
            rate: config.rate, seed: config.seed + epoch, featureSet: config.featureSet,
            batchSize: config.batchSize, shuffleBuffer: options.shuffleBuffer,
            initialModel: previousModel,
            targetType: 'exhaustive-pdn-deep-search-wdl' });
        const metrics = await validate(epochModel, options.validation, options.baseline);
        progress.completedEpochs = epoch;
        progress.epochs.push({ epoch, trainingMse: training.finalTrainingMse,
            validation: { positions: metrics.positions, mse: metrics.mse, mae: metrics.mae,
                correlation: metrics.correlation, improvementVsZero: metrics.improvementVsZero,
                improvementVsClassical: metrics.improvementVsClassical } });
        atomicJson(progressFile, progress);
        console.error(`${config.name}: epoch ${epoch}/${config.epochs}, validation mse=${metrics.mse.toFixed(6)}`);
    }
    const lastModel = path.join(options.outputDir,
        `${config.name}.epoch-${String(config.epochs).padStart(3, '0')}.json`);
    fs.copyFileSync(lastModel, model);
    const floatModel = JSON.parse(fs.readFileSync(model, 'utf8'));
    const quantized = quantize(floatModel, 4096, 4096, path.basename(model));
    atomicJson(quantizedFile, quantized);
    const validation = await validate(quantizedFile, options.validation, options.baseline);
    const tacticalReport = tactical(options.tactical, quantizedFile);
    atomicJson(path.join(options.outputDir, `${config.name}.validation.json`), validation);
    atomicJson(path.join(options.outputDir, `${config.name}.tactical.json`), tacticalReport);
    return { name: config.name, model: path.basename(model), quantized: path.basename(quantizedFile),
        config, saturation: quantized.quantization.saturation, validation,
        tactical: { passed: tacticalReport.passed, total: tacticalReport.total, ok: tacticalReport.ok } };
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    for (const key of ['train', 'validation', 'outputDir', 'tactical', 'baseline']) options[key] = path.resolve(options[key]);
    if (!fs.existsSync(options.train) || !fs.existsSync(options.validation))
        throw new Error('Merged deep train/validation datasets are missing; run npm run targets:deep:corpus first');
    fs.mkdirSync(options.outputDir, { recursive: true });
    const provenance = { train: path.basename(options.train), trainSha256: sha256(options.train),
        validation: path.basename(options.validation), validationSha256: sha256(options.validation),
        baseline: path.basename(options.baseline), baselineSha256: sha256(options.baseline) };
    let configs = campaignConfigs();
    if (options.only) configs = configs.filter(config => config.name === options.only);
    if (!configs.length) throw new Error(`Unknown candidate: ${options.only}`);
    const candidates = [];
    for (const config of configs) candidates.push(await runCandidate(options, config, provenance));
    candidates.sort((a, b) => a.validation.mse - b.validation.mse);
    const eligible = candidates.filter(candidate => candidate.saturation === 0 && candidate.tactical.ok
        && candidate.validation.improvementVsZero > 0 && candidate.validation.improvementVsClassical > 0);
    const report = { format: 'js-russian-draughts-nnue-deep-campaign-v1', rulesRevision: RULES_REVISION,
        provenance, winner: eligible[0]?.quantized || null, candidates };
    atomicJson(path.join(options.outputDir, 'campaign-report.json'), report);
    console.log(JSON.stringify({ outputDir: options.outputDir, winner: report.winner,
        candidates: candidates.map(candidate => ({ name: candidate.name, quantized: candidate.quantized,
            mse: candidate.validation.mse, improvementVsClassical: candidate.validation.improvementVsClassical,
            tactical: candidate.tactical, saturation: candidate.saturation })) }, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { parseArgs, campaignConfigs, runCandidate };
