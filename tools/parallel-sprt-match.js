'use strict';

const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { Sprt } = require('../sprt.js');
const { run, makeReport, makePlayers } = require('./sprt-match.js');

const { identity, loadPairs, savePairs, validatePair } = require('./pair-checkpoint.js');

function mergeReports(options, reports, indexChunks) {
    const indexedGames = [];
    const totals = { baseline: { searches: 0, nodes: 0, ms: 0 },
        candidate: { searches: 0, nodes: 0, ms: 0 } };
    for (let worker = 0; worker < reports.length; worker++) {
        const report = reports[worker], indices = indexChunks[worker];
        for (let local = 0; local < report.games.length; local++) {
            const game = report.games[local];
            indexedGames.push({ ...game, _openingIndex: indices[Math.floor(local / 2)],
                opening: indices[Math.floor(local / 2)] + 1 });
        }
        for (const key of ['baseline', 'candidate']) for (const field of ['searches', 'nodes', 'ms'])
            totals[key][field] += report.speed[key][field] || 0;
    }
    indexedGames.sort((a, b) => a._openingIndex - b._openingIndex
        || (a.candidateColor === 'white' ? 0 : 1) - (b.candidateColor === 'white' ? 0 : 1));
    let wins = 0, draws = 0, losses = 0;
    const sprt = new Sprt(options);
    const games = indexedGames.map(game => {
        sprt.add(game.points);
        if (game.points === 1) wins++; else if (game.points === 0) losses++; else draws++;
        const { _openingIndex, ...clean } = game; return clean;
    });
    return { ...makeReport(options, wins, draws, losses, sprt, totals, games),
        harnessWorkers: reports.length };
}

async function runParallel(options, workers) {
    const openings = options.openingsData;
    if (!Array.isArray(openings) || !openings.length || options.maxGames !== openings.length * 2)
        throw new Error('Parallel match requires exactly one opening per color-reversed pair');
    if (!Number.isSafeInteger(workers) || workers < 1) throw new Error('workers must be a positive integer');
    if (options.resumeReport) throw new Error('Use pairCheckpointFile for dynamic queue resume');
    if (options.pairCheckpointFile && (!options.checkpointContext?.codeSha256 || !options.checkpointContext?.pdnSha256))
        throw new Error('Pair checkpoint requires code and PDN provenance');
    const active = Math.min(workers, openings.length);
    const key = identity(options, workers), pairs = loadPairs(options.pairCheckpointFile, key, options);
    const pending = pairs.flatMap((report, index) => report ? [] : [index]);
    const tasks = [], progress = new Map();
    const { onProgress, onPairComplete, pairCheckpointFile, checkpointContext, ...serializable } = options;
    delete serializable.openingsData;
    let cursor = 0, completed = pairs.length - pending.length, lastProgress = -1;
    function emitProgress() {
        const total = { games: 0, wins: 0, draws: 0, losses: 0 };
        for (const report of pairs) if (report)
            for (const field of Object.keys(total)) total[field] += field === 'games' ? 2 : report[field];
        for (const value of progress.values())
            for (const field of Object.keys(total)) total[field] += value[field];
        if (total.games !== lastProgress) {
            lastProgress = total.games;
            onProgress?.({ ...total, maxGames: options.maxGames, workers: active });
        }
    }
    emitProgress();
    if (pending.length) {
        try {
            await new Promise((resolve, reject) => {
                let failed = false;
                const fail = error => { failed = true; reject(error); };
                function assign(task) {
                    if (failed || cursor >= pending.length) return;
                    const index = pending[cursor++];
                    task.pairIndex = index;
                    task.postMessage({ index, opening: openings[index] });
                }
                for (let slot = 0; slot < Math.min(active, pending.length); slot++) {
                    const task = new Worker(__filename, { workerData: { options: serializable } });
                    tasks.push(task);
                    task.on('message', message => {
                        if (failed) return;
                        try {
                            if (message.error) throw new Error(message.error);
                            if (message.index !== task.pairIndex) throw new Error('Unexpected pair from worker');
                            if (message.progress) {
                                progress.set(task, message.progress); emitProgress(); return;
                            }
                            const index = task.pairIndex;
                            validatePair(message.report, index, options);
                            if (pairs[index]) throw new Error('Duplicate completed pair');
                            pairs[index] = message.report;
                            progress.delete(task);
                            // Persist the complete pair before dispatching another one.
                            savePairs(pairCheckpointFile, key, pairs);
                            completed++;
                            onPairComplete?.({ index, completedPairs: completed });
                            emitProgress();
                            task.pairIndex = null;
                            if (completed === pairs.length) resolve();
                            else assign(task);
                        } catch (error) { fail(error); }
                    });
                    task.once('error', fail);
                    task.once('exit', code => {
                        if (completed !== pairs.length && !failed)
                            fail(new Error('Match worker exited before completion: ' + code));
                    });
                    assign(task);
                }
            });
        } finally { await Promise.all(tasks.map(task => task.terminate())); }
    }
    const report = mergeReports(options, pairs, pairs.map((_, index) => [index]));
    return { ...report, harnessWorkers: active, scheduler: 'dynamic-pairs-v1',
        resumedPairs: pairs.length - pending.length };
}

if (!isMainThread) {
    let players;
    parentPort.on('message', async message => {
        try {
            players ||= makePlayers(workerData.options);
            const options = { ...workerData.options, openingsData: [message.opening],
                maxGames: 2, quiet: true, stopOnDecision: false,
                onProgress: progress => parentPort.postMessage({ index: message.index, progress }) };
            const report = await run(options, players);
            parentPort.postMessage({ index: message.index, report });
        } catch (error) { parentPort.postMessage({ index: message.index, error: error.stack || String(error) }); }
    });
}

module.exports = { mergeReports, runParallel };
