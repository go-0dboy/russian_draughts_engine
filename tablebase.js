'use strict';

const fs = require('node:fs');
const { popcount } = require('./bitboard.js');
const { VALUE_MATE } = require('./types.js');

const MAGIC = 'JSTB0100';
const FORMAT_VERSION = 1;
const HEADER_SIZE = 32;
const RECORD_SIZE = 20;
const REVERSIBLE_PLY_LIMIT = 30;
const RULES_REVISION = 2;
const VALUE_TABLEBASE = VALUE_MATE - 1000;

function hashBoards(b0, b1, b2, b3, side) {
    let hash = (0x811C9DC5 ^ side) >>> 0;
    hash = Math.imul(hash ^ b0, 0x01000193);
    hash = Math.imul(hash ^ b1, 0x01000193);
    hash = Math.imul(hash ^ b2, 0x01000193);
    hash = Math.imul(hash ^ b3, 0x01000193);
    hash ^= hash >>> 16;
    hash = Math.imul(hash, 0x7FEB352D);
    hash ^= hash >>> 15;
    return hash >>> 0;
}

function positionPieceCount(position) {
    if (position.pieceTotal !== undefined) return position.pieceTotal;
    if (position.pieceCount) return position.pieceCount[0] + position.pieceCount[1];
    return popcount((position.b[0] | position.b[1] | position.b[2] | position.b[3]) >>> 0);
}

class TablebaseIndex {
    constructor(data) {
        this.data = data;
        let capacity = 16;
        while (capacity < Math.ceil(data.count / 0.7)) capacity <<= 1;
        this.mask = capacity - 1;
        this.slots = new Int32Array(capacity);
        for (let index = 0; index < data.count; index++) this.insert(index);
    }

    insert(index) {
        const d = this.data;
        let slot = hashBoards(d.b0[index], d.b1[index], d.b2[index], d.b3[index], d.side[index]) & this.mask;
        while (this.slots[slot] !== 0) {
            const stored = this.slots[slot] - 1;
            if (d.b0[stored] === d.b0[index] && d.b1[stored] === d.b1[index]
                && d.b2[stored] === d.b2[index] && d.b3[stored] === d.b3[index]
                && d.side[stored] === d.side[index]) throw new Error(`Duplicate tablebase state ${index}`);
            slot = (slot + 1) & this.mask;
        }
        this.slots[slot] = index + 1;
    }

    get(b0, b1, b2, b3, side) {
        const d = this.data;
        let slot = hashBoards(b0, b1, b2, b3, side) & this.mask;
        while (true) {
            const stored = this.slots[slot];
            if (stored === 0) return -1;
            const index = stored - 1;
            if (d.b0[index] === (b0 >>> 0) && d.b1[index] === (b1 >>> 0)
                && d.b2[index] === (b2 >>> 0) && d.b3[index] === (b3 >>> 0)
                && d.side[index] === side) return index;
            slot = (slot + 1) & this.mask;
        }
    }
}

function parseTablebase(buffer) {
    if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
    if (buffer.length < HEADER_SIZE || buffer.toString('ascii', 0, 8) !== MAGIC)
        throw new Error('Unsupported endgame tablebase');
    const version = buffer.readUInt32LE(8);
    const maxPieces = buffer.readUInt32LE(12);
    const count = buffer.readUInt32LE(16);
    const recordSize = buffer.readUInt32LE(20);
    const reversiblePlyLimit = buffer.readUInt32LE(24);
    const rulesRevision = buffer.readUInt32LE(28);
    if (version !== FORMAT_VERSION || recordSize !== RECORD_SIZE)
        throw new Error(`Unsupported tablebase format v${version}/${recordSize}`);
    if (maxPieces < 1 || maxPieces > 32 || reversiblePlyLimit !== REVERSIBLE_PLY_LIMIT
        || rulesRevision !== RULES_REVISION)
        throw new Error('Invalid tablebase header');
    if (buffer.length !== HEADER_SIZE + count * RECORD_SIZE)
        throw new Error('Truncated or extended tablebase file');
    const data = { version, maxPieces, count, reversiblePlyLimit, rulesRevision,
        b0: new Uint32Array(count), b1: new Uint32Array(count),
        b2: new Uint32Array(count), b3: new Uint32Array(count),
        side: new Uint8Array(count), wdl: new Int8Array(count), dtm: new Uint16Array(count) };
    for (let index = 0, offset = HEADER_SIZE; index < count; index++, offset += RECORD_SIZE) {
        data.b0[index] = buffer.readUInt32LE(offset);
        data.b1[index] = buffer.readUInt32LE(offset + 4);
        data.b2[index] = buffer.readUInt32LE(offset + 8);
        data.b3[index] = buffer.readUInt32LE(offset + 12);
        data.side[index] = buffer[offset + 16];
        data.wdl[index] = buffer.readInt8(offset + 17);
        data.dtm[index] = buffer.readUInt16LE(offset + 18);
        if (data.side[index] > 1 || data.wdl[index] < -1 || data.wdl[index] > 1)
            throw new Error(`Invalid tablebase record ${index}`);
    }
    return data;
}

class EndgameTablebase {
    constructor(data, source = '') {
        this.data = data;
        this.source = source;
        this.maxPieces = data.maxPieces;
        this.index = new TablebaseIndex(data);
    }

    static load(filename) {
        return new EndgameTablebase(parseTablebase(fs.readFileSync(filename)), filename);
    }

    lookup(position) {
        const b = position.b;
        const pieces = positionPieceCount(position);
        if (pieces === 0 || pieces > this.maxPieces) return -1;
        return this.index.get(b[0], b[1], b[2], b[3], position.sideToMove);
    }

    probe(position) {
        const index = this.lookup(position);
        if (index < 0) return null;
        return { wdl: this.data.wdl[index], dtm: this.data.dtm[index],
            pieces: positionPieceCount(position), index };
    }

    scoreAt(index, position, ply = 0) {
        const wdl = this.data.wdl[index];
        const dtm = this.data.dtm[index];
        if (wdl === 0) return 0;
        if (wdl < 0 && dtm === 0) return -VALUE_MATE + ply;
        const remaining = REVERSIBLE_PLY_LIMIT - position.reversiblePly;
        if (dtm > remaining) return null;
        return wdl > 0 ? VALUE_TABLEBASE - dtm : -VALUE_TABLEBASE + dtm;
    }

    probeScore(position, ply = 0) {
        const probe = this.probe(position);
        if (!probe) return null;
        const score = this.scoreAt(probe.index, position, ply);
        return score === null ? null : { ...probe, score };
    }
}

module.exports = { MAGIC, FORMAT_VERSION, HEADER_SIZE, RECORD_SIZE, REVERSIBLE_PLY_LIMIT, RULES_REVISION,
    VALUE_TABLEBASE, hashBoards, positionPieceCount, TablebaseIndex, parseTablebase, EndgameTablebase };
