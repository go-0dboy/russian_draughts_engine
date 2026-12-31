'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { readGames, replayGame } = require('../pdn.js');
const { whiteResult } = require('../book.js');
const { formatPosition, parsePosition } = require('../notation.js');
const { Searcher } = require('../search.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { TablebaseSet } = require('../tablebase-set.js');
const { RULES_REVISION } = require('../tablebase.js');
const { targetFromScore, mixTarget } = require('./generate-targets.js');
const RAW_BUILDER = 'deep-corpus-raw-v1';
const TARGET_BUILDER = 'deep-corpus-targets-v2-human-successor';

function parseArgs(argv) {
    const options = { pdn: 'data/pdn/russian2012.pdn', outputDir: 'data/training/deep-corpus-v1',
        depth: 14, workers: Math.max(1, os.availableParallelism() - 1), taskPositions: 5000,
        evalFile: 'models/eval-strategic-domain-v1.json',
        tablebase: 'tablebases/endgames-compact/tablebases.json', tablebaseCacheMb: 128,
        profiles: 'config/search-profiles.json', profile: 'analysis', hashMb: 64,
        minPly: 0, maxPly: 0, plyStride: 1, validationModulo: 10, validationFold: 0,
        wdlWeight: 0.2, prepareOnly: false, analyseOnly: false, merge: false,
        maxTasks: Infinity, maxGames: Infinity, scoreHumanMove: true };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === '--pdn') options.pdn = argv[++i];
        else if (key === '--output-dir') options.outputDir = argv[++i];
        else if (key === '--depth') options.depth = Number(argv[++i]);
        else if (key === '--workers') options.workers = Number(argv[++i]) || Math.max(1, os.availableParallelism() - 1);
        else if (key === '--task-positions') options.taskPositions = Number(argv[++i]);
        else if (key === '--eval') options.evalFile = argv[++i];
        else if (key === '--tablebase') options.tablebase = argv[++i] === '-' ? null : argv[i];
        else if (key === '--tablebase-cache-mb') options.tablebaseCacheMb = Number(argv[++i]);
        else if (key === '--profiles') options.profiles = argv[++i];
        else if (key === '--profile') options.profile = argv[++i];
        else if (key === '--hash-mb') options.hashMb = Number(argv[++i]);
        else if (key === '--min-ply') options.minPly = Number(argv[++i]);
        else if (key === '--max-ply') options.maxPly = Number(argv[++i]);
        else if (key === '--ply-stride') options.plyStride = Number(argv[++i]);
        else if (key === '--validation-modulo') options.validationModulo = Number(argv[++i]);
        else if (key === '--validation-fold') options.validationFold = Number(argv[++i]);
        else if (key === '--wdl-weight') options.wdlWeight = Number(argv[++i]);
        else if (key === '--prepare-only') options.prepareOnly = true;
        else if (key === '--analyse-only') options.analyseOnly = true;
        else if (key === '--merge') options.merge = true;
        else if (key === '--max-tasks') options.maxTasks = Number(argv[++i]);
        else if (key === '--max-games') options.maxGames = Number(argv[++i]);
        else if (key === '--no-human-score') options.scoreHumanMove = false;
        else throw new Error(`Unknown argument: ${key}`);
    }
    for (const [name, value] of [['depth', options.depth], ['workers', options.workers],
        ['taskPositions', options.taskPositions], ['plyStride', options.plyStride],
        ['validationModulo', options.validationModulo]])
        if (!Number.isInteger(value) || value < 1) throw new RangeError(`Invalid ${name}: ${value}`);
    if (options.validationFold < 0 || options.validationFold >= options.validationModulo)
        throw new RangeError('validationFold must be inside validationModulo');
    if (!(options.wdlWeight >= 0 && options.wdlWeight <= 1)) throw new RangeError('wdlWeight must be 0..1');
    return options;
}

