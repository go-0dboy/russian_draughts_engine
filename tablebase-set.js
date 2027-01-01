'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');
const { inflateRawSync } = require('node:zlib');
const { popcount, lsb } = require('./bitboard.js');
const { EndgameTablebase, REVERSIBLE_PLY_LIMIT, scoreWdl,
    RULES_REVISION, positionPieceCount } = require('./tablebase.js');

const DENSE_MAGIC = 'JSTBD201';
const DENSE_VERSION = 2;
const DENSE_HEADER_SIZE = 64;
const DENSE_RECORD_SIZE = 3;
const DENSE_STATUS_WORK = 0;
const DENSE_STATUS_READY = 1;

const STATE_INVALID = 0;
const STATE_UNKNOWN = 1;
const STATE_LOSS = 2;
const STATE_DRAW = 3;
const STATE_WIN = 4;
const DTM_UNKNOWN = 0xFFFF;
const COMPACT_MAGIC = 'JSTBC301';
const COMPACT_FORMAT = 'compact-v3';
const COMPACT_HEADER_SIZE = 64;

function readExactly(fd, buffer, position) {
    let offset = 0;
    while (offset < buffer.length) {
        const count = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
        if (count === 0) throw new Error('Unexpected end of tablebase file');
        offset += count;
    }
}

function writeExactly(fd, buffer, position) {
    let offset = 0;
    while (offset < buffer.length) {
        const count = fs.writeSync(fd, buffer, offset, buffer.length - offset, position + offset);
        if (count === 0) throw new Error('Unable to write tablebase file');
        offset += count;
    }
}

const BINOMIAL = (() => {
    const rows = Array.from({ length: 33 }, () => new Float64Array(33));
    for (let n = 0; n <= 32; n++) {
        rows[n][0] = rows[n][n] = 1;
        for (let k = 1; k < n; k++) rows[n][k] = rows[n - 1][k - 1] + rows[n - 1][k];
    }
    return rows;
})();

function choose(n, k) { return k < 0 || k > n ? 0 : BINOMIAL[n][k]; }
function typeVariants(pieceCount) { return 4 ** pieceCount; }
function denseSlotCount(pieceCount) {
    const slots = choose(32, pieceCount) * typeVariants(pieceCount) * 2;
    if (!Number.isSafeInteger(slots)) throw new RangeError(`Dense tablebase index exceeds Number.MAX_SAFE_INTEGER for ${pieceCount} pieces`);
    return slots;
}

function rankSquares(squares, count = squares.length) {
    let rank = 0, previous = -1;
    for (let i = 0; i < count; i++) {
        const square = squares[i];
        for (let candidate = previous + 1; candidate < square; candidate++)
            rank += choose(31 - candidate, count - i - 1);
        previous = square;
    }
    return rank;
}

function unrankSquares(rank, count, output = new Uint8Array(count)) {
    let previous = -1;
    for (let i = 0; i < count; i++) {
        for (let square = previous + 1; square < 32; square++) {
            const block = choose(31 - square, count - i - 1);
            if (rank < block) { output[i] = square; previous = square; break; }
            rank -= block;
        }
    }
    return output;
}

function slotFromParts(combinationRank, assignment, side, pieceCount) {
    return ((combinationRank * typeVariants(pieceCount) + assignment) * 2) + side;
}

function decodeSlot(slot, pieceCount, squares = new Uint8Array(pieceCount)) {
    const side = slot % 2;
    const state = Math.floor(slot / 2), variants = typeVariants(pieceCount);
    const assignment = state % variants, combinationRank = Math.floor(state / variants);
    unrankSquares(combinationRank, pieceCount, squares);
    return { side, assignment, combinationRank, squares };
}

