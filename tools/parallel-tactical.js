'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Engine } = require('../engine.js');
const { RULES_REVISION } = require('../tablebase.js');
const { sha256 } = require('./sprt-match.js');

async function run(threads = 2) {
    const suiteFile = path.join(__dirname, '..', 'test', 'tactical.json');
    const suite = JSON.parse(fs.readFileSync(suiteFile, 'utf8')), records = [];
    let evalFile;
    for (const mode of ['root', 'lazy']) for (const entry of suite.cases) {
        const engine = new Engine({ book: false, tablebase: false, hashMb: 8 });
        try {
            evalFile = engine.evalFile;
            engine.setPosition(entry.fen);
            const result = await engine.searchParallel({ threads, mode, depth: entry.depth,
                useBook: false, searchForced: true });
            const legal = engine.legalMoves().includes(result.bestMove);
            const best = !entry.best || entry.best.includes(result.bestMove);
            const score = entry.score === undefined || Math.abs(result.score - entry.score) <= (entry.tolerance || 0);
            const passed = legal && best && score;
            records.push({ id: entry.id, mode, passed, legal, expectedBest: entry.best,
                expectedScore: entry.score, bestMove: result.bestMove, score: result.score,
                depth: result.depth, nodes: result.nodes, timeMs: result.timeMs });
            process.stderr.write(`${mode} ${entry.id}: ${passed ? 'PASS' : 'FAIL'} ${result.bestMove} ${result.score}\n`);
        } finally { await engine.close(); }
    }
    return { format: 'js-russian-draughts-parallel-tactical-v1', rulesRevision: RULES_REVISION,
        threads, suiteSha256: sha256(suiteFile), evalFile, evalSha256: evalFile ? sha256(evalFile) : null,
        searchSha256: sha256(path.join(__dirname, '..', 'config', 'search-config.json')),
        book: false, tablebase: false, passed: records.every(record => record.passed), records };
}

async function main() {
    const report = await run(Number(process.argv[2] || 2));
    const output = path.resolve(process.argv[3] || 'reports/parallel-tactical-v2.json');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output + '.tmp', JSON.stringify(report, null, 2) + '\n');
    fs.renameSync(output + '.tmp', output);
    console.log(JSON.stringify({ passed: report.passed, cases: report.records.length, output }));
    if (!report.passed) process.exitCode = 1;
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { run };
