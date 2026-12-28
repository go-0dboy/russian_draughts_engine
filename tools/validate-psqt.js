'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { evaluate } = require('../evaluate.js');
const { createPsqtEvaluator } = require('../evaluate-psqt.js');
const { RULES_REVISION } = require('../tablebase.js');
const { sha256 } = require('./sprt-match.js');

async function validate(input, modelFile) {
    const modelSha256 = sha256(modelFile);
    const candidate = createPsqtEvaluator(JSON.parse(fs.readFileSync(modelFile, 'utf8')));
    let samples = 0, skipped = 0, baseSquared = 0, nextSquared = 0, baseAbsolute = 0, nextAbsolute = 0;
    const reader = readline.createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
    for await (const line of reader) {
        if (!line.trim()) continue;
        const sample = JSON.parse(line);
        if (sample.rulesRevision !== RULES_REVISION || !Number.isFinite(sample.score) || Math.abs(sample.score) >= 3000) {
            skipped++; continue;
        }
        const position = parsePosition(sample.fen), sign = position.sideToMove === 0 ? 1 : -1;
        const baseError = sign * evaluate(position) - sample.score;
        const nextError = sign * candidate(position) - sample.score;
        baseSquared += baseError * baseError; nextSquared += nextError * nextError;
        baseAbsolute += Math.abs(baseError); nextAbsolute += Math.abs(nextError); samples++;
    }
    return { format: 'js-russian-draughts-psqt-validation-v1', rulesRevision: RULES_REVISION,
        source: path.basename(input), model: path.basename(modelFile), modelSha256, samples, skipped,
        baseline: { mse: baseSquared / samples, mae: baseAbsolute / samples },
        candidate: { mse: nextSquared / samples, mae: nextAbsolute / samples },
        improvement: { mse: (baseSquared - nextSquared) / baseSquared,
            mae: (baseAbsolute - nextAbsolute) / baseAbsolute } };
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/nnue/dataset-v2.validation.jsonl');
    const model = path.resolve(process.argv[3] || 'models/eval-psqt-v1.json');
    const report = await validate(input, model), output = process.argv[4] ? path.resolve(process.argv[4]) : null;
    if (output) fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ ...report, output }, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { validate };
