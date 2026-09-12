'use strict';
const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { sha256 } = require('./sprt-match.js');
const { runParallel, mergeReports } = require('./parallel-sprt-match.js');

// Historical round-robin chunk assignment, one worker per chunk.
async function staticChunks(options, workers) {
    const tasks = [], chunks = Array.from({ length: workers }, () => []);
    const indices = Array.from({ length: workers }, () => []);
    options.openingsData.forEach((opening, i) => { chunks[i % workers].push(opening); indices[i % workers].push(i); });
    try {
        const reports = await Promise.all(chunks.map(openingsData => new Promise((resolve, reject) => {
            const task = new Worker(`
                const { parentPort, workerData } = require('node:worker_threads');
                require(workerData.module).run(workerData.options)
                    .then(report => parentPort.postMessage(report))
                    .catch(error => { throw error; });
            `, { eval: true, workerData: { module: require.resolve('./sprt-match.js'),
                options: { ...options, openingsData, maxGames: openingsData.length * 2 } } });
            tasks.push(task);
            task.once('message', resolve); task.once('error', reject);
            task.once('exit', code => { if (code) reject(new Error(`Static worker exited ${code}`)); });
        })));
        return mergeReports(options, reports, indices);
    } finally { await Promise.all(tasks.map(task => task.terminate())); }
}

async function main() {
    const runs = Number(process.argv[2] || 3), depth = Number(process.argv[4] || 11);
    if (!Number.isSafeInteger(runs) || runs < 3 || !Number.isSafeInteger(depth) || depth < 1)
        throw new Error('Usage: node tools/bench-pair-queue.js runs>=3 [new-report.json] [depth]');
    const candidate = require.resolve('../config/search-config.json');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-queue-bench-'));
    const samples = [], options = { kind: 'search', candidate, baselineFile: candidate,
        candidateSha256: sha256(candidate), baselineSha256: sha256(candidate),
        depth, maxGames: 16, maxPly: 40, quiet: true, stopOnDecision: false, skipForcedSearch: true,
        elo0: -5, elo1: 20, alpha: 0.05, beta: 0.05,
        // Deliberately skewed: all slow openings land on worker 0 in round robin.
        openingsData: Array.from({ length: 8 }, (_, i) => ({ sourceGame: i + 1,
            fen: i % 2 ? 'W:Wc3:Bb4' : 'W:Wa3,c3,e3,g3:Bb6,d6,f6,h6' })) };
    for (let run = 0; run < runs; run++) {
        const row = { run: run + 1 }, reports = {};
        for (const mode of (run % 2 ? ['dynamic', 'static'] : ['static', 'dynamic'])) {
            const started = performance.now();
            reports[mode] = await (mode === 'static' ? staticChunks(options, 2) : runParallel({ ...options,
                pairCheckpointFile: path.join(scratch, `run-${run}.json`),
                checkpointContext: { codeSha256: sha256(__filename), pdnSha256: 'synthetic-openings-v1' } }, 2));
            row[mode + 'Ms'] = performance.now() - started;
        }
        assert.deepEqual(reports.dynamic.games, reports.static.games);
        for (const side of ['baseline', 'candidate']) for (const key of ['nodes', 'searches'])
            assert.equal(reports.dynamic.speed[side][key], reports.static.speed[side][key]);
        row.speedup = row.staticMs / row.dynamicMs; samples.push(row);
        console.error(JSON.stringify(row));
    }
    const median = key => samples.map(row => row[key]).sort((a, b) => a - b)[runs >>> 1];
    const report = { format: 'pair-queue-bench-v1', date: new Date().toISOString(), node: process.version,
        runs, depth, workers: 2, games: 16, maxPly: 40, fixedTime: false, checkpointWrites: true,
        workload: 'synthetic-imbalanced-legal-openings', includesWorkerStartup: true,
        identicalGamesAndNodes: true, samples, medianSpeedup: median('staticMs') / median('dynamicMs') };
    if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify(report, null, 2));
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
