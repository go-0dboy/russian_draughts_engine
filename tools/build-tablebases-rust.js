'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { denseSlotCount, readDenseHeader, sha256FileSync } = require('../tablebase-set.js');
const { verifySet } = require('./verify-tablebase-set.js');
const { packSet } = require('./pack-tablebases.js');
const { defaultCheckout, executable } = require('./prepare-tablebase-rust.js');

function main(args) {
    const defaults = { binary: path.join(defaultCheckout, 'target', 'release', executable),
        output: 'tablebases/calculated', 'max-pieces': 4, workers: 8, 'memory-mb': 4096 };
    const options = { ...defaults };
    for (let index = 0; index < args.length; index++) {
        const key = args[index];
        if (key === '--estimate') options.estimate = true;
        else if (key.startsWith('--') && Object.hasOwn(defaults, key.slice(2)) && args[index + 1]
            && !args[index + 1].startsWith('--')) options[key.slice(2)] = args[++index];
        else throw new Error(`Unknown or incomplete argument: ${key}`);
    }
    const maxPieces = Number(options['max-pieces']), workers = Number(options.workers),
        memory = Number(options['memory-mb']);
    if (!Number.isInteger(maxPieces) || maxPieces < 1 || maxPieces > 6 || !Number.isInteger(workers)
        || workers < 1 || workers > 64 || !Number.isSafeInteger(memory) || memory < 1)
        throw new Error('Invalid max-pieces, workers or memory');
    const mib = 1024 ** 2;
    let previousSlots = 0;
    const estimates = Array.from({ length: maxPieces }, (_, i) => {
        const pieces = i + 1, slots = denseSlotCount(pieces);
        const combinations = slots / (2 * 4 ** pieces);
        const memoryMiB = Math.ceil((5 * slots + 3 * previousSlots + 6 * combinations) / mib) + 16;
        const peakDenseDiskMiB = Math.ceil((6 * slots + 3 * previousSlots + 128) / mib);
        previousSlots += slots;
        return { pieces, slots, memoryMiB, peakDenseDiskMiB };
    });
    if (options.estimate) { console.log(JSON.stringify(estimates, null, 2)); return; }
    const binary = path.resolve(options.binary), output = path.resolve(options.output);
    if (!fs.existsSync(binary))
        throw new Error('Rust builder is missing. Run npm run tablebase:prepare:rust or pass --binary');
    if (memory < estimates.at(-1).memoryMiB)
        throw new Error(`At least ${estimates.at(-1).memoryMiB} MiB of RAM are required`);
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
        const shards = [];
        for (let pieces = 1; pieces <= maxPieces; pieces++) {
            const file = `endgames-${pieces}.jstb2`, filename = path.join(output, file);
            const identity = createHash('sha256').update([codeHash, ...shards.map(shard => shard.sha256)].join('\n')).digest('hex');
            const metaFile = filename + '.build.json';
            const existing = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null;
            if (existing?.identity && existing.identity !== identity)
                throw new Error(`Changed executable or dependencies for ${file}; use a new output directory`);
            if (fs.existsSync(filename) && !existing)
                throw new Error(`Missing Rust build identity for ${file}`);
            if (!existing) fs.writeFileSync(metaFile, JSON.stringify({ identity }), { flag: 'wx' });
            if (!fs.existsSync(filename)) {
                const result = spawnSync(binary, [String(pieces), String(workers), output, identity, String(memory)],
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
        const candidate = path.join(output, 'tablebases.candidate.json');
        const final = path.join(output, 'tablebases.json');
        fs.writeFileSync(candidate, JSON.stringify(manifest, null, 2) + '\n');
        const verification = verifySet(candidate);
        verification.manifest = path.basename(final);
        fs.writeFileSync(final + '.verify.tmp', JSON.stringify(verification, null, 2) + '\n');
        fs.renameSync(candidate, final);
        fs.renameSync(final + '.verify.tmp', path.join(output, 'tablebases.verify.json'));
        if (previous?.maxPieces === maxPieces && previous.shards.length === shards.length
            && previous.shards.every((shard, index) => shard.sourceSha256 === shards[index].sha256
                && sha256FileSync(path.join(compact, shard.file)) === shard.sha256)) {
            const report = verifySet(ready);
            const reportFile = path.join(compact, 'tablebases.verify.json');
            fs.writeFileSync(reportFile + '.tmp', JSON.stringify(report, null, 2) + '\n');
            fs.renameSync(reportFile + '.tmp', reportFile);
            console.log(ready);
            return;
        }
        const staging = fs.mkdtempSync(path.join(output, '.packing-'));
        try {
            const packed = packSet(final, path.join(staging, 'compact'));
            const report = verifySet(packed.manifest);
            fs.mkdirSync(compact, { recursive: true });
            // A wider catalog adds immutable shard files, then publishes its manifest.
            for (const shard of packed.shards) {
                const file = path.join(compact, shard.file);
                if (!fs.existsSync(file)) fs.renameSync(path.join(path.dirname(packed.manifest), shard.file), file);
                else if (sha256FileSync(file) !== shard.sha256)
                    throw new Error(`Existing compact shard differs: ${file}`);
            }
            const reportFile = path.join(staging, 'tablebases.verify.json');
            fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
            fs.renameSync(packed.manifest, ready);
            fs.renameSync(reportFile, path.join(compact, 'tablebases.verify.json'));
            console.log(JSON.stringify({ manifest: ready, bytes: packed.bytes, positions: report.positions, edges: report.edges }));
        } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    } finally { fs.rmSync(lock, { force: true }); }
}

if (require.main === module) {
    try { main(process.argv.slice(2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
