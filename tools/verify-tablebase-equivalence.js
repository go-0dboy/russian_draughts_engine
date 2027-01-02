'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { createHash } = require('node:crypto');
const { constants: { MAX_LENGTH } } = require('node:buffer');
const { RULES_REVISION } = require('../tablebase.js');
const { CompactTablebaseShard, COMPACT_FORMAT, DENSE_HEADER_SIZE, DENSE_RECORD_SIZE,
    STATE_INVALID, STATE_LOSS, STATE_DRAW, STATE_WIN, DTM_UNKNOWN, denseSlotCount, readDenseHeader, readExactly, rankSquares,
    unrankSquares, sha256FileSync } = require('../tablebase-set.js');
const { atomicWriteJson, readManifest, checkShard, makeReport, matchesExpected, validStats, REPORT_FORMAT } =
    require('./verify-tablebase-set.js');

function verifyShard(denseFile, compact, startSlot, options, save) {
    const dense = readDenseHeader(denseFile);
    const pieces = dense.pieceCount, slots = dense.slots;
    if (pieces !== compact.pieceCount || slots !== compact.header.slots * 2)
        throw new Error('Different slot counts in the dense and compact shards');

    const variants = 4 ** pieces, perRank = 2 * variants;
    const squares = new Uint8Array(pieces), reflected = new Uint8Array(pieces);
    const chunkSlots = compact.blockSlots * 2;
    const source = Buffer.allocUnsafe(Math.min(slots, chunkSlots) * DENSE_RECORD_SIZE);
    const width = compact.width;
    // Each next reflected assignment prepends the color-swapped last digit.
    const swaps = new Uint32Array(Math.min(variants, 4096));
    const swappedValues = swaps.length;
    const factor = variants / swappedValues;
    swaps[0] = 2 * (swappedValues - 1) / 3;
    for (let i = 1; i < swappedValues; i++)
        swaps[i] = ((i % 4) ^ 2) * (swappedValues / 4) + (swaps[i >>> 2] >>> 2);

    const fd = fs.openSync(denseFile, 'r');
    let reflectedBase = 0, nextProgress = performance.now() + 15000;
    let nextSave = performance.now() + (options.checkpointIntervalMs ?? 30000);
    try {
        for (let start = startSlot; start < slots; start += chunkSlots) {
            const count = Math.min(chunkSlots, slots - start);
            readExactly(fd, source.subarray(0, count * DENSE_RECORD_SIZE), DENSE_HEADER_SIZE + start * DENSE_RECORD_SIZE);
            const offsetBytes = start / 2 * width;
            const whiteBlock = compact.memory
                ? compact.memory.subarray(offsetBytes, offsetBytes + count / 2 * width)
                : compact.readBlock(start / chunkSlots);
            for (let i = 0; i < count; i += 2) {
                const slot = start + i, assignment = (slot / 2) % variants;
                if (i === 0 || assignment === 0) {
                    const rank = Math.floor(slot / perRank);
                    unrankSquares(rank, pieces, squares);
                    for (let s = 0; s < pieces; s++) reflected[s] = 31 - squares[pieces - 1 - s];
                    reflectedBase = rankSquares(reflected) * variants;
                }
                const offset = (i / 2) * width;
                const white = width === 1 ? whiteBlock[offset] : whiteBlock.readUIntLE(offset, 3);
                const reflectedAssignment = factor === 1 ? swaps[assignment]
                    : swaps[assignment % swappedValues] * factor
                        + Math.floor(swaps[Math.floor(assignment / swappedValues)] / (swappedValues / factor));
                const black = compact.valueAt(reflectedBase + reflectedAssignment);
                compareRecord(source, i * DENSE_RECORD_SIZE, white, pieces, slot);
                compareRecord(source, (i + 1) * DENSE_RECORD_SIZE, black, pieces, slot + 1);
            }
            const now = performance.now(), done = start + count;
            if (options.onProgress && now >= nextProgress) {
                options.onProgress(`compare ${pieces} pieces | ${done}/${slots} slots | ${(done / slots * 100).toFixed(2)}%`);
                nextProgress = now + 15000;
            }
            if (save && now >= nextSave) {
                save(done);
                nextSave = now + (options.checkpointIntervalMs ?? 30000);
            }
        }
    } finally { fs.closeSync(fd); }
}

function compareRecord(raw, offset, value, pieces, slot) {
    if (value > DTM_UNKNOWN + 1) throw new Error(`Invalid compact tablebase record at ${pieces}:${slot}`);
    const dtm = value > 1 ? value - 2 : 0;
    const code = value === 0 ? STATE_INVALID : value === 1 ? STATE_DRAW : dtm % 2 ? STATE_WIN : STATE_LOSS;
    if (raw[offset] !== code || (raw[offset + 1] | (raw[offset + 2] << 8)) !== dtm)
        throw new Error(`Compact WDL/DTM differs from the verified dense shard at ${pieces}:${slot}`);
}