function encodePosition(position, expectedPieces = positionPieceCount(position), scratch = new Uint8Array(expectedPieces)) {
    let occupied = (position.b[0] | position.b[1] | position.b[2] | position.b[3]) >>> 0;
    if (popcount(occupied) !== expectedPieces) return -1;
    let assignment = 0, index = 0;
    while (occupied !== 0) {
        const square = lsb(occupied), squareBB = (1 << square) >>> 0;
        occupied = (occupied & (occupied - 1)) >>> 0;
        scratch[index] = square;
        let type = 0;
        if (position.b[1] & squareBB) type = 1;
        else if (position.b[2] & squareBB) type = 2;
        else if (position.b[3] & squareBB) type = 3;
        assignment += type * (4 ** index);
        index++;
    }
    return slotFromParts(rankSquares(scratch, expectedPieces), assignment, position.sideToMove, expectedPieces);
}

function reverseBits(value) {
    value = ((value & 0x55555555) << 1) | ((value >>> 1) & 0x55555555);
    value = ((value & 0x33333333) << 2) | ((value >>> 2) & 0x33333333);
    value = ((value & 0x0F0F0F0F) << 4) | ((value >>> 4) & 0x0F0F0F0F);
    value = ((value & 0x00FF00FF) << 8) | ((value >>> 8) & 0x00FF00FF);
    return ((value << 16) | (value >>> 16)) >>> 0;
}

function codeToWdl(code) {
    return code === STATE_WIN ? 1 : code === STATE_LOSS ? -1 : code === STATE_DRAW ? 0 : null;
}

function wdlToCode(wdl) { return wdl > 0 ? STATE_WIN : wdl < 0 ? STATE_LOSS : STATE_DRAW; }

function readDenseHeader(filename, allowWork = false) {
    const fd = fs.openSync(filename, 'r'), buffer = Buffer.alloc(DENSE_HEADER_SIZE);
    try {
        readExactly(fd, buffer, 0);
        if (buffer.toString('ascii', 0, 8) !== DENSE_MAGIC) throw new Error(`Unsupported dense tablebase: ${filename}`);
    } finally { fs.closeSync(fd); }
    const header = {
        version: buffer.readUInt32LE(8), pieceCount: buffer.readUInt32LE(12),
        recordSize: buffer.readUInt32LE(16), reversiblePlyLimit: buffer.readUInt32LE(20),
        slots: Number(buffer.readBigUInt64LE(24)), positions: Number(buffer.readBigUInt64LE(32)),
        status: buffer.readUInt32LE(40), wdlPasses: buffer.readUInt32LE(48),
        rulesRevision: buffer.readUInt32LE(44),
        dtmPasses: buffer.readUInt32LE(52),
    };
    if (header.version !== DENSE_VERSION || header.recordSize !== DENSE_RECORD_SIZE
        || header.reversiblePlyLimit !== REVERSIBLE_PLY_LIMIT || header.rulesRevision !== RULES_REVISION
        || header.pieceCount < 1
        || !Number.isSafeInteger(header.slots) || header.slots !== denseSlotCount(header.pieceCount))
        throw new Error(`Invalid dense tablebase header: ${filename}`);
    if (!allowWork && header.status !== DENSE_STATUS_READY) throw new Error(`Tablebase shard is not complete: ${filename}`);
    const expectedBytes = DENSE_HEADER_SIZE + header.slots * DENSE_RECORD_SIZE;
    if (fs.statSync(filename).size !== expectedBytes) throw new Error(`Invalid dense tablebase length: ${filename}`);
    return header;
}

function writeDenseHeader(fd, header) {
    const buffer = Buffer.alloc(DENSE_HEADER_SIZE);
    buffer.write(DENSE_MAGIC, 0, 8, 'ascii');
    buffer.writeUInt32LE(DENSE_VERSION, 8);
    buffer.writeUInt32LE(header.pieceCount, 12);
    buffer.writeUInt32LE(DENSE_RECORD_SIZE, 16);
    buffer.writeUInt32LE(REVERSIBLE_PLY_LIMIT, 20);
    buffer.writeBigUInt64LE(BigInt(header.slots), 24);
    buffer.writeBigUInt64LE(BigInt(header.positions || 0), 32);
    buffer.writeUInt32LE(header.status || DENSE_STATUS_WORK, 40);
    buffer.writeUInt32LE(RULES_REVISION, 44);
    buffer.writeUInt32LE(header.wdlPasses || 0, 48);
    buffer.writeUInt32LE(header.dtmPasses || 0, 52);
    writeExactly(fd, buffer, 0);
}

