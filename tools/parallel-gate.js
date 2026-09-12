'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Engine } = require('../engine.js');
const { ParallelSearcher } = require('../parallel.js');
const { move64ToString } = require('../movegen.js');
const { RULES_REVISION } = require('../tablebase.js');

const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const sha256 = file => file ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
function recordPasses(record, minSpeedup) {
    return record.completed === true && record.sameMove === true && record.sameScore === true
        && Number.isFinite(record.speedup) && record.speedup >= minSpeedup;
}

async function run(options) {
    const runs = options.runs ?? 3, records = [];
    const mode = options.mode || 'root', method = mode === 'lazy' ? 'searchLazy' : 'search';
    if (!['root', 'lazy'].includes(mode)) throw new Error('mode must be root or lazy');
    if (!Number.isInteger(runs) || runs < 1) throw new RangeError('runs must be a positive integer');
    let configuration;
    for (const depth of options.depths) {
        const samples = [];
        for (let run = 0; run < runs; run++) {
            // A fresh pair per trial, with the same assets and one warm-up each.
            // Worker startup/loading is outside measured time; no TT/history
            // from a previous trial can favour either implementation.
            const single = new Engine({ hashMb: options.hashMb, book: false,
                evalFile: options.evalFile, tablebaseFile: options.tablebaseFile,
                tablebase: options.tablebase, searchOptions: options.searchOptions });
            let pool;
            try {
                single.setPosition(options.fen || 'startpos');
                pool = new ParallelSearcher({ threads: options.threads, hashMb: options.hashMb, shared: options.shared !== false,
                    evalFile: single.evalFile, tablebaseFile: single.tablebaseFile,
                    tablebaseOptions: single.tablebaseOptions, searchOptions: single.searchOptions });
                configuration = { book: false, evalFile: single.evalFile, evalSha256: sha256(single.evalFile),
                    tablebaseFile: single.tablebaseFile, tablebaseSha256: sha256(single.tablebaseFile),
                    searchParameters: single.searcher.searchParameters, hashMb: single.hashMb,
                    position: options.fen || 'startpos', sharedTT: options.shared !== false,
                    implementation: 'persistent-queue-v2',
                    sourceSha256: Object.fromEntries(['parallel.js', 'parallel-worker.js', 'parallel-state.js',
                        'search.js', 'tt.js', 'position.js'].map(file => [file, sha256(path.join(__dirname, '..', file))])),
                    node: process.version, platform: process.platform, arch: process.arch,
                    state: 'fresh-pair-per-trial; one warm-up each; startup excluded' };
                const warmDepth = Math.min(depth, 7);
                single.search({ depth: warmDepth, useBook: false, searchForced: true });
                await pool[method](single.position, { depth: warmDepth, batchSize: options.batchSize });
                let reference, candidate, singleMs, parallelMs;
                const searchSingle = () => {
                    const start = performance.now();
                    reference = single.search({ depth, useBook: false, searchForced: true });
                    singleMs = performance.now() - start;
                };
                const searchParallel = async () => {
                    const start = performance.now();
                    candidate = await pool[method](single.position, { depth, batchSize: options.batchSize });
                    parallelMs = performance.now() - start;
                };
                if (run & 1) { await searchParallel(); searchSingle(); }
                else { searchSingle(); await searchParallel(); }
                const parallelMove = move64ToString(candidate.moveLo, candidate.moveHi);
                samples.push({ single: { move: reference.bestMove, score: reference.score, depth: reference.depth,
                    nodes: reference.nodes, ms: singleMs, nps: reference.nps },
                parallel: { move: parallelMove, score: candidate.score, depth: candidate.depth,
                    nodes: candidate.nodes, ms: parallelMs, nps: candidate.nps, mainThreadMs: candidate.mainThreadMs },
                completed: reference.depth === depth && candidate.depth === depth
                    && reference.nodes > 0 && candidate.nodes > 0 && !reference.book,
                sameMove: reference.bestMove === parallelMove, sameScore: reference.score === candidate.score,
                scoreDelta: candidate.score - reference.score, speedup: singleMs / parallelMs });
                if (!options.quiet) process.stderr.write(`parallel gate depth ${depth}, run ${run + 1}/${runs}: ${samples.at(-1).speedup.toFixed(3)}x\n`);
            } finally { await pool?.close(); await single.close(); }
        }
        records.push({ depth, single: { ...samples[0].single, ms: median(samples.map(s => s.single.ms)) },
            parallel: { ...samples[0].parallel, ms: median(samples.map(s => s.parallel.ms)) },
            sameMove: samples.every(s => s.sameMove), sameScore: samples.every(s => s.sameScore),
            completed: samples.every(s => s.completed),
            speedup: median(samples.map(s => s.single.ms)) / median(samples.map(s => s.parallel.ms)), samples });
    }
    const passed = mode === 'root' && (!options.fen || options.fen === 'startpos')
        && runs >= 3 && [11, 12, 13].every(depth => records.some(record => record.depth === depth
        && recordPasses(record, options.minSpeedup)));
    return { format: 'js-russian-draughts-parallel-gate-v3', rulesRevision: RULES_REVISION,
        mode: mode === 'lazy' ? 'lazy-smp' : 'root-work-stealing',
        threads: options.threads, workerThreads: options.threads - 1, batchSize: options.batchSize, runs, configuration,
        requiredDepths: options.depths, minSpeedup: options.minSpeedup, passed,
        minimumSpeedup: Math.min(...records.map(record => record.speedup)), records };
}

async function main() {
    const options = { depths: (process.argv[2] || '11,12,13').split(',').map(Number),
        threads: Number(process.argv[3]) || 4, batchSize: Number(process.argv[4]) || 2,
        output: path.resolve(process.argv[5] || 'reports/parallel-gate-v3.json'),
        runs: Number(process.argv[6] ?? 3), mode: process.argv[7] || 'root', hashMb: 32, minSpeedup: 1.05 };
    const report = await run(options), temp = options.output + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, options.output);
    console.log(JSON.stringify({ ...report, output: options.output }, null, 2));
    if (!report.passed) process.exitCode = 1;
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { run, recordPasses };
