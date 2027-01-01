'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { deflateRawSync } = require('node:zlib');
const { popcount } = require('../bitboard.js');
const { EndgameTablebase, RULES_REVISION, REVERSIBLE_PLY_LIMIT } = require('../tablebase.js');
const { COMPACT_FORMAT, COMPACT_MAGIC, COMPACT_HEADER_SIZE, STATE_INVALID, STATE_LOSS,
    STATE_DRAW, STATE_WIN, DTM_UNKNOWN, denseSlotCount, encodePosition, reverseBits,
    rankSquares, unrankSquares, DenseTablebaseShard, TablebaseSet,
    parseManifest, sha256FileSync, writeExactly } = require('../tablebase-set.js');

const BLOCK_SLOTS = 65536;

class WideDtmRequired extends Error {}

function packValue(code, dtm) {
    if ((code === STATE_INVALID || code === STATE_DRAW) && dtm === 0)
        return code === STATE_INVALID ? 0 : 1;
    if ((code === STATE_LOSS || code === STATE_WIN) && dtm < DTM_UNKNOWN
        && dtm % 2 === (code === STATE_WIN ? 1 : 0)) return dtm + 2;
    throw new Error(`Invalid WDL/DTM record ${code}/${dtm}`);
}

function writeShard(directory, pieces, width, values, sourceSha256) {
    const file = `endgames-${pieces}.jstb3`;
    const filename = path.join(directory, file);
    const temporary = filename + '.tmp';
    const slots = denseSlotCount(pieces) / 2;
    const blocks = Math.ceil(slots / BLOCK_SLOTS);
    const header = Buffer.alloc(COMPACT_HEADER_SIZE);
    header.write(COMPACT_MAGIC, 0, 8, 'ascii');
    header.writeUInt32LE(3, 8);
    header.writeUInt32LE(pieces, 12);
    header.writeUInt32LE(width, 16);
    header.writeUInt32LE(BLOCK_SLOTS, 20);
    header.writeBigUInt64LE(BigInt(slots), 24);
    header.writeUInt32LE(RULES_REVISION, 32);
    header.writeUInt32LE(REVERSIBLE_PLY_LIMIT, 36);
    let offset = header.length + (blocks + 1) * 8, block = 0, indexed = 0;
    const index = Buffer.allocUnsafe(8192);
    let used = 0;
    const fd = fs.openSync(temporary, 'wx');
    try {
        try {
            function flushIndex() {
                writeExactly(fd, index.subarray(0, used), COMPACT_HEADER_SIZE + indexed);
                indexed += used;
                used = 0;
            }
            function addOffset() {
                index.writeBigUInt64LE(BigInt(offset), used);
                used += 8;
                if (used === index.length) flushIndex();
            }
            for (const raw of values) {
                if (raw.length !== Math.min(BLOCK_SLOTS, slots - block * BLOCK_SLOTS) * width || block >= blocks)
                    throw new Error('Wrong compact block size or count');
                const compressed = deflateRawSync(raw, { level: 6 });
                const payload = compressed.length < raw.length ? compressed : raw;
                addOffset();
                block++;
                writeExactly(fd, payload, offset);
                offset += payload.length;
            }
            if (block !== blocks) throw new Error('Incomplete compact shard');
            addOffset();
            if (used) flushIndex();
            writeExactly(fd, header, 0);
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(temporary, filename);
    } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
    return { format: COMPACT_FORMAT, pieces, file, bytes: offset, sha256: sha256FileSync(filename), sourceSha256 };
}

function packLegacy(filename, directory, hash) {
    const base = EndgameTablebase.load(filename);
    const d = base.data, b = new Uint32Array(4);
    const slots = Array.from({ length: base.maxPieces }, (_, i) => new Uint32Array(denseSlotCount(i + 1) / 2));
    const widths = slots.map(() => 1);
    for (let i = 0; i < d.count; i++) {
        const mirror = base.index.get(reverseBits(d.b2[i]), reverseBits(d.b3[i]),
            reverseBits(d.b0[i]), reverseBits(d.b1[i]), d.side[i] ^ 1);
        if (mirror < 0 || d.wdl[i] !== d.wdl[mirror] || d.dtm[i] !== d.dtm[mirror])
            throw new Error(`Legacy color symmetry mismatch at record ${i}`);
        if (d.side[i] !== 0) continue;
        b[0] = d.b0[i]; b[1] = d.b1[i]; b[2] = d.b2[i]; b[3] = d.b3[i];
        const pieces = popcount(b[0] | b[1] | b[2] | b[3]);
        const code = d.wdl[i] < 0 ? STATE_LOSS : d.wdl[i] > 0 ? STATE_WIN : STATE_DRAW;
        const value = packValue(code, d.dtm[i]);
        if (value > 255) widths[pieces - 1] = 3;
        slots[pieces - 1][encodePosition({ b, sideToMove: 0 }, pieces) / 2] = value;
    }
    return slots.map((records, i) => {
        const width = widths[i];
        function* blocks() {
            for (let start = 0; start < records.length; start += BLOCK_SLOTS) {
                const count = Math.min(BLOCK_SLOTS, records.length - start);
                const raw = Buffer.allocUnsafe(count * width);
                for (let slot = 0; slot < count; slot++)
                    raw.writeUIntLE(records[start + slot], slot * width, width);
                yield raw;
            }
        }
        return writeShard(directory, i + 1, width, blocks(), hash);
    });
}

function packDense(filename, directory, entry, options) {
    const source = DenseTablebaseShard.load(filename, { mode: 'paged', cacheMb: Math.max(1, options.cacheMb ?? 256) });
    try {
        const pieces = source.pieceCount, { records } = source;
        if (pieces !== entry.pieces) throw new Error(`Dense piece count mismatch: ${filename}`);
        const variants = 4 ** pieces, count = source.header.slots / 2;
        const square = new Uint8Array(pieces), reflected = new Uint8Array(pieces);
        // Reversing the order of 2-bit digits rotates the occupied squares.
        // Swap the bits back within each digit, then toggle their color bit.
        const shift = 32 - 2 * pieces, colorMask = 0xAAAAAAAA >>> shift;
        function* blocks(width) {
            const raw = Buffer.allocUnsafe(BLOCK_SLOTS * width);
            let offset = 0;
            let nextProgress = performance.now() + 15000;
            for (let rank = 0; rank < count / variants; rank++) {
                if (options.onProgress && rank % 256 === 0 && performance.now() >= nextProgress) {
                    options.onProgress(`pack ${pieces} pieces | ${(100 * rank * variants / count).toFixed(2)}%`);
                    nextProgress = performance.now() + 15000;
                }
                unrankSquares(rank, pieces, square);
                for (let i = 0; i < pieces; i++) reflected[i] = 31 - square[pieces - 1 - i];
                const mirrorRank = rankSquares(reflected);
                for (let a = 0; a < variants; a++) {
                    const slot = 2 * (rank * variants + a);
                    const reversed = reverseBits(a);
                    const digits = ((reversed & 0x55555555) << 1) | ((reversed >>> 1) & 0x55555555);
                    const assignment = (digits >>> shift) ^ colorMask;
                    const mirror = 2 * (mirrorRank * variants + assignment) + 1;
                    const code = records.getCode(slot), dtm = records.getDtm(slot);
                    if (code !== records.getCode(mirror) || dtm !== records.getDtm(mirror))
                        throw new Error(`Dense color symmetry mismatch at slot ${slot}`);
                    const value = packValue(code, dtm);
                    if (width === 1 && value > 255) throw new WideDtmRequired();
                    raw.writeUIntLE(value, offset, width);
                    offset += width;
                    if (offset === raw.length) { yield raw; offset = 0; }
                }
            }
            if (offset) yield raw.subarray(0, offset);
        }
        if (entry.maxDtm === undefined || entry.maxDtm <= 253) {
            try { return writeShard(directory, pieces, 1, blocks(1), entry.sha256); }
            catch (error) { if (!(error instanceof WideDtmRequired)) throw error; }
        }
        return writeShard(directory, pieces, 3, blocks(3), entry.sha256);
    } finally { source.close(); }
}

function packSet(source, directory, options = {}) {
    source = path.resolve(source);
    directory = path.resolve(directory);
    const manifest = parseManifest(JSON.parse(fs.readFileSync(source, 'utf8')), source);
    const checked = TablebaseSet.load(source, { verify: true, mode: 'paged', cacheMb: options.cacheMb });
    checked.close();
    const coverage = new Set();
    for (const shard of manifest.shards)
        for (let pieces = shard.minPieces || shard.pieces; pieces <= (shard.maxPieces || shard.pieces); pieces++)
            coverage.add(pieces);
    if (coverage.size !== manifest.maxPieces) throw new Error('Incomplete source catalog');
    fs.mkdirSync(directory);
    const shards = [];
    for (const entry of manifest.shards) {
        const filename = path.resolve(path.dirname(source), entry.file);
        if (entry.format === 'legacy-v1') {
            if ((entry.minPieces || 1) !== 1) throw new Error('Legacy entry must start at one piece');
            const legacy = packLegacy(filename, directory, entry.sha256);
            if (legacy.length !== entry.maxPieces) throw new Error('Legacy piece count mismatch');
            shards.push(...legacy);
        } else if (entry.format === 'dense-v2') {
            options.onProgress?.(`pack ${entry.pieces} pieces`);
            shards.push(packDense(filename, directory, entry, options));
        }
        else throw new Error(`Unexpected source shard format ${entry.format}`);
    }
    const result = path.join(directory, 'tablebases.json');
    fs.writeFileSync(result, JSON.stringify({ ...manifest, sourceManifestSha256: sha256FileSync(source), shards },
        null, 2) + '\n', { flag: 'wx' });
    return { manifest: result, bytes: shards.reduce((total, shard) => total + shard.bytes, 0), shards };
}

if (require.main === module) {
    try {
        const [, , source, directory] = process.argv;
        if (!source || !directory) throw new Error('Usage: pack-tablebases.js <manifest> <new-directory>');
        console.log(JSON.stringify(packSet(source, directory), null, 2));
    } catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { packSet };