class MemoryRecords {
    constructor(filename, header) {
        const fd = fs.openSync(filename, 'r');
        this.buffer = Buffer.allocUnsafe(header.slots * DENSE_RECORD_SIZE);
        try { readExactly(fd, this.buffer, DENSE_HEADER_SIZE); }
        finally { fs.closeSync(fd); }
    }
    getCode(slot) { return this.buffer[slot * DENSE_RECORD_SIZE]; }
    getDtm(slot) { return this.buffer.readUInt16LE(slot * DENSE_RECORD_SIZE + 1); }
    close() {}
}

class PagedFileRecords {
    constructor(filename, header, options = {}) {
        this.filename = filename;
        this.header = header;
        this.writable = options.writable === true;
        this.fd = fs.openSync(filename, this.writable ? 'r+' : 'r');
        this.recordsPerPage = Math.max(1, Math.floor(((options.pageKb || 1024) * 1024) / DENSE_RECORD_SIZE));
        const cacheBytes = Math.max(1, options.cacheMb || 64) * 1024 * 1024;
        this.maxPages = Math.max(1, Math.floor(cacheBytes / (this.recordsPerPage * DENSE_RECORD_SIZE)));
        this.totalPages = Math.ceil(header.slots / this.recordsPerPage);
        this.cacheAll = this.maxPages >= this.totalPages;
        this.pages = new Map();
        this.pageArray = this.cacheAll ? new Array(this.totalPages) : null;
        this.lastIndex = -1;
        this.lastPage = null;
        this.closed = false;
    }
    _flush(page) {
        if (!page.dirty) return;
        writeExactly(this.fd, page.buffer, DENSE_HEADER_SIZE + page.startSlot * DENSE_RECORD_SIZE);
        page.dirty = false;
    }
    _page(slot) {
        const pageIndex = Math.floor(slot / this.recordsPerPage);
        if (pageIndex === this.lastIndex) return this.lastPage;
        let page = this.cacheAll ? this.pageArray[pageIndex] : this.pages.get(pageIndex);
        if (page) {
            if (!this.cacheAll) { this.pages.delete(pageIndex); this.pages.set(pageIndex, page); }
        } else {
            const startSlot = pageIndex * this.recordsPerPage;
            const count = Math.min(this.recordsPerPage, this.header.slots - startSlot);
            const buffer = Buffer.allocUnsafe(count * DENSE_RECORD_SIZE);
            readExactly(this.fd, buffer, DENSE_HEADER_SIZE + startSlot * DENSE_RECORD_SIZE);
            page = { startSlot, buffer, dirty: false };
            if (this.cacheAll) this.pageArray[pageIndex] = page;
            else this.pages.set(pageIndex, page);
            if (!this.cacheAll && this.pages.size > this.maxPages) {
                const oldest = this.pages.keys().next().value, evicted = this.pages.get(oldest);
                this._flush(evicted); this.pages.delete(oldest);
            }
        }
        this.lastIndex = pageIndex; this.lastPage = page;
        return page;
    }
    _offset(slot, page) { return (slot - page.startSlot) * DENSE_RECORD_SIZE; }
    getCode(slot) { const page = this._page(slot); return page.buffer[this._offset(slot, page)]; }
    getDtm(slot) { const page = this._page(slot); return page.buffer.readUInt16LE(this._offset(slot, page) + 1); }
    set(slot, code, dtm = DTM_UNKNOWN) {
        if (!this.writable) throw new Error('Tablebase records are read-only');
        const page = this._page(slot), offset = this._offset(slot, page);
        page.buffer[offset] = code; page.buffer.writeUInt16LE(dtm, offset + 1); page.dirty = true;
    }
    setCode(slot, code) {
        if (!this.writable) throw new Error('Tablebase records are read-only');
        const page = this._page(slot), offset = this._offset(slot, page);
        page.buffer[offset] = code; page.dirty = true;
    }
    setDtm(slot, dtm) {
        if (!this.writable) throw new Error('Tablebase records are read-only');
        const page = this._page(slot), offset = this._offset(slot, page);
        page.buffer.writeUInt16LE(dtm, offset + 1); page.dirty = true;
    }
    flush() {
        if (this.cacheAll) { for (const page of this.pageArray) if (page) this._flush(page); }
        else for (const page of this.pages.values()) this._flush(page);
        if (this.writable) fs.fsyncSync(this.fd);
    }
    close() {
        if (this.closed) return;
        this.flush(); fs.closeSync(this.fd); this.pages.clear();
        if (this.pageArray) this.pageArray.fill(null);
        this.lastPage = null; this.closed = true;
    }
}

