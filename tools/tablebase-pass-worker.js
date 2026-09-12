'use strict';

const fs = require('node:fs');
const { workerData } = require('node:worker_threads');
const { readDenseHeader, PagedFileRecords, TablebaseSet } = require('../tablebase-set.js');
const { scanWdlRange, scanDtmRange } = require('./build-tablebase-set.js');

class UpdateWriter {
    constructor(filename) {
        this.fd = fs.openSync(filename, 'w');
        this.buffer = Buffer.allocUnsafe(12 * 8192);
        this.offset = 0;
    }
    push(slot, value) {
        if (this.offset === this.buffer.length) this.flush();
        this.buffer.writeBigUInt64LE(BigInt(slot), this.offset);
        this.buffer.writeUInt32LE(value, this.offset + 8);
        this.offset += 12;
    }
    flush() {
        let written = 0;
        while (written < this.offset)
            written += fs.writeSync(this.fd, this.buffer, written, this.offset - written, null);
        this.offset = 0;
    }
    close() { this.flush(); fs.fsyncSync(this.fd); fs.closeSync(this.fd); }
}

function main() {
    const status = new Int32Array(workerData.statusBuffer);
    let records = null, lower = null, writer = null;
    try {
        const header = readDenseHeader(workerData.filename, true);
        records = new PagedFileRecords(workerData.filename, header, {
            cacheMb: workerData.cacheMb, pageKb: workerData.pageKb });
        lower = TablebaseSet.load(workerData.lowerManifest, {
            mode: 'paged', cacheMb: workerData.cacheMb, pageKb: workerData.pageKb });
        writer = new UpdateWriter(workerData.output);
        const emit = (slot, value) => writer.push(slot, value);
        const progress = (done, total) => Atomics.store(status, status.length / 2 + workerData.id,
            Math.floor(done * 10000 / total));
        const changed = workerData.phase === 'wdl'
            ? scanWdlRange(records, workerData.pieceCount, lower, workerData.start, workerData.end, emit, progress)
            : scanDtmRange(records, workerData.pieceCount, lower, workerData.start, workerData.end, emit, progress);
        progress(1, 1);
        writer.close(); records.close(); lower.close();
        fs.writeFileSync(workerData.result, JSON.stringify({ changed }));
        Atomics.store(status, workerData.id, 1); Atomics.notify(status, workerData.id);
    } catch (error) {
        try { writer?.close(); } catch (_) {}
        try { records?.close(); } catch (_) {}
        try { lower?.close(); } catch (_) {}
        fs.writeFileSync(workerData.result, JSON.stringify({ error: error.stack || String(error) }));
        Atomics.store(status, workerData.id, -1); Atomics.notify(status, workerData.id);
    }
}

main();
