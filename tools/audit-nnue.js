'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { NnueEvaluator } = require('../nnue.js');
const { RULES_REVISION } = require('../tablebase.js');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');

const root = path.resolve(__dirname, '..');

function filesIn(directory, extension) {
    if (!fs.existsSync(directory)) return [];
    return fs.readdirSync(directory, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith(extension))
        .map(entry => path.join(directory, entry.name));
}

function modelFilesIn(directory) {
    return filesIn(directory, '.json').filter(filename => {
        try {
            const format = JSON.parse(fs.readFileSync(filename, 'utf8')).format;
            return ['js-russian-draughts-nnue-v1', 'js-russian-draughts-nnue-q1',
                'js-russian-draughts-nnue-v2', 'js-russian-draughts-nnue-q2'].includes(format);
        } catch (_) { return true; }
    });
}

async function inspectTargets(filename) {
    let positions = 0, compatible = 0, malformed = 0;
    const lines = readline.createInterface({ input: fs.createReadStream(filename), crlfDelay: Infinity });
    for await (const line of lines) {
        if (!line.trim()) continue;
        positions++;
        try {
            const sample = JSON.parse(line);
            parsePosition(sample.fen);
            if (sample.rulesRevision === RULES_REVISION) compatible++;
        } catch (_) { malformed++; }
    }
    return { file: path.relative(root, filename), positions, compatible, malformed,
        status: !malformed && compatible === positions ? 'compatible' : 'stale' };
}

function inspectModel(filename, expectedStatus) {
    try {
        const model = JSON.parse(fs.readFileSync(filename, 'utf8'));
        const compatible = model.rulesRevision === RULES_REVISION;
        if (!compatible) return { file: path.relative(root, filename), format: model.format,
            rulesRevision: model.rulesRevision ?? null, loadable: false, status: 'stale' };
        const evaluator = new NnueEvaluator(model);
        const score = evaluator.evaluate(parsePosition('W:Wc3,e3:Bd6,f6'));
        return { file: path.relative(root, filename), format: model.format,
            rulesRevision: model.rulesRevision ?? null, loadable: Number.isFinite(score),
            status: compatible ? expectedStatus : 'stale' };
    } catch (error) {
        return { file: path.relative(root, filename), loadable: false, status: 'invalid', error: error.message };
    }
}

async function audit() {
    const activeDir = path.join(root, 'models', 'nnue');
    const active = modelFilesIn(activeDir).map(file => inspectModel(file, 'candidate'));
    const rejected = modelFilesIn(path.join(activeDir, 'rejected'))
        .map(file => inspectModel(file, 'rejected'));
    const legacyModels = modelFilesIn(path.join(activeDir, 'legacy-rules-v1'))
        .map(file => inspectModel(file, 'legacy'));
    const legacyTargets = [];
    for (const file of filesIn(path.join(root, 'data', 'nnue', 'legacy-rules-v1'), '.jsonl'))
        legacyTargets.push(await inspectTargets(file));
    const activeTargets = [];
    for (const file of filesIn(path.join(root, 'data', 'nnue'), '.jsonl'))
        activeTargets.push(await inspectTargets(file));

    const position = parsePosition('B:WKe5,e3:Bg7,Kg1');
    const moves = new MoveList();
    generateAllMoves(position, position.sideToMove, moves);
    const kingRegression = { legalMoves: Array.from({ length: moves.count }, (_, index) =>
        move64ToString(moves.lo[index], moves.hi[index])), passed: moves.count === 1 };
    const staleActive = active.filter(item => item.status !== 'candidate');
    const invalidTargets = activeTargets.filter(item => item.status !== 'compatible');
    const report = { format: 'js-russian-draughts-nnue-audit-v1', rulesRevision: RULES_REVISION,
        safeToEnable: active.length > 0 && staleActive.length === 0,
        note: active.length ? 'Candidates still require validation, tactical and SPRT gates.'
            : 'No current-rule candidate is installed; classical evaluation remains active.',
        kingContinuationRegression: kingRegression, active, activeTargets,
        rejected, legacyModels, legacyTargets };
    if (!kingRegression.passed || staleActive.length || invalidTargets.length) process.exitCode = 1;
    return report;
}

if (require.main === module) audit().then(report => console.log(JSON.stringify(report, null, 2)))
    .catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { audit, inspectTargets, inspectModel };
