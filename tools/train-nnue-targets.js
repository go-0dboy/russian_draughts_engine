'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { activeFeatures, FEATURE_ABSOLUTE, FEATURE_SIDE_RELATIVE,
    inputsForFeatureSet } = require('../nnue.js');
const { RULES_REVISION } = require('../tablebase.js');

function random(seed = 20260903) {
    let s = seed | 0;
    return () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return (s >>> 0) / 4294967296; };
}

async function* shuffledSamples(input, rand, bufferSize = 8192) {
    const lines = readline.createInterface({ input: fs.createReadStream(input, 'utf8'), crlfDelay: Infinity });
    const buffer = [];
    for await (const line of lines) {
        if (!line.trim()) continue;
        if (buffer.length < bufferSize) { buffer.push(line); continue; }
        const index = Math.floor(rand() * buffer.length), selected = buffer[index];
        buffer[index] = line;
        yield JSON.parse(selected);
    }
    for (let i = buffer.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1)), value = buffer[i]; buffer[i] = buffer[j]; buffer[j] = value;
    }
    for (const line of buffer) yield JSON.parse(line);
}

async function train(input, output, options) {
    const hidden = options.hidden, rand = random(options.seed);
    const featureSet = options.featureSet || FEATURE_ABSOLUTE;
    const inputs = inputsForFeatureSet(featureSet), sideRelative = featureSet === FEATURE_SIDE_RELATIVE;
    const iw = new Float32Array(inputs * hidden), hb = new Float32Array(hidden), ow = new Float32Array(hidden);
    let ob = 0, previousEpochs = 0, continuedFrom = null;
    if (options.initialModel) {
        const initial = JSON.parse(fs.readFileSync(options.initialModel, 'utf8'));
        if (!['js-russian-draughts-nnue-v1', 'js-russian-draughts-nnue-v2'].includes(initial.format)
            || initial.rulesRevision !== RULES_REVISION || initial.featureSet !== featureSet
            || initial.inputs !== inputs || initial.hidden !== hidden)
            throw new Error('Initial NNUE model architecture/rules do not match the requested continuation');
        iw.set(initial.inputWeights); hb.set(initial.hiddenBias); ow.set(initial.outputWeights);
        ob = Number(initial.outputBias) || 0;
        previousEpochs = initial.training?.totalEpochs || initial.training?.epochs || 0;
        continuedFrom = path.basename(options.initialModel);
    } else {
        for (let i = 0; i < iw.length; i++) iw[i] = (rand() - 0.5) * 0.02;
        for (let i = 0; i < ow.length; i++) ow[i] = (rand() - 0.5) * 0.02;
    }
    const pre = new Float32Array(hidden), act = new Float32Array(hidden), features = [];
    const giw = new Float32Array(iw.length), ghb = new Float32Array(hidden), gow = new Float32Array(hidden);
    const miw = new Float32Array(iw.length), viw = new Float32Array(iw.length);
    const mhb = new Float32Array(hidden), vhb = new Float32Array(hidden);
    const mow = new Float32Array(hidden), vow = new Float32Array(hidden);
    const batchSize = Math.max(1, options.batchSize || 64), beta1 = options.beta1 ?? 0.9;
    const beta2 = options.beta2 ?? 0.999, epsilon = options.epsilon ?? 1e-8;
    const weightDecay = options.weightDecay ?? 1e-6;
    let samples = 0, positions = 0, finalMse = 0;
    let gob = 0, mob = 0, vob = 0, optimizerSteps = 0, batchCount = 0;
    function updateArray(values, gradients, momentum, variance, count, decay) {
        const scale = 1 / count, b1Correction = 1 - beta1 ** optimizerSteps;
        const b2Correction = 1 - beta2 ** optimizerSteps;
        for (let i = 0; i < values.length; i++) {
            const gradient = gradients[i] * scale;
            momentum[i] = beta1 * momentum[i] + (1 - beta1) * gradient;
            variance[i] = beta2 * variance[i] + (1 - beta2) * gradient * gradient;
            values[i] -= options.rate * (momentum[i] / b1Correction)
                / (Math.sqrt(variance[i] / b2Correction) + epsilon);
            if (decay) values[i] -= options.rate * weightDecay * values[i];
        }
        gradients.fill(0);
    }
    function applyBatch() {
        if (!batchCount) return;
        optimizerSteps++;
        updateArray(iw, giw, miw, viw, batchCount, true);
        updateArray(hb, ghb, mhb, vhb, batchCount, false);
        updateArray(ow, gow, mow, vow, batchCount, true);
        const gradient = gob / batchCount, b1Correction = 1 - beta1 ** optimizerSteps;
        const b2Correction = 1 - beta2 ** optimizerSteps;
        mob = beta1 * mob + (1 - beta1) * gradient;
        vob = beta2 * vob + (1 - beta2) * gradient * gradient;
        ob -= options.rate * (mob / b1Correction) / (Math.sqrt(vob / b2Correction) + epsilon);
        gob = 0; batchCount = 0;
    }
    for (let epoch = 0; epoch < options.epochs; epoch++) {
        let epochLoss = 0, epochSamples = 0;
        for await (const sample of shuffledSamples(input, rand, options.shuffleBuffer || 8192)) {
            if (sample.rulesRevision !== RULES_REVISION)
                throw new Error(`NNUE target rules revision ${sample.rulesRevision ?? 'missing'}; expected ${RULES_REVISION}`);
            const pos = parsePosition(sample.fen);
            if (typeof sample.target !== 'number' || !Number.isFinite(sample.target))
                throw new Error(`NNUE target is missing or non-finite for ${sample.fen || 'unknown position'}`);
            const whiteTarget = sample.target, target = sideRelative && pos.sideToMove === 1 ? -whiteTarget : whiteTarget;
            activeFeatures(pos, features, featureSet, pos.sideToMove); pre.set(hb);
            for (const f of features) for (let j = 0, base = f * hidden; j < hidden; j++) pre[j] += iw[base + j];
            let raw = ob;
            for (let j = 0; j < hidden; j++) { act[j] = Math.max(0, Math.min(1, pre[j])); raw += act[j] * ow[j]; }
            const prediction = Math.tanh(raw), error = prediction - target;
            epochLoss += error * error; epochSamples++; samples++;
            const gradient = Math.max(-1, Math.min(1, error * (1 - prediction * prediction)));
            for (let j = 0; j < hidden; j++) {
                gow[j] += gradient * act[j];
                if (pre[j] > 0 && pre[j] < 1) {
                    const g = gradient * ow[j]; ghb[j] += g;
                    for (const f of features) giw[f * hidden + j] += g;
                }
            }
            gob += gradient; batchCount++;
            if (batchCount >= batchSize) applyBatch();
        }
        applyBatch();
        if (!epoch) positions = epochSamples;
        finalMse = epochLoss / epochSamples;
    }
    const targetType = options.targetType || (path.basename(input).includes('pdn-train')
        ? 'pdn-deep-search' : path.basename(input).includes('selfplay')
            ? 'selfplay-search-wdl' : 'mixed-deep-search-selfplay');
    const model = { format: sideRelative ? 'js-russian-draughts-nnue-v2' : 'js-russian-draughts-nnue-v1',
        rulesRevision: RULES_REVISION,
        featureSet, inputs, hidden,
        inputWeights: Array.from(iw), hiddenBias: Array.from(hb), outputWeights: Array.from(ow), outputBias: ob,
        training: { source: path.basename(input), targetType, epochs: options.epochs,
            previousEpochs, totalEpochs: previousEpochs + options.epochs, continuedFrom,
            positions, samples, finalTrainingMse: finalMse, seed: options.seed, featureSet,
            optimizer: { name: 'adamw-mini-batch', batchSize, rate: options.rate, beta1, beta2, weightDecay,
                steps: optimizerSteps },
            shuffle: { method: 'streaming-buffer', size: options.shuffleBuffer || 8192 } } };
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(model)); fs.renameSync(temp, output);
    return model.training;
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/nnue/dataset-v2.train.jsonl');
    const output = path.resolve(process.argv[3] || 'models/nnue/candidate-v2.json');
    const epochs = Number(process.argv[4]) || 3;
    const hidden = Number(process.argv[5]) || 32, rate = Number(process.argv[6]) || 0.001;
    const featureSet = process.argv[7] || FEATURE_SIDE_RELATIVE, batchSize = Number(process.argv[8]) || 64;
    console.log(JSON.stringify(await train(input, output,
        { hidden, epochs, rate, seed: 20260903, featureSet, batchSize }), null, 2));
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { train };
