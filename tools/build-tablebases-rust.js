'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { readDenseHeader, sha256FileSync, parseManifest } = require('../tablebase-set.js');
const { RULES_REVISION } = require('../tablebase.js');
const { verifySetParallel, atomicWriteJson, atomicWriteFile } = require('./verify-tablebase-set.js');
const { verifyEquivalence } = require('./verify-tablebase-equivalence.js');
const { packSet } = require('./pack-tablebases.js');
const { defaultCheckout, executable } = require('./prepare-tablebase-rust.js');
const { plan, freeDiskBytes, MIB } = require('./tablebase-resources.js');

function importCatalog(filename) {
    if (!filename) return null;
    filename = path.resolve(filename);
    const catalog = parseManifest(JSON.parse(fs.readFileSync(filename, 'utf8')), filename);
    const directory = path.dirname(filename);
    const report = JSON.parse(fs.readFileSync(path.join(directory, 'tablebases.verify.json'), 'utf8'));
    if (report.format !== 'js-russian-draughts-tablebase-set-verification-v2' || report.valid !== true
        || report.verification !== undefined || report.rulesRevision !== RULES_REVISION
        || report.manifestSha256 !== sha256FileSync(filename) || report.maxPieces !== catalog.maxPieces)
        throw new Error('Import requires a checked dense catalog and matching verification report');
    if (!Array.isArray(report.shards)) throw new Error('Import report has no shard records');
    const entries = new Map(catalog.shards.map(entry => [entry.pieces, entry]));
    for (let pieces = 1; pieces <= catalog.maxPieces; pieces++) {
        const entry = entries.get(pieces);
        const evidence = report.shards.find(shard => shard.file === entry?.file);
        if (entry?.format !== 'dense-v2' || evidence?.pieceCount !== pieces
            || evidence.sha256 !== entry.sha256 || evidence.bytes !== entry.bytes)
            throw new Error('Import requires exact-piece dense-v2 shards with verification evidence');
    }
    return { directory, entries };
}

function verifiedReport(filename, reportFile, exhaustive = false) {
    if (!fs.existsSync(reportFile)) return false;
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    return report.format === 'js-russian-draughts-tablebase-set-verification-v2'
        && report.valid === true && report.rulesRevision === RULES_REVISION
        && report.manifest === path.basename(filename) && report.manifestSha256 === sha256FileSync(filename)
        && (!exhaustive || report.verification === undefined);
}

async function verifyCompact(final, manifest, options, checkpointFile) {
    return options.exhaustiveCompact
        ? verifySetParallel(manifest, { ...options, checkpointFile })
        : verifyEquivalence(final, manifest, { ...options, checkpointFile: checkpointFile + '.equivalence' });
}

async function verifyAndPublishCompact(final, compact, ready, staging, ioOptions, compactBytes) {
    const packedDirectory = path.join(staging, 'compact');
    const manifestFile = path.join(packedDirectory, 'tablebases.json');
    let packedManifest;
    try {
        packedManifest = fs.readFileSync(manifestFile);
        const data = JSON.parse(packedManifest);
        if (data.sourceManifestSha256 !== sha256FileSync(final))
            throw new Error('Staged compact catalog has a different dense source');
    } catch (error) {
        if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
        packedManifest = null;
    }
    if (!packedManifest) {
        fs.rmSync(packedDirectory, { recursive: true, force: true });
        fs.mkdirSync(staging, { recursive: true });
        const free = freeDiskBytes(staging);
        const required = Math.ceil(compactBytes + 64 * MIB);
        if (free < BigInt(required))
            throw new Error(`Insufficient disk for packing: need up to ${Math.ceil(required / MIB)} MiB free, have ${free / BigInt(MIB)} MiB`);
        packSet(final, packedDirectory, ioOptions);
        packedManifest = fs.readFileSync(manifestFile);
    }
    const report = await verifyCompact(final, manifestFile, ioOptions, path.join(staging, 'compact.verify.progress.json'));
    fs.mkdirSync(compact, { recursive: true });
    // Keep staging intact until both production files are published.
    for (const { file, sha256 } of report.shards) {
        const target = path.join(compact, file);
        if (!fs.existsSync(target)) fs.linkSync(path.join(packedDirectory, file), target);
        else if (sha256FileSync(target) !== sha256) throw new Error(`Existing compact shard differs: ${file}`);
    }
    atomicWriteFile(ready, packedManifest);
    atomicWriteJson(path.join(compact, 'tablebases.verify.json'), report);
    fs.rmSync(staging, { recursive: true, force: true });
    console.log(JSON.stringify({ manifest: ready, bytes: report.shards.reduce((sum, shard) => sum + shard.bytes, 0),
        positions: report.positions, edges: report.edges }));
}

