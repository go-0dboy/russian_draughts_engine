'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Engine } = require('../engine.js');
const { Searcher } = require('../search.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { RULES_REVISION } = require('../tablebase.js');
const { sha256 } = require('./sprt-match.js');

function run(filename, evalFile = null, searchOptions = {}) {
    const evalSha256 = evalFile ? sha256(evalFile) : null;
    const suite = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const params = evalFile ? JSON.parse(fs.readFileSync(evalFile, 'utf8')) : null;
    const isNnue = params && String(params.format).startsWith('js-russian-draughts-nnue-');
    const evaluator = params && !isNnue ? createClassicalEvaluator(params) : null;
    if (suite.format !== 'js-russian-draughts-tactical-v1') throw new Error('Unsupported tactical suite');
    let passed = 0;
    const results = [];
    for (const item of suite.cases) {
        // Tactical signatures must not depend on which optional release assets
        // happen to be installed on the developer machine.
        const engine = new Engine({ hashMb: 16, book: false, tablebase: false, evalFile: false });
        if (isNnue) engine.loadNnue(evalFile);
        else if (evaluator || Object.keys(searchOptions).length)
            engine.searcher = new Searcher(16, evaluator || undefined,
                searchOptions);
        engine.setPosition(item.fen);
        const started = performance.now();
        const result = engine.search({ depth: item.depth, useBook: false });
        const moveOk = !item.best || item.best.includes(result.bestMove);
        const scoreOk = item.score == null || Math.abs(result.score - item.score) <= (item.tolerance || 0);
        const ok = moveOk && scoreOk;
        if (ok) passed++;
        results.push({ id: item.id, ok, expected: item.best || { score: item.score, tolerance: item.tolerance || 0 }, actual: result.bestMove,
            score: result.score, nodes: result.nodes, ms: performance.now() - started });
    }
    return { format: 'js-russian-draughts-tactical-report-v1', rulesRevision: RULES_REVISION,
        evalFile: evalFile ? path.basename(evalFile) : null,
        evalSha256,
        passed, total: suite.cases.length, ok: passed === suite.cases.length, results };
}

function main() {
    const filename = path.resolve(process.argv[2] || 'test/tactical.json');
    const evalFile = process.argv[3] ? path.resolve(process.argv[3]) : null;
    const output = process.argv[4] ? path.resolve(process.argv[4]) : null;
    const profileFile = process.argv[5] ? path.resolve(process.argv[5]) : null;
    const profileName = process.argv[6] || 'analysis';
    const profileData = profileFile ? JSON.parse(fs.readFileSync(profileFile, 'utf8')) : null;
    const searchOptions = profileData?.profiles?.[profileName] || {};
    const result = run(filename, evalFile, searchOptions);
    for (const item of result.results)
        console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.id}: ${item.actual} score=${item.score} nodes=${item.nodes} ms=${item.ms.toFixed(1)}`);
    console.log(`${result.passed}/${result.total} passed`);
    if (output) { const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(result, null, 2) + '\n'); fs.renameSync(temp, output); }
    if (!result.ok) process.exitCode = 1;
}
if (require.main === module) try { main(); }
catch (error) { console.error(error.stack || error); process.exitCode = 1; }

module.exports = { run, main };
