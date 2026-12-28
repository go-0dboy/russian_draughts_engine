'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { createPsqtEvaluator } = require('../evaluate-psqt.js');
const { createStrategicEvaluator } = require('../evaluate-strategic.js');
const { RULES_REVISION } = require('../tablebase.js');
const { sha256 } = require('./sprt-match.js');

async function targetMetrics(input, baseline, candidate) {
    let samples = 0, baseSquared = 0, nextSquared = 0, baseAbsolute = 0, nextAbsolute = 0;
    const reader = readline.createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
    for await (const line of reader) {
        if (!line.trim()) continue;
        const sample = JSON.parse(line);
        if (sample.rulesRevision !== RULES_REVISION || !Number.isFinite(sample.score) || Math.abs(sample.score) >= 3000) continue;
        const position = parsePosition(sample.fen), sign = position.sideToMove === 0 ? 1 : -1;
        const a = sign * baseline(position) - sample.score, b = sign * candidate(position) - sample.score;
        baseSquared += a * a; nextSquared += b * b; baseAbsolute += Math.abs(a); nextAbsolute += Math.abs(b); samples++;
    }
    return { samples, baseline: { mse: baseSquared / samples, mae: baseAbsolute / samples },
        candidate: { mse: nextSquared / samples, mae: nextAbsolute / samples },
        improvement: { mse: (baseSquared - nextSquared) / baseSquared,
            mae: (baseAbsolute - nextAbsolute) / baseAbsolute } };
}

async function policyMetrics(input, baseline, candidate, exclude = null) {
    const list = new MoveList();
    let positions = 0, visits = 0, baseMatches = 0, nextMatches = 0, forced = 0;
    const reader = readline.createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
    for await (const line of reader) {
        if (!line.trim()) continue;
        const item = JSON.parse(line);
        if (exclude?.has(item.fen)) continue;
        const position = parsePosition(item.fen);
        generateAllMoves(position, position.sideToMove, list);
        if (list.count <= 1) { forced++; continue; }
        let baseIndex = 0, nextIndex = 0, baseScore = -Infinity, nextScore = -Infinity;
        for (let move = 0; move < list.count; move++) {
            position.doMove64(list.lo[move], list.hi[move]);
            const a = -baseline(position), b = -candidate(position);
            position.undoMove();
            if (a > baseScore) { baseScore = a; baseIndex = move; }
            if (b > nextScore) { nextScore = b; nextIndex = move; }
        }
        const baseKey = `${list.lo[baseIndex] >>> 0}:${list.hi[baseIndex] >>> 0}`;
        const nextKey = `${list.lo[nextIndex] >>> 0}:${list.hi[nextIndex] >>> 0}`;
        for (const move of item.moves) {
            visits += move.visits;
            const key = `${move.lo >>> 0}:${move.hi >>> 0}`;
            if (key === baseKey) baseMatches += move.visits;
            if (key === nextKey) nextMatches += move.visits;
        }
        positions++;
    }
    return { positions, forced, visits, baselineAgreement: baseMatches / visits,
        candidateAgreement: nextMatches / visits, relativeImprovement: (nextMatches - baseMatches) / visits };
}

async function main() {
    const targets = path.resolve(process.argv[2] || 'data/nnue/dataset-v2.validation.jsonl');
    const policy = path.resolve(process.argv[3] || 'data/policy/professional-v1.validation.jsonl');
    const modelFile = path.resolve(process.argv[4] || 'models/eval-strategic-v1.json');
    const output = path.resolve(process.argv[5] || 'reports/eval-strategic-v1.validation.json');
    const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
    const baseline = createPsqtEvaluator(model.psqt), candidate = createStrategicEvaluator(model);
    const report = { format: 'js-russian-draughts-strategic-validation-v1', rulesRevision: RULES_REVISION,
        model: path.basename(modelFile), modelSha256: sha256(modelFile),
        targets: await targetMetrics(targets, baseline, candidate),
        policy: await policyMetrics(policy, baseline, candidate) };
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, output);
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { targetMetrics, policyMetrics };
