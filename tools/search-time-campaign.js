'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { run } = require('./search-profile-match.js');
const { collectOpenings, interval } = require('./depth-match.js');

function summary(report) {
    return { timeMs: report.timeMs, games: report.games.length, harnessWorkers: report.harnessWorkers || 1, wins: report.wins,
        draws: report.draws, losses: report.losses, score: report.score, elo: report.elo,
        confidence95: report.confidence95, speed: report.speed };
}

function mergeReports(reports, timeMs, openings, openingSplit, profile) {
    const games = reports.flatMap(report => report.games);
    let wins = 0, draws = 0, losses = 0, points = 0, squares = 0;
    for (const game of games) {
        points += game.score; squares += game.score * game.score;
        if (game.score === 1) wins++; else if (game.score === 0) losses++; else draws++;
    }
    const speed = {};
    for (const key of ['baseline', 'candidate']) {
        speed[key] = { searches: 0, nodes: 0, ms: 0, depthSum: 0 };
        for (const report of reports) for (const field of ['searches', 'nodes', 'ms', 'depthSum'])
            speed[key][field] += report.speed[key][field] || 0;
        speed[key].nps = speed[key].ms ? Math.round(speed[key].nodes * 1000 / speed[key].ms) : 0;
    }
    const score = points / games.length;
    return { format: 'js-russian-draughts-search-profile-match-v1', profile,
        searchOptions: reports[0].searchOptions, baselineSearchOptions: reports[0].baselineSearchOptions,
        evalFile: null, depth: 64, timeMs, openings, openingSplit, harnessWorkers: reports.length,
        wins, draws, losses, points, score,
        elo: Math.round(400 * Math.log10(Math.max(0.001, score) / Math.max(0.001, 1 - score))),
        confidence95: interval(points, squares, games.length), speed, games };
}

async function runParallel(options, workers) {
    if (workers <= 1) return run(options);
    const chunks = Array.from({ length: Math.min(workers, options.openingsData.length) }, () => []);
    for (let i = 0; i < options.openingsData.length; i++) chunks[i % chunks.length].push(options.openingsData[i]);
    const reports = await Promise.all(chunks.map((openingsData, index) => new Promise((resolve, reject) => {
        const task = new Worker(__filename, { workerData: { ...options, openings: openingsData.length,
            openingsData, quiet: true, label: `${options.timeMs}ms/w${index + 1}` } });
        task.on('message', message => message.error ? reject(new Error(message.error)) : resolve(message.report));
        task.on('error', reject);
        task.on('exit', code => { if (code) reject(new Error(`match worker exited ${code}`)); });
    })));
    return mergeReports(reports, options.timeMs, options.openingsData.length, options.openingSplit, options.profile);
}

async function main() {
    const controls = (process.argv[2] || '50,100,250').split(',').map(Number).filter(value => value > 0);
    const openings = Number(process.argv[3]) || 100;
    const pdn = path.resolve(process.argv[4] || 'data/pdn/russian2012.pdn');
    const prefix = path.resolve(process.argv[5] || 'reports/profile-selective-1-fixed-time');
    const workers = Math.max(1, Math.min(Number(process.argv[6]) || 4, os.availableParallelism()));
    const profile = process.argv[7] || 'selective-1';
    const openingSplit = { mode: 'validation', validationModulo: 10, validationFold: 0 };
    const openingsData = await collectOpenings(pdn, openings, 8, 20260903, openingSplit);
    const results = [];
    for (const timeMs of controls) {
        const output = `${prefix}-${timeMs}ms.json`;
        let report = null;
        if (fs.existsSync(output)) {
            const cached = JSON.parse(fs.readFileSync(output, 'utf8'));
            if (cached.profile === profile && cached.timeMs === timeMs
                && cached.openings === openings && cached.games?.length === openings * 2) report = cached;
        }
        if (!report) {
            report = await runParallel({ profile, profiles: path.resolve('config/search-profiles.json'),
                depth: 64, openings, pdn, output, evalFile: null, timeMs,
                openingSplit, openingsData }, workers);
            const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, output);
        }
        results.push(summary(report));
        console.error(`fixed-time ${timeMs} ms: ${(report.score * 100).toFixed(1)}%, ${report.elo} Elo`);
    }
    const campaign = { format: 'js-russian-draughts-fixed-time-campaign-v1', profile,
        baseline: 'frozen-pre-v2', openings, pairedGamesPerControl: openings * 2, harnessWorkers: workers,
        openingSplit, results };
    const output = `${prefix}-summary.json`, temp = output + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(campaign, null, 2) + '\n'); fs.renameSync(temp, output);
    console.log(JSON.stringify({ ...campaign, output }, null, 2));
}

if (!isMainThread) run(workerData).then(report => parentPort.postMessage({ report }))
    .catch(error => parentPort.postMessage({ error: error.stack || String(error) }));
else if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { mergeReports, runParallel };