class DenseTablebaseShard {
    constructor(filename, header, records) {
        this.source = filename;
        this.header = header;
        this.pieceCount = header.pieceCount;
        this.maxPieces = header.pieceCount;
        this.records = records;
        this.scratch = new Uint8Array(this.pieceCount);
    }
    static load(filename, options = {}) {
        const header = readDenseHeader(filename), bytes = header.slots * DENSE_RECORD_SIZE;
        const memoryLimit = Math.max(0, options.memoryMb ?? 64) * 1024 * 1024;
        const records = options.mode === 'paged' || options.mode !== 'memory' && bytes > memoryLimit
            ? new PagedFileRecords(filename, header, options)
            : new MemoryRecords(filename, header);
        return new DenseTablebaseShard(filename, header, records);
    }
    lookup(position) {
        if (positionPieceCount(position) !== this.pieceCount) return -1;
        const slot = encodePosition(position, this.pieceCount, this.scratch);
        return slot >= 0 && this.records.getCode(slot) >= STATE_LOSS ? slot : -1;
    }
    probe(position) {
        const index = this.lookup(position);
        if (index < 0) return null;
        return { wdl: codeToWdl(this.records.getCode(index)), dtm: this.records.getDtm(index),
            pieces: this.pieceCount, index };
    }
    probeScore(position, ply = 0) {
        const probe = this.probe(position);
        if (!probe) return null;
        const score = scoreWdl(probe.wdl, probe.dtm, position, ply);
        return score === null ? null : { ...probe, score };
    }
    close() { this.records.close(); }
}