function atomicJson(filename, value) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(temporary, filename);
}
function sha256File(filename) {
    const hash = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0)
        hash.update(buffer.subarray(0, count)); }
    finally { fs.closeSync(fd); }
    return hash.digest('hex');
}
function fingerprint(value) {
    return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
function tablebaseFingerprint(filename) {
    const identity = { catalog: sha256File(filename), shards: [] };
    try {
        const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (manifest.format === 'js-russian-draughts-tablebase-set-v2')
            identity.shards = manifest.shards.map(shard => ({ file: shard.file,
                sha256: sha256File(path.resolve(path.dirname(filename), shard.file)) }));
    } catch (_) {}
    return fingerprint(identity);
}

function taskWriter(rawDir, split, index) {
    const file = path.join(rawDir, `${split}-${String(index).padStart(6, '0')}.jsonl`);
    const temporary = `${file}.tmp`, fd = fs.openSync(temporary, 'w');
    return { split, index, file, temporary, fd, positions: 0 };
}
function finishTask(writer, tasks) {
    if (!writer) return null;
    fs.closeSync(writer.fd);
    if (!writer.positions) { fs.unlinkSync(writer.temporary); return null; }
    fs.renameSync(writer.temporary, writer.file);
    tasks.push({ split: writer.split, index: writer.index, file: path.basename(writer.file),
        positions: writer.positions, sha256: sha256File(writer.file) });
    return null;
}

async function prepare(options) {
    const rawDir = path.join(options.outputDir, 'raw'), manifestFile = path.join(rawDir, 'manifest.json');
    const selection = { format: 'js-russian-draughts-raw-corpus-v1', rulesRevision: RULES_REVISION,
        builder: RAW_BUILDER,
        pdn: path.basename(options.pdn), pdnSha256: sha256File(options.pdn), minPly: options.minPly,
        maxPly: options.maxPly, plyStride: options.plyStride,
        validationModulo: options.validationModulo, validationFold: options.validationFold,
        taskPositions: options.taskPositions, maxGames: Number.isFinite(options.maxGames) ? options.maxGames : null };
    selection.fingerprint = fingerprint(selection);
    if (fs.existsSync(manifestFile)) {
        const existing = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
        if (existing.fingerprint !== selection.fingerprint)
            throw new Error(`Raw corpus configuration changed; use another --output-dir: ${options.outputDir}`);
        return existing;
    }
    fs.mkdirSync(rawDir, { recursive: true });
    const tasks = [], indices = { train: 0, validation: 0 }, writers = { train: null, validation: null };
    let games = 0, validGames = 0, invalidGames = 0, positions = 0;
    for await (const game of readGames(options.pdn)) {
        if (games >= options.maxGames) break;
        const gameIndex = games++, split = gameIndex % options.validationModulo === options.validationFold
            ? 'validation' : 'train';
        const records = [], outcome = whiteResult(game.result);
        const replay = replayGame(game, (position, move, ply) => {
            if (ply < options.minPly || options.maxPly > 0 && ply >= options.maxPly
                || (ply - options.minPly) % options.plyStride) return;
            records.push({ fen: formatPosition(position), game: gameIndex, ply,
                humanLo: move.lo | 0, humanHi: move.hi | 0, wdl: outcome });
        });
        if (!replay.ok) { invalidGames++; continue; }
        validGames++;
        for (const record of records) {
            let writer = writers[split];
            if (!writer) writer = writers[split] = taskWriter(rawDir, split, indices[split]++);
            fs.writeSync(writer.fd, JSON.stringify(record) + '\n'); writer.positions++; positions++;
            if (writer.positions >= options.taskPositions) writers[split] = finishTask(writer, tasks);
        }
        if (games % 5000 === 0) console.error(`prepare: games=${games}, positions=${positions}, tasks=${tasks.length}`);
    }
    writers.train = finishTask(writers.train, tasks);
    writers.validation = finishTask(writers.validation, tasks);
    tasks.sort((a, b) => a.split.localeCompare(b.split) || a.index - b.index);
    const manifest = { ...selection, games, validGames, invalidGames, positions, tasks };
    atomicJson(manifestFile, manifest);
    return manifest;
}

function loadProfile(filename, name) {
    const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (data.format !== 'js-russian-draughts-search-profiles-v1' || !data.profiles?.[name])
        throw new Error(`Unknown search profile: ${name}`);
    return data.profiles[name];
}
function workerRuntime(config) {
    const evaluator = createClassicalEvaluator(JSON.parse(fs.readFileSync(config.evalFile, 'utf8')));
    const tablebase = config.tablebase ? TablebaseSet.load(config.tablebase,
        { mode: 'paged', cacheMb: config.tablebaseCacheMb }) : null;
    return { searcher: new Searcher(config.hashMb, evaluator, { ...config.searchOptions, tablebase }), tablebase };
}
async function analyseTask(runtime, task, config) {
    if (sha256File(task.input) !== task.inputSha256)
        throw new Error(`Raw task SHA-256 mismatch: ${task.input}`);
    const output = task.output, temporary = `${output}.tmp-${process.pid}`;
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const fd = fs.openSync(temporary, 'w');
    let positions = 0, nodes = 0, ms = 0, tbHits = 0;
    try {
        const lines = readline.createInterface({ input: fs.createReadStream(task.input), crlfDelay: Infinity });
        for await (const line of lines) {
            if (!line.trim()) continue;
            const raw = JSON.parse(line), position = parsePosition(raw.fen), started = performance.now();
            const found = runtime.searcher.search(position, { depth: config.depth });
            let human = found;
            if (config.scoreHumanMove && (found.moveLo !== raw.humanLo || found.moveHi !== raw.humanHi))
                human = runtime.searcher.searchRootMove(position, raw.humanLo, raw.humanHi, config.depth);
            ms += performance.now() - started; nodes += found.nodes + (human === found ? 0 : human.nodes);
            tbHits += (found.tbHits || 0) + (human === found ? 0 : human.tbHits || 0);
            const score = position.sideToMove === 0 ? found.score : -found.score;
            const humanScore = position.sideToMove === 0 ? human.score : -human.score;
            const searchTarget = targetFromScore(score);
            const humanSearchTarget = targetFromScore(humanScore);
            const target = mixTarget(searchTarget, raw.wdl, raw.wdl == null ? 0 : config.wdlWeight);
            const humanTarget = mixTarget(humanSearchTarget, raw.wdl, raw.wdl == null ? 0 : config.wdlWeight);
            fs.writeSync(fd, JSON.stringify({ rulesRevision: RULES_REVISION, fen: raw.fen,
                target, searchTarget, wdl: raw.wdl, wdlWeight: raw.wdl == null ? 0 : config.wdlWeight,
                score, depth: found.depth, nodes: found.nodes, moveLo: found.moveLo, moveHi: found.moveHi,
                humanLo: raw.humanLo, humanHi: raw.humanHi, game: raw.game, ply: raw.ply,
                humanScore, humanNodes: human === found ? 0 : human.nodes,
                humanRegret: found.score - human.score, humanSearchTarget, humanTarget,
                source: 'pdn-exhaustive-deep-search' }) + '\n');
            positions++;
        }
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, output);
    const result = { format: 'js-russian-draughts-target-part-v1', rulesRevision: RULES_REVISION,
        campaign: config.fingerprint, input: path.basename(task.input), inputSha256: task.inputSha256,
        output: path.basename(output), positions, nodes, ms, nps: ms ? Math.round(nodes * 1000 / ms) : 0, tbHits };
    atomicJson(`${output}.meta.json`, result);
    return result;
}

async function workerMain() {
    const runtime = workerRuntime(workerData.config);
    parentPort.on('message', async task => {
        if (!task) { runtime.tablebase?.close?.(); process.exit(0); }
        try { parentPort.postMessage({ ok: true, task: task.key,
            result: await analyseTask(runtime, task, workerData.config) }); }
        catch (error) { parentPort.postMessage({ ok: false, task: task.key, error: error.stack || String(error) }); }
    });
    parentPort.postMessage({ ready: true });
}

function completedTask(task, campaign) {
    if (!fs.existsSync(task.output) || !fs.existsSync(`${task.output}.meta.json`)) return null;
    try {
        const result = JSON.parse(fs.readFileSync(`${task.output}.meta.json`, 'utf8'));
        return result.campaign === campaign && result.inputSha256 === task.inputSha256
            && result.positions === task.positions ? result : null;
    } catch (_) { return null; }
}

async function analyse(options, raw) {
    const profilesSha256 = sha256File(options.profiles), evalSha256 = sha256File(options.evalFile);
    const tablebaseSha256 = options.tablebase ? tablebaseFingerprint(options.tablebase) : null;
    const searchOptions = loadProfile(options.profiles, options.profile);
    const config = { format: 'js-russian-draughts-deep-corpus-campaign-v1', rulesRevision: RULES_REVISION,
        builder: TARGET_BUILDER,
        rawFingerprint: raw.fingerprint, depth: options.depth, evalFile: options.evalFile, evalSha256,
        tablebase: options.tablebase, tablebaseSha256, tablebaseCacheMb: options.tablebaseCacheMb,
        profiles: options.profiles, profilesSha256, profile: options.profile, searchOptions,
        hashMb: options.hashMb, wdlWeight: options.wdlWeight, scoreHumanMove: options.scoreHumanMove };
    config.fingerprint = fingerprint({ ...config, evalFile: path.basename(config.evalFile),
        tablebase: config.tablebase && path.basename(config.tablebase), profiles: path.basename(config.profiles) });
    const campaignFile = path.join(options.outputDir, 'campaign.json');
    if (fs.existsSync(campaignFile)) {
        const prior = JSON.parse(fs.readFileSync(campaignFile, 'utf8'));
        if (prior.fingerprint !== config.fingerprint)
            throw new Error(`Campaign configuration changed; use another --output-dir: ${options.outputDir}`);
    } else atomicJson(campaignFile, { ...config, evalFile: path.basename(config.evalFile),
        tablebase: config.tablebase && path.basename(config.tablebase), profiles: path.basename(config.profiles) });
    const partsDir = path.join(options.outputDir, 'parts');
    let tasks = raw.tasks.map(task => ({ key: `${task.split}-${task.index}`, split: task.split,
        index: task.index, positions: task.positions, inputSha256: task.sha256,
        input: path.join(options.outputDir, 'raw', task.file),
        output: path.join(partsDir, task.file) }));
    if (Number.isFinite(options.maxTasks)) tasks = tasks.slice(0, options.maxTasks);
    const results = [], pending = [];
    for (const task of tasks) {
        const done = completedTask(task, config.fingerprint);
        if (done) results.push(done); else pending.push(task);
    }
    if (pending.length) await new Promise((resolve, reject) => {
        let next = 0, active = Math.min(options.workers, pending.length), finished = results.length, failed = false;
        const workers = Array.from({ length: active }, () => new Worker(__filename, { workerData: { mode: 'analyse', config } }));
        const assign = worker => {
            if (next < pending.length) worker.postMessage(pending[next++]);
            else { worker.postMessage(null); active--; if (!active && !failed) resolve(); }
        };
        for (const worker of workers) {
            worker.on('message', message => {
                if (message.ready) return assign(worker);
                if (!message.ok) { failed = true; for (const item of workers) void item.terminate(); reject(new Error(message.error)); return; }
                results.push(message.result); finished++;
                console.error(`analyse: parts=${finished}/${tasks.length}, positions=${results.reduce((n, r) => n + r.positions, 0)}`);
                assign(worker);
            });
            worker.on('error', error => { if (!failed) { failed = true; reject(error); } });
        }
    });
    results.sort((a, b) => a.output.localeCompare(b.output));
    const manifest = { ...config, evalFile: path.basename(config.evalFile),
        tablebase: config.tablebase && path.basename(config.tablebase), profiles: path.basename(config.profiles),
        complete: results.length === raw.tasks.length, parts: results,
        positions: results.reduce((sum, part) => sum + part.positions, 0),
        nodes: results.reduce((sum, part) => sum + part.nodes, 0),
        ms: results.reduce((sum, part) => sum + part.ms, 0) };
    atomicJson(path.join(options.outputDir, 'targets.json'), manifest);
    return manifest;
}

class BloomFilter {
    constructor(expected) {
        let bits = 1 << 20;
        while (bits < expected * 20 && bits < 0x20000000) bits *= 2;
        this.bits = bits; this.mask = bits - 1; this.bytes = new Uint8Array(bits >>> 3); this.hashes = 4;
    }
    pair(value) {
        let a = 0x811c9dc5, b = 5381;
        for (let i = 0; i < value.length; i++) {
            const code = value.charCodeAt(i);
            a = Math.imul(a ^ code, 0x01000193);
            b = Math.imul(b, 33) ^ code;
        }
        return [a >>> 0, (b | 1) >>> 0];
    }
    add(value) {
        const [a, b] = this.pair(value);
        for (let i = 0; i < this.hashes; i++) {
            const bit = (a + Math.imul(i, b)) & this.mask;
            this.bytes[bit >>> 3] |= 1 << (bit & 7);
        }
    }
    has(value) {
        const [a, b] = this.pair(value);
        for (let i = 0; i < this.hashes; i++) {
            const bit = (a + Math.imul(i, b)) & this.mask;
            if (!(this.bytes[bit >>> 3] & (1 << (bit & 7)))) return false;
        }
        return true;
    }
    falsePositiveEstimate(inserted) {
        return (1 - Math.exp(-this.hashes * inserted / this.bits)) ** this.hashes;
    }
}
async function mergePartLines(source, fd, onSample) {
    const lines = readline.createInterface({ input: fs.createReadStream(source), crlfDelay: Infinity });
    let written = 0, removed = 0;
    for await (const line of lines) {
        if (!line.trim()) continue;
        const sample = JSON.parse(line);
        if (onSample(sample) === false) { removed++; continue; }
        fs.writeSync(fd, line + '\n'); written++;
    }
    return { written, removed };
}
async function merge(options, manifest) {
    if (!manifest.complete) throw new Error('Cannot merge an incomplete target campaign');
    const datasetFile = path.join(options.outputDir, 'dataset.json');
    if (fs.existsSync(datasetFile)) {
        const existing = JSON.parse(fs.readFileSync(datasetFile, 'utf8'));
        const train = path.join(options.outputDir, existing.train?.file || '');
        const augmented = path.join(options.outputDir, existing.train?.augmentedFile || '');
        const validation = path.join(options.outputDir, existing.validation?.file || '');
        if (existing.campaign === manifest.fingerprint && fs.existsSync(train)
            && existing.train?.augmentedFile && fs.existsSync(augmented) && fs.existsSync(validation)
            && fs.statSync(train).size === existing.train.bytes
            && fs.statSync(augmented).size === existing.train.augmentedBytes
            && fs.statSync(validation).size === existing.validation.bytes) return existing;
    }
    const trainParts = manifest.parts.filter(item => item.output.startsWith('train-'));
    const validationParts = manifest.parts.filter(item => item.output.startsWith('validation-'));
    const expectedTrain = trainParts.reduce((sum, part) => sum + part.positions, 0);
    const bloom = new BloomFilter(expectedTrain * 2), stats = { train: 0, augmentedTrain: 0,
        humanSuccessors: 0, validation: 0, removedExactFenOverlap: 0 };
    const trainFile = path.join(options.outputDir, 'dataset.train.jsonl'), trainTemporary = `${trainFile}.tmp`;
    const augmentedFile = path.join(options.outputDir, 'dataset.train.augmented.jsonl');
    const augmentedTemporary = `${augmentedFile}.tmp`;
    let fd = fs.openSync(trainTemporary, 'w'), augmentedFd = fs.openSync(augmentedTemporary, 'w');
    try {
        for (const part of trainParts) {
            const result = await mergePartLines(path.join(options.outputDir, 'parts', part.output), fd,
                sample => {
                    bloom.add(sample.fen); fs.writeSync(augmentedFd, JSON.stringify(sample) + '\n');
                    stats.augmentedTrain++;
                    if (sample.moveLo !== sample.humanLo || sample.moveHi !== sample.humanHi) {
                        if (!Number.isFinite(sample.humanTarget))
                            throw new Error(`Target part lacks humanTarget: game ${sample.game}, ply ${sample.ply}`);
                        const position = parsePosition(sample.fen);
                        position.doMove64(sample.humanLo, sample.humanHi);
                        const successor = { ...sample, fen: formatPosition(position), target: sample.humanTarget,
                            searchTarget: sample.humanSearchTarget, score: sample.humanScore,
                            source: 'pdn-human-successor-deep-search' };
                        bloom.add(successor.fen); fs.writeSync(augmentedFd, JSON.stringify(successor) + '\n');
                        stats.augmentedTrain++; stats.humanSuccessors++;
                    }
                    return true;
                });
            stats.train += result.written;
        }
    } finally { fs.closeSync(fd); fs.closeSync(augmentedFd); }
    fs.renameSync(trainTemporary, trainFile);
    fs.renameSync(augmentedTemporary, augmentedFile);
    const validationFile = path.join(options.outputDir, 'dataset.validation.jsonl');
    const validationTemporary = `${validationFile}.tmp`; fd = fs.openSync(validationTemporary, 'w');
    try {
        for (const part of validationParts) {
            const result = await mergePartLines(path.join(options.outputDir, 'parts', part.output), fd,
                sample => !bloom.has(sample.fen));
            stats.validation += result.written; stats.removedExactFenOverlap += result.removed;
        }
    } finally { fs.closeSync(fd); }
    fs.renameSync(validationTemporary, validationFile);
    const dataset = { format: 'js-russian-draughts-deep-dataset-v1', rulesRevision: RULES_REVISION,
        campaign: manifest.fingerprint, train: { file: path.basename(trainFile), positions: stats.train,
            bytes: fs.statSync(trainFile).size, augmentedFile: path.basename(augmentedFile),
            augmentedPositions: stats.augmentedTrain, augmentedBytes: fs.statSync(augmentedFile).size,
            humanSuccessors: stats.humanSuccessors },
        validation: { file: path.basename(validationFile), positions: stats.validation,
            bytes: fs.statSync(validationFile).size, removedExactFenOverlap: stats.removedExactFenOverlap },
        dedupe: { method: 'conservative-bloom-fen', bits: bloom.bits, hashes: bloom.hashes,
            falsePositiveEstimate: bloom.falsePositiveEstimate(stats.augmentedTrain), falseNegatives: 0 } };
    atomicJson(datasetFile, dataset);
    return dataset;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    for (const key of ['pdn', 'outputDir', 'evalFile', 'profiles']) options[key] = path.resolve(options[key]);
    if (options.tablebase) options.tablebase = path.resolve(options.tablebase);
    const raw = options.analyseOnly
        ? JSON.parse(fs.readFileSync(path.join(options.outputDir, 'raw', 'manifest.json'), 'utf8'))
        : await prepare(options);
    if (options.prepareOnly) { console.log(JSON.stringify(raw, null, 2)); return; }
    const targets = await analyse(options, raw);
    const dataset = options.merge ? await merge(options, targets) : null;
    console.log(JSON.stringify({ outputDir: options.outputDir, fingerprint: targets.fingerprint,
        complete: targets.complete, parts: targets.parts.length, positions: targets.positions,
        nodes: targets.nodes, hours: targets.ms / 3600000, merged: options.merge, dataset }, null, 2));
}

if (!isMainThread && workerData?.mode === 'analyse') workerMain()
    .catch(error => { console.error(error.stack || error); process.exitCode = 1; });
else if (require.main === module) main()
    .catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { parseArgs, prepare, analyse, merge, fingerprint, completedTask, BloomFilter };
