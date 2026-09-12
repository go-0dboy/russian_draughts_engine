'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { runParallel } = require('./parallel-sprt-match.js');
const { collectOpenings } = require('./depth-match.js');
const { DEFINITIONS, resolveSearchParameters, tunableParameters } = require('../search-params.js');

function parseArgs(argv) {
    const options = {
        baseline: 'config/search-config.json', evalFile: 'models/eval-strategic-domain-v1.json',
        pdn: 'data/pdn/russian2012.pdn', outputDir: 'tuning/search-spsa-pairs-v1',
        groups: ['aspiration', 'extensions', 'lmr', 'history'], iterations: 40,
        games: 100, timeMs: 100, gain: 3, seed: 20260906,
        workers: Math.max(1, os.availableParallelism()), skipForcedSearch: true, resume: false,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--baseline') options.baseline = argv[++i];
        else if (arg === '--eval') options.evalFile = argv[++i];
        else if (arg === '--pdn') options.pdn = argv[++i];
        else if (arg === '--output-dir') options.outputDir = argv[++i];
        else if (arg === '--groups') options.groups = argv[++i].split(',').filter(Boolean);
        else if (arg === '--iterations') options.iterations = positiveInt(argv[++i], arg);
        else if (arg === '--games') options.games = positiveInt(argv[++i], arg);
        else if (arg === '--time-ms') options.timeMs = positive(argv[++i], arg);
        else if (arg === '--gain') options.gain = positive(argv[++i], arg);
        else if (arg === '--workers') options.workers = positiveInt(argv[++i], arg);
        else if (arg === '--search-forced') options.skipForcedSearch = false;
        else if (arg === '--seed') options.seed = positiveInt(argv[++i], arg);
        else if (arg === '--resume') options.resume = true;
        else throw new Error(`Unknown argument: ${arg}`);
    }
    if (options.games % 2) throw new Error('--games must be even so every opening is color-reversed');
    for (const key of ['baseline', 'evalFile', 'pdn', 'outputDir']) options[key] = path.resolve(options[key]);
    const knownGroups = new Set(Object.values(DEFINITIONS).map(value => value.group));
    if (!options.groups.length) throw new Error('No tuning groups selected');
    for (const group of options.groups) if (!knownGroups.has(group)) throw new Error(`Unknown tuning group: ${group}`);
    return options;
}

function positive(value, name) {
    const number = Number(value);
    if (!Number.isFinite(number) || !(number > 0)) throw new RangeError(`${name} must be finite and positive`);
    return number;
}
function positiveInt(value, name) {
    const number = positive(value, name);
    if (!Number.isSafeInteger(number)) throw new RangeError(`${name} must be a safe integer`);
    return number;
}
function sha256(filename) { return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex'); }
async function sha256Stream(filename) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
    return hash.digest('hex');
}

// Fingerprint the tuner's loaded dependency tree, not unrelated tests/docs.
function codeSha256() {
    const root = path.resolve(__dirname, '..'), files = new Set();
    function visit(current) {
        if (!current || files.has(current.filename)) return;
        if (!current.filename.startsWith(root + path.sep)) return;
        files.add(current.filename);
        for (const child of current.children) visit(child);
    }
    visit(module);
    const hash = crypto.createHash('sha256');
    for (const filename of [...files].sort()) {
        hash.update(path.relative(root, filename).split(path.sep).join('/'));
        hash.update('\0'); hash.update(sha256(filename)); hash.update('\n');
    }
    return hash.digest('hex');
}
function writeJson(filename, value) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temp = filename + '.tmp'; fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n'); fs.renameSync(temp, filename);
}

function randomSigns(parameters, seed) {
    let state = seed >>> 0 || 1;
    const result = {};
    for (const [name] of parameters) {
        state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
        result[name] = (state >>> 0) & 1 ? 1 : -1;
    }
    return result;
}

function clamp(value, definition) { return Math.max(definition.min, Math.min(definition.max, value)); }
function concrete(theta) {
    const result = {};
    for (const [name, definition] of Object.entries(DEFINITIONS)) {
        const value = theta[name] ?? definition.default;
        result[name] = definition.type === 'boolean' ? value >= 0.5
            : definition.type === 'integer' ? Math.round(clamp(value, definition)) : clamp(value, definition);
    }
    return { format: 'js-russian-draughts-search-v4-candidate', version: 4, ...result };
}