class CompactTablebaseShard extends DenseTablebaseShard {
    constructor(filename, options) {
        const fd = fs.openSync(filename, 'r');
        try {
            const bytes = fs.fstatSync(fd).size;
            const header = Buffer.alloc(COMPACT_HEADER_SIZE);
            readExactly(fd, header, 0);
            const pieceCount = header.readUInt32LE(12);
            const width = header.readUInt32LE(16);
            const blockSlots = header.readUInt32LE(20);
            const slots = Number(header.readBigUInt64LE(24));
            const blocks = Math.ceil(slots / blockSlots);
            if (header.toString('ascii', 0, 8) !== COMPACT_MAGIC || header.readUInt32LE(8) !== 3
                || pieceCount < 1 || pieceCount > 32 || slots !== denseSlotCount(pieceCount) / 2
                || ![1, 3].includes(width) || blockSlots !== 65536
                || header.readUInt32LE(32) !== RULES_REVISION
                || header.readUInt32LE(36) !== REVERSIBLE_PLY_LIMIT)
                throw new Error(`Invalid compact tablebase header: ${filename}`);
            const indexBytes = (blocks + 1) * 8;
            if (COMPACT_HEADER_SIZE + indexBytes > bytes) throw new Error('Truncated compact tablebase index');
            const keepIndex = indexBytes <= Math.min(16, (options.cacheMb ?? 64) / 4) * 1024 ** 2;
            const offsets = keepIndex ? new Float64Array(blocks + 1) : null;
            const index = Buffer.allocUnsafe(Math.min(64 * 1024, indexBytes));
            let previous = 0;
            for (let first = 0; first <= blocks; first += index.length / 8) {
                const length = Math.min(index.length, (blocks + 1 - first) * 8);
                readExactly(fd, index.subarray(0, length), COMPACT_HEADER_SIZE + first * 8);
                for (let offset = 0; offset < length; offset += 8) {
                    const block = first + offset / 8;
                    const value = Number(index.readBigUInt64LE(offset));
                    const rawLength = Math.min(blockSlots, slots - (block - 1) * blockSlots) * width;
                    if (!Number.isSafeInteger(value) || value > bytes
                        || (block === 0 ? value !== COMPACT_HEADER_SIZE + indexBytes
                            : value <= previous || value - previous > rawLength))
                        throw new Error('Invalid compact tablebase block offsets');
                    if (offsets) offsets[block] = value;
                    previous = value;
                }
            }
            if (previous !== bytes) throw new Error('Invalid compact tablebase length');
            super(filename, { pieceCount, slots }, null);
            this.fd = fd;
            this.offsets = offsets;
            this.offsetPair = offsets ? null : Buffer.allocUnsafe(16);
            this.width = width;
            this.blockSlots = blockSlots;
            this.rotated = { b: new Uint32Array(4), sideToMove: 0 };
            this.cache = new Map();
            this.lastIndex = -1;
            this.lastBlock = null;
            this.maxPages = Math.max(1, Math.floor((options.cacheMb ?? 64) * 1024 ** 2 / (blockSlots * width)));
            const memoryLimit = (options.memoryMb ?? 64) * 1024 ** 2;
            if (options.mode === 'memory' || options.mode !== 'paged' && slots * width <= memoryLimit) {
                this.memory = Buffer.allocUnsafe(slots * width);
                for (let block = 0; block < blocks; block++)
                    this.readBlock(block).copy(this.memory, block * blockSlots * width);
                fs.closeSync(fd);
                this.fd = null;
            }
        } catch (error) {
            fs.closeSync(fd);
            throw error;
        }
    }
    static load(filename, options = {}) { return new CompactTablebaseShard(filename, options); }
    readBlock(block) {
        let start, end;
        if (this.offsets) {
            start = this.offsets[block];
            end = this.offsets[block + 1];
        } else {
            readExactly(this.fd, this.offsetPair, COMPACT_HEADER_SIZE + block * 8);
            start = Number(this.offsetPair.readBigUInt64LE(0));
            end = Number(this.offsetPair.readBigUInt64LE(8));
        }
        const length = end - start;
        const expected = Math.min(this.blockSlots, this.header.slots - block * this.blockSlots) * this.width;
        const data = Buffer.allocUnsafe(length);
        readExactly(this.fd, data, start);
        if (length === expected) return data;
        const decoded = inflateRawSync(data, { maxOutputLength: expected });
        if (decoded.length !== expected) throw new Error('Invalid compact tablebase decoded block length');
        return decoded;
    }
    valueAt(index) {
        let data = this.memory, slot = index;
        if (!data) {
            const block = Math.floor(index / this.blockSlots);
            slot = index - block * this.blockSlots;
            if (this.lastIndex === block) data = this.lastBlock;
            else {
                data = this.cache.get(block);
                if (data) this.cache.delete(block);
                else data = this.readBlock(block);
                this.cache.set(block, data);
                if (this.cache.size > this.maxPages) this.cache.delete(this.cache.keys().next().value);
                this.lastIndex = block;
                this.lastBlock = data;
            }
        }
        const value = this.width === 1 ? data[slot] : data.readUIntLE(slot * 3, 3);
        if (value > DTM_UNKNOWN + 1) throw new Error('Invalid compact tablebase record');
        return value;
    }
    positionSlot(position) {
        if (positionPieceCount(position) !== this.pieceCount) return -1;
        if (position.sideToMove === 1) {
            const { b } = position;
            const rotated = this.rotated.b;
            rotated[0] = reverseBits(b[2]); rotated[1] = reverseBits(b[3]);
            rotated[2] = reverseBits(b[0]); rotated[3] = reverseBits(b[1]);
            position = this.rotated;
        }
        const index = encodePosition(position, this.pieceCount, this.scratch);
        return index < 0 ? -1 : index / 2;
    }
    lookup(position) {
        const index = this.positionSlot(position);
        return index >= 0 && this.valueAt(index) !== 0 ? index : -1;
    }
    probe(position) {
        const index = this.positionSlot(position);
        if (index < 0) return null;
        const value = this.valueAt(index);
        if (!value) return null;
        const dtm = value > 1 ? value - 2 : 0;
        return { wdl: value === 1 ? 0 : dtm % 2 ? 1 : -1, dtm, pieces: this.pieceCount, index };
    }
    close() {
        if (this.fd !== null) fs.closeSync(this.fd);
        this.fd = null;
        this.cache.clear();
        this.lastBlock = null;
        this.lastIndex = -1;
    }
}

