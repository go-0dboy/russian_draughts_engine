'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { EVAL_PARAMS, PIECE_SQUARE } = require('../evaluate.js');
const { FORMAT, BUCKETS, SQUARE_BUCKET, extractPsqtFeatures } = require('../evaluate-psqt.js');
const { RULES_REVISION } = require('../tablebase.js');

function priorWeights() {
    const sums = new Float64Array(BUCKETS * 2 + 1), counts = new Uint8Array(BUCKETS);
    for (let square = 0; square < 32; square++) {
        const bucket = SQUARE_BUCKET[square];
        sums[bucket] += PIECE_SQUARE[32 + square];
        sums[BUCKETS + bucket] += PIECE_SQUARE[64 + square];
        counts[bucket]++;
    }
    for (let bucket = 0; bucket < BUCKETS; bucket++) {
        sums[bucket] /= counts[bucket]; sums[BUCKETS + bucket] /= counts[bucket];
    }
    sums[BUCKETS * 2] = EVAL_PARAMS.tempo;
    return sums;
}

function solve(matrix, vector) {
    const n = vector.length, a = matrix.map((row, i) => Float64Array.from([...row, vector[i]]));
    for (let col = 0; col < n; col++) {
        let pivot = col;
        for (let row = col + 1; row < n; row++) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
        if (Math.abs(a[pivot][col]) < 1e-9) throw new Error(`Singular normal matrix at ${col}`);
        [a[col], a[pivot]] = [a[pivot], a[col]];
        const scale = a[col][col];
        for (let j = col; j <= n; j++) a[col][j] /= scale;
        for (let row = 0; row < n; row++) {
            if (row === col) continue;
            const factor = a[row][col];
            if (!factor) continue;
            for (let j = col; j <= n; j++) a[row][j] -= factor * a[col][j];
        }
    }
    return Float64Array.from(a, row => row[n]);
}

async function train(input, output, options = {}) {
    const dimensions = BUCKETS * 2 + 1, normal = Array.from({ length: dimensions }, () => new Float64Array(dimensions));
    const rhs = new Float64Array(dimensions), features = new Float64Array(dimensions), prior = priorWeights();
    let lines = 0, samples = 0, skipped = 0;
    const reader = readline.createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
    for await (const line of reader) {
        lines++; if (!line.trim()) continue;
        const sample = JSON.parse(line);
        if (sample.rulesRevision !== RULES_REVISION || !Number.isFinite(sample.score)
            || Math.abs(sample.score) >= (options.maxScore || 3000)) { skipped++; continue; }
        extractPsqtFeatures(parsePosition(sample.fen), features);
        const weight = sample.source === 'selfplay' ? (options.selfPlayWeight ?? 0.5) : 1;
        for (let i = 0; i < dimensions; i++) {
            rhs[i] += weight * features[i] * sample.score;
            for (let j = 0; j <= i; j++) normal[i][j] += weight * features[i] * features[j];
        }
        samples++;
    }
    for (let i = 0; i < dimensions; i++) for (let j = 0; j < i; j++) normal[j][i] = normal[i][j];
    const ridge = options.ridge ?? 100;
    for (let i = 0; i < dimensions; i++) { normal[i][i] += ridge; rhs[i] += ridge * prior[i]; }
    const weights = solve(normal, rhs), rounded = Array.from(weights, value => Math.round(value));
    const model = { format: FORMAT, version: 1, rulesRevision: RULES_REVISION,
        man: rounded.slice(0, BUCKETS), king: rounded.slice(BUCKETS, BUCKETS * 2),
        tempo: rounded[BUCKETS * 2], equalKingsScale: 0.1,
        training: { source: path.basename(input), lines, samples, skipped,
            ridge, selfPlayWeight: options.selfPlayWeight ?? 0.5, target: 'deep-search-score-white-pov' } };
    const temporary = output + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(model, null, 2) + '\n'); fs.renameSync(temporary, output);
    return model;
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/nnue/dataset-v2.train.jsonl');
    const output = path.resolve(process.argv[3] || 'models/eval-psqt-v1.json');
    const ridge = Number(process.argv[4] || 100), selfPlayWeight = Number(process.argv[5] || 0.5);
    console.log(JSON.stringify(await train(input, output, { ridge, selfPlayWeight }), null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { priorWeights, solve, train };