async function main(args) {
    const defaults = { binary: path.join(defaultCheckout, 'target', 'release', executable),
        output: 'tablebases/calculated', 'max-pieces': 4, workers: 'auto', 'memory-mb': 'auto',
        storage: 'auto', 'import-dense': '', 'checkpoint-passes': '', 'verify-workers': 'auto' };
    const options = { ...defaults };
    for (let index = 0; index < args.length; index++) {
        const key = args[index];
        if (key === '--estimate') options.estimate = true;
        else if (key === '--verify-compact-exhaustive') options.exhaustiveCompact = true;
        else if (key.startsWith('--') && Object.hasOwn(defaults, key.slice(2)) && args[index + 1]
            && !args[index + 1].startsWith('--')) options[key.slice(2)] = args[++index];
        else throw new Error(`Unknown or incomplete argument: ${key}`);
    }
    const maxPieces = Number(options['max-pieces']);
    const requestedVerification = options['verify-workers'];
    const verifyWorkers = Number(requestedVerification);
    if (requestedVerification !== 'auto' && (!Number.isInteger(verifyWorkers) || verifyWorkers < 1 || verifyWorkers > 32))
        throw new Error('--verify-workers must be auto or in 1–32');
    const checkpointPasses = options['checkpoint-passes'];
    if (checkpointPasses && (!/^\d+$/.test(checkpointPasses)
        || Number(checkpointPasses) < 1 || Number(checkpointPasses) > 0xffffffff))
        throw new Error('--checkpoint-passes must be a positive 32-bit integer');
    const resources = plan({ maxPieces, workers: options.workers, memory: options['memory-mb'], storage: options.storage });
    const memory = resources.memoryMiB;
    const binary = path.resolve(options.binary), output = path.resolve(options.output);
    const free = freeDiskBytes(output);
    const diskPlan = {
        freeDiskMiB: Number(free / BigInt(MIB)),
        worstCaseDiskMiB: Math.max(
            resources.levels.at(-1).peakBuildMiB,
            Math.ceil((resources.denseBytes + resources.compactBytes) / MIB) + 64
        ),
    };
    if (options.estimate) {
        console.log(JSON.stringify({ ...resources, ...diskPlan }, null, 2));
        return;
    }
    if (!fs.existsSync(binary))
        throw new Error('Rust builder is missing. Run npm run tablebase:prepare:rust or pass --binary');
    const imported = importCatalog(options['import-dense']);
    const codeHash = sha256FileSync(binary);
    fs.mkdirSync(output, { recursive: true });
    const lock = path.join(output, '.build-rust.lock');
    fs.writeFileSync(lock, process.pid + '\n', { flag: 'wx' });
    try {
        const compact = path.join(output, 'compact');
        const ready = path.join(compact, 'tablebases.json');
        const previous = fs.existsSync(ready) ? JSON.parse(fs.readFileSync(ready, 'utf8')) : null;
        if (previous?.maxPieces > maxPieces)
            throw new Error(`Output already covers ${previous.maxPieces} pieces; choose a separate directory`);
        const cacheMb = Math.floor(Math.min(512, memory / 4));
        const workers = requestedVerification === 'auto' ? Math.min(2, resources.availableCpus) : verifyWorkers;
        const ioOptions = { cacheMb, workers, exhaustiveCompact: options.exhaustiveCompact,
            onProgress: info => console.log(info) };
        if (memory < 32) throw new Error('Need at least a 32 MiB working budget');
        const stagedBytes = pieces => ['adaptive-checkpoint', 'adaptive-pending', 'final-pending'].reduce((sum, ext) => {
            const file = path.join(output, `endgames-${pieces}.${ext}`);
            return sum + (fs.existsSync(file) ? fs.statSync(file, { bigint: true }).blocks * 512n : 0n);
        }, 0n);
        const finishedBytes = resources.levels.reduce((total, level) => {
            const file = path.join(output, `endgames-${level.pieces}.jstb2`);
            return total + (fs.existsSync(file) ? fs.statSync(file).size : 0);
        }, 0);
        const remainingDense = Math.max(0, resources.denseBytes - finishedBytes);
        const requiredDisk = remainingDense ? remainingDense + 64 * MIB : 0;
        const reclaimable = resources.levels.reduce((total, level) => {
            // Only count staging space that this run will reuse before packing.
            if (fs.existsSync(path.join(output, `endgames-${level.pieces}.jstb2`))) return total;
            return total + stagedBytes(level.pieces);
        }, 0n);
        if (BigInt(Math.ceil(requiredDisk)) > free + reclaimable)
            throw new Error(`Insufficient disk for dense output: need up to ${Math.ceil(requiredDisk / MIB)} MiB free, have ${free / BigInt(MIB)} MiB`);
        for (const level of resources.levels) {
            if (imported?.entries.has(level.pieces) || fs.existsSync(path.join(output, `endgames-${level.pieces}.jstb2`))) continue;
            const minimum = level.mode === 'ram' ? level.ramMiB : level.minimumMiB;
            if (memory < minimum) throw new Error(`Need at least ${minimum} MiB for ${level.pieces} pieces in ${level.mode} mode`);
        }
        console.log(`resource plan | available ${resources.availableMiB} MiB | budget ${memory} MiB | CPU limit ${resources.availableCpus}`);
        const shards = [];
        for (const { pieces, workers, mode, ramMiB, minimumMiB } of resources.levels) {
            const file = `endgames-${pieces}.jstb2`, filename = path.join(output, file);
            const identity = createHash('sha256').update([codeHash, ...shards.map(shard => shard.sha256)].join('\n')).digest('hex');
            const metaFile = filename + '.build.json';
            const existing = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null;
            const completed = fs.existsSync(filename) && typeof existing?.sha256 === 'string';
            if (existing?.identity && existing.identity !== identity && !completed)
                throw new Error(`Changed executable or dependencies for unfinished ${file}; resume with the original binary`);
            if (fs.existsSync(filename) && !existing)
                throw new Error(`Missing Rust build identity for ${file}`);
            if (!existing) fs.writeFileSync(metaFile, JSON.stringify({ identity }), { flag: 'wx' });
            const source = imported?.entries.get(pieces);
            if (!fs.existsSync(filename) && source && !fs.existsSync(path.join(output, `endgames-${pieces}.adaptive-checkpoint`))) {
                const temporary = filename + '.import.tmp';
                fs.copyFileSync(path.resolve(imported.directory, source.file), temporary);
                try {
                    if (sha256FileSync(temporary) !== source.sha256 || readDenseHeader(temporary).pieceCount !== pieces)
                        throw new Error(`Imported shard differs from its verified identity: ${file}`);
                    fs.renameSync(temporary, filename);
                    console.log(`reused verified ${file}`);
                } finally { fs.rmSync(temporary, { force: true }); }
            }
            if (!fs.existsSync(filename)) {
                const needed = mode === 'ram' ? ramMiB : minimumMiB;
                if (memory < needed) throw new Error(`Need at least ${needed} MiB for ${pieces} pieces in ${mode} mode`);
                const neededDisk = BigInt(resources.levels[pieces - 1].canonicalSlots) * 8n + 1024n;
                const occupiedDisk = stagedBytes(pieces);
                if (freeDiskBytes(output) + occupiedDisk < neededDisk)
                    throw new Error(`Insufficient disk for the ${pieces}-piece working snapshot and export`);
                console.log(`build ${pieces} pieces | ${mode} | ${workers} workers`);
                const args = [String(pieces), String(workers), output, identity, String(memory), mode];
                if (checkpointPasses) args.push(checkpointPasses);
                const result = spawnSync(binary, args,
                    { stdio: 'inherit' });
                if (result.error) throw result.error;
                if (result.status !== 0) throw new Error(`Rust build stopped: ${result.signal || result.status}`);
            }
            const sha256 = sha256FileSync(filename);
            if (existing?.sha256 && existing.sha256 !== sha256) throw new Error(`SHA-256 mismatch for ${file}`);
            const header = readDenseHeader(filename);
            if (header.pieceCount !== pieces) throw new Error(`Piece count mismatch for ${file}`);
            fs.writeFileSync(metaFile + '.tmp', JSON.stringify({ identity, sha256 }));
            fs.renameSync(metaFile + '.tmp', metaFile);
            shards.push({ format: 'dense-v2', pieces, file, sha256, bytes: fs.statSync(filename).size,
                slots: header.slots, positions: header.positions });
        }
        const manifest = { format: 'js-russian-draughts-tablebase-set-v2', version: 2,
            rules: 'russian-draughts', rulesRevision: 2, reversiblePlyLimit: 30, maxPieces, shards };
        const final = path.join(output, 'tablebases.json');
        const manifestText = JSON.stringify(manifest, null, 2) + '\n';
        const denseReport = path.join(output, 'tablebases.verify.json');
        const denseCheckpoint = path.join(output, 'tablebases.verify.progress.json');
        if (!fs.existsSync(final) || fs.readFileSync(final, 'utf8') !== manifestText || !verifiedReport(final, denseReport, true)) {
            const candidate = path.join(output, 'tablebases.candidate.json');
            fs.writeFileSync(candidate, manifestText);
            const verification = await verifySetParallel(candidate, { ...ioOptions, checkpointFile: denseCheckpoint });
            verification.manifest = path.basename(final);
            atomicWriteJson(final, manifest);
            atomicWriteJson(denseReport, verification);
            fs.rmSync(candidate, { force: true });
        }
        fs.rmSync(denseCheckpoint, { force: true });
        const staging = path.join(output, `.packing-${sha256FileSync(final)}`);
        if (previous?.maxPieces === maxPieces && previous.shards.length === shards.length
            && previous.shards.every((shard, index) => shard.sourceSha256 === shards[index].sha256
                && sha256FileSync(path.join(compact, shard.file)) === shard.sha256)) {
            const reportFile = path.join(compact, 'tablebases.verify.json');
            const checkpointFile = path.join(compact, 'tablebases.verify.progress.json');
            if (!verifiedReport(ready, reportFile, options.exhaustiveCompact)) {
                const pendingManifest = path.join(staging, 'compact', 'tablebases.json');
                if (fs.existsSync(pendingManifest) && sha256FileSync(pendingManifest) === sha256FileSync(ready)) {
                    await verifyAndPublishCompact(final, compact, ready, staging, ioOptions, resources.compactBytes);
                    return;
                }
                atomicWriteJson(reportFile, await verifyCompact(final, ready, ioOptions, checkpointFile));
            }
            fs.rmSync(checkpointFile, { force: true });
            fs.rmSync(checkpointFile + '.equivalence', { force: true });
            fs.rmSync(staging, { recursive: true, force: true });
            console.log(ready);
            return;
        }
        await verifyAndPublishCompact(final, compact, ready, staging, ioOptions, resources.compactBytes);
    } finally { fs.rmSync(lock, { force: true }); }
}

if (require.main === module)
    main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