function isUrl(value) { return /^https?:\/\//i.test(value); }
function sha256FileSync(filename) {
    const hash = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
    try { let read; while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read)); }
    finally { fs.closeSync(fd); }
    return hash.digest('hex');
}

async function sha256File(filename) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256'), input = fs.createReadStream(filename);
        input.on('data', chunk => hash.update(chunk)); input.on('error', reject);
        input.on('end', () => resolve(hash.digest('hex')));
    });
}

async function downloadFile(url, destination, expectedSha256 = '', expectedBytes = 0) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (fs.existsSync(destination)
        && (!expectedBytes || fs.statSync(destination).size === expectedBytes)
        && (!expectedSha256 || await sha256File(destination) === expectedSha256)) return destination;
    const temporary = `${destination}.part`;
    let offset = fs.existsSync(temporary) ? fs.statSync(temporary).size : 0;
    if (expectedBytes && offset > expectedBytes) { fs.unlinkSync(temporary); offset = 0; }
    if (offset && expectedBytes && offset === expectedBytes) {
        if (!expectedSha256 || await sha256File(temporary) === expectedSha256) {
            fs.renameSync(temporary, destination);
            return destination;
        }
        fs.unlinkSync(temporary); offset = 0;
    }
    const response = await fetch(url, offset ? { headers: { Range: `bytes=${offset}-` } } : undefined);
    if (!response.ok || !response.body) throw new Error(`Cannot download ${url}: HTTP ${response.status}`);
    const append = offset > 0 && response.status === 206;
    if (append) {
        const match = /^bytes\s+(\d+)-/i.exec(response.headers.get('content-range') || '');
        if (!match || Number(match[1]) !== offset) throw new Error(`Invalid Content-Range for ${url}`);
    }
    if (offset > 0 && !append) offset = 0;
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temporary, { flags: append ? 'a' : 'w' }));
    const receivedBytes = fs.statSync(temporary).size;
    if (expectedBytes && receivedBytes < expectedBytes)
        throw new Error(`Incomplete download for ${url}: ${receivedBytes}/${expectedBytes} bytes`);
    if (expectedBytes && receivedBytes > expectedBytes) {
        fs.unlinkSync(temporary);
        throw new Error(`Oversized download for ${url}: ${receivedBytes}/${expectedBytes} bytes`);
    }
    if (expectedSha256 && await sha256File(temporary) !== expectedSha256) {
        fs.unlinkSync(temporary);
        throw new Error(`SHA-256 mismatch for ${url}`);
    }
    fs.renameSync(temporary, destination);
    return destination;
}

function parseManifest(data, source) {
    if (!data || data.format !== 'js-russian-draughts-tablebase-set-v2' || data.version !== 2
        || data.rules !== 'russian-draughts' || data.reversiblePlyLimit !== REVERSIBLE_PLY_LIMIT
        || data.rulesRevision !== RULES_REVISION
        || !Number.isInteger(data.maxPieces) || data.maxPieces < 1 || !Array.isArray(data.shards))
        throw new Error(`Unsupported tablebase manifest: ${source}`);
    const coverage = new Set();
    for (const shard of data.shards) {
        const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
        if (!['legacy-v1', 'dense-v2', COMPACT_FORMAT].includes(shard.format) || typeof shard.file !== 'string'
            || !/^[a-f0-9]{64}$/i.test(shard.sha256 || '') || !Number.isInteger(min)
            || !Number.isInteger(max) || min < 1 || max < min || max > data.maxPieces
            || !Number.isSafeInteger(shard.bytes) || shard.bytes <= 0
            || (shard.format === COMPACT_FORMAT && (min !== max || min !== shard.pieces)))
            throw new Error(`Invalid tablebase shard in manifest: ${source}`);
        for (let pieces = min; pieces <= max; pieces++) {
            if (coverage.has(pieces)) throw new Error(`Overlapping ${pieces}-piece shards in ${source}`);
            coverage.add(pieces);
        }
    }
    return data;
}

