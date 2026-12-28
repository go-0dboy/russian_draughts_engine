'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { parseArgs } = require('node:util');
const { FEATURE_NAMES, validateParams } = require('../evaluate-strategic.js');
const { collectOpenings } = require('./depth-match.js');
const { runParallel } = require('./parallel-sprt-match.js');
const { acquire, digest } = require('./parallel-match.js');
const { sha256 } = require('./sprt-match.js');
const { randomSigns, sha256Stream, codeSha256 } = require('./tune-search-spsa.js');

function parse(argv) {
    const { values } = parseArgs({ args: argv, options: {
        baseline: { type: 'string', default: 'models/eval-strategic-domain-v1.json' },
        pdn: { type: 'string', default: 'data/pdn/russian2012.pdn' },
        'output-dir': { type: 'string', default: 'tuning/eval-spsa-pilot-v1' },
        iterations: { type: 'string', default: '4' },
        games: { type: 'string', default: '40' },
        'time-ms': { type: 'string', default: '100' },
        workers: { type: 'string', default: '4' },
        seed: { type: 'string', default: '20261226' },
        resume: { type: 'boolean', default: false },
    } });
    const o = { baseline: path.resolve(values.baseline), pdn: path.resolve(values.pdn),
        outputDir: path.resolve(values['output-dir']), iterations: Number(values.iterations),
        games: Number(values.games), timeMs: Number(values['time-ms']), workers: Number(values.workers),
        seed: Number(values.seed), resume: values.resume };
    for (const key of ['iterations', 'games', 'workers', 'seed'])
        if (!Number.isSafeInteger(o[key]) || o[key] < 1) throw new Error('Invalid ' + key);
    if (o.games % 2 || !Number.isFinite(o.timeMs) || o.timeMs <= 0 || o.workers > 32 || o.seed > 0x7fffffff)
        throw new Error('Expected an even game count, positive time, at most 32 workers and a 31-bit seed');
    return o;
}

function save(file, data) {
    fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(file + '.tmp', file);
}

function model(base, theta, signs = {}, offset = 0) {
    const weights = Object.fromEntries(FEATURE_NAMES.map((name, i) => {
        const center = base.weights[name], radius = Math.max(0.1, Math.abs(center) * 0.5);
        const value = center + radius * (theta[i] + offset * (signs[name] ?? 0));
        return [name, Number(value.toFixed(6))];
    }));
    return { ...base, version: 'eval-spsa-v1', weights,
        training: { kind: 'paired-spsa', baselineVersion: base.version } };
}

async function run(o, onProgress = () => {}) {
    const release = acquire(o.outputDir);
    try {
        const baselineSha256 = sha256(o.baseline);
        const base = validateParams(JSON.parse(fs.readFileSync(o.baseline, 'utf8')));
        const pdnSha256 = await sha256Stream(o.pdn);
        const codeHash = digest([codeSha256(), sha256(__filename), sha256(require.resolve('./parallel-match'))]);
        const searchSha256 = sha256(path.join(__dirname, '../config/search-config.json'));
        const openingSplit = { mode: 'train', validationModulo: 10, validationFold: 0, uniquePositions: true };
        const context = { baselineSha256, pdnSha256, codeSha256: codeHash, searchSha256,
            games: o.games, timeMs: o.timeMs, workers: o.workers, seed: o.seed, openingSplit,
            node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus().map(c => c.model) };
        const identity = digest(context), stateFile = path.join(o.outputDir, 'state.json');
        let state;
        if (fs.existsSync(stateFile)) {
            if (!o.resume) throw new Error('Existing checkpoint. Use --resume or a new output directory');
            state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            if (state.format !== 'js-russian-draughts-eval-spsa-v1' || state.identity !== identity
                || digest(state.context) !== identity || !Array.isArray(state.trials)
                || !Array.isArray(state.theta) || state.theta.length !== FEATURE_NAMES.length
                || state.theta.some(value => !Number.isFinite(value) || Math.abs(value) > 0.75)
                || state.trials.length > o.iterations) throw new Error('Incompatible evaluation tuner checkpoint');
        } else {
            if (fs.readdirSync(o.outputDir).some(f => f !== 'campaign.lock'))
                throw new Error('Output directory contains files without a checkpoint');
            state = { format: 'js-russian-draughts-eval-spsa-v1', identity, context,
                theta: FEATURE_NAMES.map(() => 0), trials: [] };
            save(stateFile, state);
        }
        const candidate = path.join(o.outputDir, 'candidate.json');
        const openingsData = state.trials.length < o.iterations
            ? await collectOpenings(o.pdn, o.games / 2, 8, o.seed, openingSplit) : [];
        for (let i = state.trials.length; i < o.iterations; i++) {
            const signs = randomSigns(FEATURE_NAMES.map(name => [name]), o.seed + i * 0x9e3779b9);
            const offset = 0.25 / (i + 1) ** 0.101;
            const prefix = path.join(o.outputDir, 'iteration-' + String(i + 1).padStart(4, '0'));
            const plus = prefix + '-plus.json', minus = prefix + '-minus.json';
            save(plus, model(base, state.theta, signs, offset));
            save(minus, model(base, state.theta, signs, -offset));
            const report = await runParallel({ kind: 'eval', candidate: plus, candidateSha256: sha256(plus),
                baselineFile: minus, baselineSha256: sha256(minus), depth: 64, timeMs: o.timeMs,
                maxGames: o.games, maxPly: 160, openingPly: 8, openingSplit, seed: o.seed,
                openingsData, quiet: true, skipForcedSearch: true, pairCheckpointFile: prefix + '-pairs.json',
                checkpointContext: { codeSha256: codeHash, pdnSha256, searchSha256, tuner: identity },
                onProgress: p => { if (p.games % 10 === 0 || p.games === o.games) onProgress(i + 1, p); } }, o.workers);
            const signal = (report.wins - report.losses) / report.games.length;
            const gain = 0.5 / (i + 1) ** 0.602;
            state.theta = state.theta.map((v, j) =>
                Math.max(-0.75, Math.min(0.75, v + gain * signal * signs[FEATURE_NAMES[j]])));
            state.trials.push({ iteration: i + 1, wins: report.wins, draws: report.draws,
                losses: report.losses, signal });
            save(prefix + '-match.json', report);
            save(stateFile, state);
            save(candidate, model(base, state.theta));
        }
        save(candidate, model(base, state.theta));
        return { candidate, iterations: state.trials.length, trials: state.trials };
    } finally { release(); }
}

if (require.main === module) {
    Promise.resolve().then(() => run(parse(process.argv.slice(2)), (iteration, p) => {
        console.error(`iteration ${iteration} | ${p.games}/${p.maxGames} | ${p.wins}-${p.draws}-${p.losses}`);
    })).then(result => console.log(JSON.stringify(result, null, 2))).catch(error => {
        console.error(error.message); process.exitCode = 1;
    });
}
module.exports = { parse, run, model };