function verifyEquivalence(denseManifest, compactManifest, options = {}) {
    const dense = readManifest(denseManifest), compact = readManifest(compactManifest);
    const certificate = path.resolve(options.denseReport || path.join(path.dirname(dense.resolved), 'tablebases.verify.json'));
    const bytes = fs.readFileSync(certificate), evidence = JSON.parse(bytes);
    const { maxPieces } = dense.manifest;
    if (evidence.format !== REPORT_FORMAT || evidence.valid !== true || evidence.verification !== undefined
        || evidence.rulesRevision !== RULES_REVISION || evidence.manifest !== path.basename(dense.resolved)
        || evidence.manifestSha256 !== dense.manifestSha256 || evidence.maxPieces !== maxPieces
        || !Array.isArray(evidence.shards) || evidence.shards.length !== maxPieces)
        throw new Error('An exhaustive verification report matching the dense catalog is required');
    if (compact.manifest.maxPieces !== maxPieces || compact.manifest.sourceManifestSha256 !== dense.manifestSha256
        || dense.ordered.length !== maxPieces || compact.ordered.length !== maxPieces)
        throw new Error('The compact catalog does not identify its dense source');
    const sourceReportSha256 = createHash('sha256').update(bytes).digest('hex');
    const cacheMb = Math.max(1, options.cacheMb ?? 256);
    const memoryMb = Math.min(cacheMb, Math.floor(MAX_LENGTH / (1024 ** 2)));
    const checkpoint = options.checkpointFile;
    const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const identity = checkpoint && hash([dense.manifestSha256, compact.manifestSha256, sourceReportSha256,
        sha256FileSync(__filename), sha256FileSync(require.resolve('../tablebase-set.js'))]);
    let resumed = null;
    if (checkpoint && fs.existsSync(checkpoint)) {
        try {
            const { state, sha256 } = JSON.parse(fs.readFileSync(checkpoint, 'utf8')) || {};
            if (state?.identity === identity && sha256 === hash(state) && Number.isInteger(state.index)
                && state.index >= 0 && state.index <= maxPieces && Number.isSafeInteger(state.slot) && state.slot >= 0)
                resumed = state;
        } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    const save = (index, slot) => {
        const state = { identity, index, slot };
        atomicWriteJson(checkpoint, { state, sha256: hash(state) });
        options.onCheckpoint?.(state);
    };
    const evidenceByPiece = new Map(evidence.shards.map(shard => [shard.pieceCount, shard]));
    const shards = [];
    for (let i = 0; i < maxPieces; i++) {
        const source = dense.ordered[i], entry = compact.ordered[i];
        const checked = evidenceByPiece.get(i + 1);
        if (source?.format !== 'dense-v2' || source.pieces !== i + 1
            || entry?.format !== COMPACT_FORMAT || entry.pieces !== i + 1
            || entry.sourceSha256 !== source.sha256 || checked?.format !== source.format
            || checked.file !== source.file || checked.bytes !== source.bytes || checked.sha256 !== source.sha256
            || checked.slots !== denseSlotCount(i + 1) || !validStats(checked, checked.slots)
            || !matchesExpected(checked, source))
            throw new Error(`Missing matching dense verification for the ${i + 1}-piece shard`);
        const denseFile = checkShard(path.dirname(dense.resolved), source);
        const compactFile = checkShard(path.dirname(compact.resolved), entry);
        const provider = CompactTablebaseShard.load(compactFile, { cacheMb, memoryMb });
        try {
            if (resumed && i < resumed.index) options.onProgress?.(`compared shard resumed: ${entry.file}`);
            else {
                const slot = resumed?.index === i && resumed.slot <= provider.header.slots * 2
                    && (resumed.slot % (provider.blockSlots * 2) === 0 || resumed.slot === provider.header.slots * 2)
                    ? resumed.slot : 0;
                options.onProgress?.(`compare ${entry.pieces} pieces | dense → compact`
                    + (slot ? ` | resume slot ${slot}` : ''));
                verifyShard(denseFile, provider, slot, options, checkpoint && (next => save(i, next)));
                if (checkpoint) save(i + 1, 0);
            }
        }
        finally { provider.close(); }
        shards.push({ ...checked, format: entry.format, file: entry.file, bytes: entry.bytes, sha256: entry.sha256 });
    }
    const report = makeReport(compact, shards);
    if (report.positions !== evidence.positions || report.edges !== evidence.edges)
        throw new Error('Invalid totals in the dense verification report');
    return { ...report, verification: { method: 'dense-equivalence-v1',
        sourceManifestSha256: dense.manifestSha256, sourceReportSha256,
        comparedSlots: shards.reduce((sum, shard) => sum + shard.slots, 0) } };
}

function main() {
    const { positionals, values } = parseArgs({ allowPositionals: true,
        options: { 'cache-mb': { type: 'string' }, resume: { type: 'boolean' } } });
    if (positionals.length !== 3)
        throw new Error('Usage: verify-tablebase-equivalence.js <dense-manifest> <compact-manifest> <report> [--cache-mb N] [--resume]');
    const [dense, compact, reportFile] = positionals.map(file => path.resolve(file));
    if (reportFile === dense || reportFile === compact || reportFile === path.join(path.dirname(dense), 'tablebases.verify.json'))
        throw new Error('The output report must not replace a manifest or the source verification report');
    const cacheMb = Number(values['cache-mb'] ?? 256);
    if (!Number.isSafeInteger(cacheMb) || cacheMb < 1) throw new Error('Expected positive --cache-mb');
    const started = performance.now();
    const checkpointFile = values.resume ? reportFile + '.progress.json' : undefined;
    const report = verifyEquivalence(dense, compact, { cacheMb, checkpointFile, onProgress: message => console.error(message) });
    report.seconds = (performance.now() - started) / 1000;
    atomicWriteJson(reportFile, report);
    if (checkpointFile) fs.rmSync(checkpointFile, { force: true });
    console.log(JSON.stringify(report, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
module.exports = { verifyEquivalence };