function perturb(theta, parameters, signs, scale, direction) {
    const result = { ...theta };
    for (const [name, definition] of parameters) {
        if (definition.type === 'boolean') result[name] = signs[name] * direction > 0 ? 1 : 0;
        else result[name] = clamp(theta[name] + direction * signs[name] * definition.step * scale, definition);
    }
    return concrete(result);
}

function updateTheta(theta, parameters, signs, signal, gain) {
    const result = { ...theta };
    for (const [name, definition] of parameters) {
        const step = definition.type === 'boolean' ? 1 : definition.step;
        result[name] = definition.type === 'boolean'
            ? clamp(theta[name] + gain * signal * signs[name], { min: 0, max: 1 })
            : clamp(theta[name] + gain * signal * signs[name] * step, definition);
    }
    return result;
}

function checkpointIdentity(options, baselineHash, evalHash, pdnHash, codeHash) {
    return { format: 'js-russian-draughts-search-spsa-state-v2',
        baselineSha256: baselineHash, evalSha256: evalHash, pdnSha256: pdnHash,
        codeSha256: codeHash, games: options.games, timeMs: options.timeMs,
        groups: options.groups, seed: options.seed, gain: options.gain,
        harnessWorkers: options.workers, skipForcedSearch: options.skipForcedSearch,
        nodeVersion: process.version, platform: process.platform, arch: process.arch };
}

function incompatibilities(state, options, baselineHash, evalHash, pdnHash, codeHash) {
    const expected = checkpointIdentity(options, baselineHash, evalHash, pdnHash, codeHash);
    return Object.keys(expected).filter(key => expected[key] === undefined
        || JSON.stringify(state?.[key]) !== JSON.stringify(expected[key]));
}