function loadProvider(entry, filename, options) {
    if (entry.format === 'legacy-v1') return EndgameTablebase.load(filename);
    if (entry.format === 'dense-v2') return DenseTablebaseShard.load(filename, options);
    const provider = CompactTablebaseShard.load(filename, options);
    if (provider.pieceCount === entry.pieces) return provider;
    provider.close();
    throw new Error(`Compact tablebase piece count mismatch: ${filename}`);
}

class TablebaseSet {
    constructor(source = '') {
        this.source = source;
        this.providers = new Map();
        this.owned = new Set();
        this.maxPieces = 0;
        this.manifest = null;
    }
    add(provider, minPieces = provider.pieceCount || 1, maxPieces = provider.maxPieces) {
        for (let pieces = minPieces; pieces <= maxPieces; pieces++) this.providers.set(pieces, provider);
        this.maxPieces = Math.max(this.maxPieces, maxPieces);
        this.owned.add(provider);
        return this;
    }
    static load(source, options = {}) {
        const resolved = path.resolve(source), prefixBuffer = Buffer.allocUnsafe(8), prefixFd = fs.openSync(resolved, 'r');
        try { readExactly(prefixFd, prefixBuffer, 0); } finally { fs.closeSync(prefixFd); }
        const prefix = prefixBuffer.toString('ascii');
        if (prefix === DENSE_MAGIC) return new TablebaseSet(resolved).add(DenseTablebaseShard.load(resolved, options));
        if (prefix === COMPACT_MAGIC) return new TablebaseSet(resolved).add(CompactTablebaseShard.load(resolved, options));
        if (prefix === 'JSTB0100') return new TablebaseSet(resolved).add(EndgameTablebase.load(resolved), 1,
            readLegacyMaxPieces(resolved));
        const manifest = parseManifest(JSON.parse(fs.readFileSync(resolved, 'utf8')), resolved);
        const result = new TablebaseSet(resolved); result.manifest = manifest;
        const selectedMax = Math.min(manifest.maxPieces, options.maxPieces || manifest.maxPieces);
        const selectedShards = manifest.shards.filter(shard => (shard.minPieces || shard.pieces) <= selectedMax);
        const denseCount = Math.max(1, selectedShards.filter(shard => shard.format !== 'legacy-v1').length);
        const shardOptions = { ...options,
            cacheMb: Math.max(1, Math.floor((options.cacheMb ?? 64) / denseCount)),
            memoryMb: Math.max(0, Math.floor((options.memoryMb ?? 64) / denseCount)) };
        try {
            for (const shard of selectedShards) {
                const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
                if (min > selectedMax) continue;
                const filename = path.resolve(path.dirname(resolved), shard.file);
                if (fs.statSync(filename).size !== shard.bytes)
                    throw new Error(`Size mismatch for ${filename}`);
                if (options.verify && shard.sha256 && sha256FileSync(filename) !== shard.sha256)
                    throw new Error(`SHA-256 mismatch for ${filename}`);
                const provider = loadProvider(shard, filename, shardOptions);
                result.add(provider, min, Math.min(max, selectedMax));
            }
        } catch (error) { result.close(); throw error; }
        return result;
    }
    static async open(source, options = {}) {
        if (!isUrl(source)) return TablebaseSet.load(source, options);
        const response = await fetch(source);
        if (!response.ok) throw new Error(`Cannot download tablebase manifest ${source}: HTTP ${response.status}`);
        const manifestBytes = Buffer.from(await response.arrayBuffer());
        if (options.manifestSha256
            && crypto.createHash('sha256').update(manifestBytes).digest('hex') !== options.manifestSha256)
            throw new Error(`SHA-256 mismatch for tablebase manifest ${source}`);
        const manifest = parseManifest(JSON.parse(manifestBytes.toString('utf8')), source), result = new TablebaseSet(source);
        result.manifest = manifest;
        const cacheDir = path.resolve(options.cacheDir || '.tablebase-cache');
        const selectedMax = Math.min(manifest.maxPieces, options.maxPieces || manifest.maxPieces);
        const selected = options.pieces ? new Set(options.pieces.map(Number)) : null;
        const cachedShards = [];
        const selectedShards = manifest.shards.filter(shard => {
            const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
            for (let pieces = min; pieces <= Math.min(max, selectedMax); pieces++)
                if (!selected || selected.has(pieces)) return true;
            return false;
        });
        const denseCount = Math.max(1, selectedShards.filter(shard => shard.format !== 'legacy-v1').length);
        const shardOptions = { ...options,
            cacheMb: Math.max(1, Math.floor((options.cacheMb ?? 64) / denseCount)),
            memoryMb: Math.max(0, Math.floor((options.memoryMb ?? 64) / denseCount)) };
        try {
            for (const shard of selectedShards) {
                const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
                const remote = new URL(shard.url || shard.file, response.url || source).href;
                const safeName = `${(shard.sha256 || 'unverified').slice(0, 16)}-${path.basename(shard.file)}`;
                const filename = await downloadFile(remote, path.join(cacheDir, safeName),
                    shard.sha256 || '', shard.bytes || 0);
                const provider = loadProvider(shard, filename, shardOptions);
                result.add(provider, min, Math.min(max, selectedMax));
                cachedShards.push({ ...shard, file: safeName, url: remote,
                    minPieces: min, maxPieces: Math.min(max, selectedMax) });
            }
        } catch (error) { result.close(); throw error; }
        const localManifest = { ...manifest, maxPieces: result.maxPieces, shards: cachedShards };
        const catalogName = `catalog-${crypto.createHash('sha256').update(source).digest('hex').slice(0, 16)}.json`;
        const catalogFile = path.join(cacheDir, catalogName);
        const temporaryCatalog = `${catalogFile}.${process.pid}.tmp`;
        fs.writeFileSync(temporaryCatalog, JSON.stringify(localManifest, null, 2) + '\n');
        fs.renameSync(temporaryCatalog, catalogFile);
        result.source = catalogFile; result.manifest = localManifest;
        return result;
    }
    probe(position) {
        const provider = this.providers.get(positionPieceCount(position));
        return provider ? provider.probe(position) : null;
    }
    probeScore(position, ply = 0) {
        const provider = this.providers.get(positionPieceCount(position));
        if (!provider) return null;
        if (provider.probeScore) return provider.probeScore(position, ply);
        const probe = provider.probe(position);
        if (!probe) return null;
        const score = scoreWdl(probe.wdl, probe.dtm, position, ply);
        return score === null ? null : { ...probe, score };
    }
    close() { for (const provider of this.owned) if (provider.close) provider.close(); this.owned.clear(); }
}

function readLegacyMaxPieces(filename) {
    const buffer = Buffer.allocUnsafe(16), fd = fs.openSync(filename, 'r');
    try { fs.readSync(fd, buffer, 0, buffer.length, 0); } finally { fs.closeSync(fd); }
    return buffer.readUInt32LE(12);
}

module.exports = {
    DENSE_MAGIC, DENSE_VERSION, DENSE_HEADER_SIZE, DENSE_RECORD_SIZE,
    DENSE_STATUS_WORK, DENSE_STATUS_READY, STATE_INVALID, STATE_UNKNOWN,
    STATE_LOSS, STATE_DRAW, STATE_WIN, DTM_UNKNOWN, choose, denseSlotCount,
    rankSquares, unrankSquares, slotFromParts, decodeSlot, encodePosition,
    codeToWdl, wdlToCode, scoreWdl, readDenseHeader, writeDenseHeader,
    COMPACT_MAGIC, COMPACT_FORMAT, COMPACT_HEADER_SIZE, reverseBits, readExactly, writeExactly,
    MemoryRecords, PagedFileRecords, DenseTablebaseShard, CompactTablebaseShard, TablebaseSet,
    isUrl, sha256FileSync, sha256File, downloadFile, parseManifest,
};