function compatible(state, options, baselineHash, evalHash, pdnHash, codeHash) {
    return incompatibilities(state, options, baselineHash, evalHash, pdnHash, codeHash).length === 0;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const stateFile = path.join(options.outputDir, 'state.json');
    if (!options.resume && fs.existsSync(options.outputDir) && fs.readdirSync(options.outputDir).length)
        throw new Error('Output directory is not empty. Use --resume or a new --output-dir; existing files were not changed.');
    const baselineData = JSON.parse(fs.readFileSync(options.baseline, 'utf8'));
    const initial = resolveSearchParameters(baselineData);
    const baselineHash = sha256(options.baseline), evalHash = sha256(options.evalFile);
    process.stderr.write('search tuner: checking dataset SHA-256 and experiment identity\n');
    const pdnHash = await sha256Stream(options.pdn), codeHash = codeSha256();
    let state;
    if (options.resume && fs.existsSync(stateFile)) {
        state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const differences = incompatibilities(state, options, baselineHash, evalHash, pdnHash, codeHash);
        if (differences.length) throw new Error(`Existing tuner state is incompatible: ${differences.join(', ')}. `
            + 'Existing files were not changed. Restore the original experiment or use a new --output-dir. '
            + 'Legacy v1 checkpoints lack dataset/gain/code provenance and cannot be automatically verified.');
        if (!Number.isSafeInteger(state.completedIterations) || state.completedIterations < 0
            || !Array.isArray(state.trials) || state.trials.length !== state.completedIterations
            || !state.theta || Object.keys(DEFINITIONS).some(key =>
                typeof state.theta[key] !== 'boolean' && !Number.isFinite(state.theta[key])))
            throw new Error('Invalid tuner checkpoint: iteration history or theta is corrupt; files were not changed.');
        if (options.iterations < state.completedIterations)
            throw new Error('--iterations is less than completedIterations; files were not changed.');
    } else {
        if (fs.existsSync(options.outputDir) && fs.readdirSync(options.outputDir).length)
            throw new Error('No checkpoint in nonempty output directory; use a new --output-dir.');
        state = { ...checkpointIdentity(options, baselineHash, evalHash, pdnHash, codeHash),
            baseline: options.baseline, evalFile: options.evalFile, pdn: options.pdn,
            completedIterations: 0, theta: { ...initial }, trials: [] };
        writeJson(stateFile, state);
    }
    const parameters = tunableParameters(options.groups);
    if (!parameters.length) throw new Error('No parameters selected');
    const openingSplit = { mode: 'train', validationModulo: 10, validationFold: 0 };
    const openingsData = state.completedIterations < options.iterations
        ? await collectOpenings(options.pdn, options.games / 2, 8, options.seed, openingSplit) : [];
    process.stderr.write(`search tuner: resume=${state.completedIterations}/${options.iterations}, games=${options.games}, time=${options.timeMs}ms, workers=${options.workers}\n`);
    for (let iteration = state.completedIterations; iteration < options.iterations; iteration++) {
        const iterationStarted = performance.now();
        let resumedGames = null;
        const decay = Math.pow(iteration + 1, 0.101), learning = options.gain / Math.pow(iteration + 10, 0.602);
        const signs = randomSigns(parameters, options.seed + iteration * 0x9e3779b9);
        const plus = perturb(state.theta, parameters, signs, 1 / decay, 1);
        const minus = perturb(state.theta, parameters, signs, 1 / decay, -1);
        const prefix = `iteration-${String(iteration + 1).padStart(4, '0')}`;
        const plusFile = path.join(options.outputDir, `${prefix}-plus.json`);
        const minusFile = path.join(options.outputDir, `${prefix}-minus.json`);
        writeJson(plusFile, plus); writeJson(minusFile, minus);
        const report = await runParallel({ kind: 'search', candidate: plusFile, candidateSha256: sha256(plusFile),
            baselineFile: minusFile, baselineSha256: sha256(minusFile), evalFile: options.evalFile,
            evalSha256: evalHash, depth: 64, timeMs: options.timeMs, maxGames: options.games,
            pdn: options.pdn, openingPly: 8, maxPly: 160, seed: options.seed,
            elo0: -5, elo1: 20, alpha: 0.05, beta: 0.05, openingSplit,
            openingsData, quiet: true, skipForcedSearch: options.skipForcedSearch,
            pairCheckpointFile: path.join(options.outputDir, `${prefix}-pairs.json`),
            checkpointContext: { codeSha256: codeHash, pdnSha256: pdnHash },
            onProgress: progress => {
                const firstProgress = resumedGames === null;
                if (firstProgress) resumedGames = progress.games;
                if (!firstProgress && !shouldPrintProgress(progress.games, progress.maxGames)) return;
                const now = performance.now();
                const elapsedSeconds = (now - iterationStarted) / 1000;
                const newGames = progress.games - resumedGames;
                const etaSeconds = newGames > 0 ? elapsedSeconds * (progress.maxGames - progress.games) / newGames
                    : progress.games === progress.maxGames ? 0 : NaN;
                process.stderr.write(`iteration ${iteration + 1}/${options.iterations} | games ${progress.games}/${progress.maxGames}`
                    + ` | W-D-L ${progress.wins}-${progress.draws}-${progress.losses}`
                    + ` | workers ${progress.workers} | elapsed ${formatDuration(elapsedSeconds)}`
                    + ` | ETA ${formatDuration(etaSeconds)}\n`);
            } }, options.workers);
        const signal = (report.wins - report.losses) / report.games.length;
        state.theta = updateTheta(state.theta, parameters, signs, signal, learning);
        state.completedIterations = iteration + 1;
        state.trials.push({ iteration: iteration + 1, plus: path.basename(plusFile), minus: path.basename(minusFile),
            wins: report.wins, draws: report.draws, losses: report.losses, signal,
            llr: report.sprt.llr, status: report.sprt.status, speed: report.speed,
            harnessWorkers: report.harnessWorkers });
        writeJson(path.join(options.outputDir, `${prefix}-match.json`), report);
        writeJson(path.join(options.outputDir, 'candidate.json'), concrete(state.theta));
        writeJson(stateFile, state);
        process.stderr.write(`tune ${iteration + 1}/${options.iterations}: ${report.wins}-${report.draws}-${report.losses}, signal=${signal.toFixed(4)}, workers=${report.harnessWorkers}\n`);
    }
    const candidate = path.join(options.outputDir, 'candidate.json');
    writeJson(candidate, concrete(state.theta));
    console.log(JSON.stringify({ completedIterations: state.completedIterations, parameters: parameters.length,
        candidate, state: stateFile, next: `node tools/sprt-match.js search ${candidate} 64 5000 ${options.pdn} reports/sprt-${path.basename(options.outputDir)}.json -5 20 validation resume ${options.baseline} ${options.evalFile} 250 skip-forced` }, null, 2));
}

function formatDuration(seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) return '--:--';
    const total = Math.round(seconds), hours = Math.floor(total / 3600);
    const minutes = Math.floor(total % 3600 / 60), rest = total % 60;
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
        : `${minutes}:${String(rest).padStart(2, '0')}`;
}

function shouldPrintProgress(games, maxGames, step = 5) {
    return games === 1 || games === maxGames || games % step === 0;
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { parseArgs, randomSigns, concrete, perturb, updateTheta, compatible,
    checkpointIdentity, incompatibilities, sha256Stream, codeSha256, formatDuration, shouldPrintProgress };
