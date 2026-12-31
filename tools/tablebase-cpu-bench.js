'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
    createWorkFile, initialize, legacyEntry, writeManifest, runParallelPass,
} = require('./build-tablebase-set.js');
const {
    DENSE_HEADER_SIZE, DENSE_RECORD_SIZE, DTM_UNKNOWN, STATE_LOSS, STATE_WIN,
    PagedFileRecords, readDenseHeader, sha256FileSync,
} = require('../tablebase-set.js');

// The first WDL and DTM passes use independent frozen snapshots. All counts
// including one worker use the production parallel path for equal scan work.
function main(source, baseFile, output) {
    if (!source || !baseFile || !output) {
        throw new Error('Usage: node tools/tablebase-cpu-bench.js <verified-4-piece-shard> <lower-jstb> <new-output-directory>');
    }
    const header = readDenseHeader(source);
    assert.equal(header.pieceCount, 4);
    fs.mkdirSync(output);
    const cacheMb = 1024, pageKb = 1024;
    const cache = { cacheMb, pageKb, writable: true };
    const lowerManifest = writeManifest(output, legacyEntry(path.resolve(baseFile)), []).filename;
    const wdl = path.join(output, 'seed-wdl.jstb2');
    const dtm = path.join(output, 'seed-dtm.jstb2');
    const wdlHeader = createWorkFile(wdl, 4);
    const initStart = performance.now();
    const seedStore = new PagedFileRecords(wdl, wdlHeader, cache);
    const initialized = initialize(seedStore, 4, {});
    seedStore.close();
    const initializeMs = performance.now() - initStart;

    const solved = fs.readFileSync(source);
    const records = solved.subarray(DENSE_HEADER_SIZE);
    for (let offset = 0; offset < records.length; offset += DENSE_RECORD_SIZE) {
        const code = records[offset], distance = records.readUInt16LE(offset + 1);
        if (code === STATE_WIN || (code === STATE_LOSS && distance !== 0)) {
            records.writeUInt16LE(DTM_UNKNOWN, offset + 1);
        }
    }
    createWorkFile(dtm, 4);
    const fd = fs.openSync(dtm, 'r+');
    try {
        assert.equal(fs.writeSync(fd, records, 0, records.length, DENSE_HEADER_SIZE), records.length);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }

    const measurements = [], references = new Map();
    const filename = path.join(output, 'pass.jstb2');
    for (const [phase, seed] of [['wdl', wdl], ['dtm', dtm]]) {
        const seedSha256 = sha256FileSync(seed);
        for (const order of [[1, 4, 8], [4, 8, 1], [8, 1, 4]]) {
            for (const workers of order) {
                fs.copyFileSync(seed, filename);
                const store = new PagedFileRecords(filename, readDenseHeader(filename, true), {
                    ...cache, cacheMb: Math.floor(cacheMb / (workers + 1)),
                });
                const updateMethod = phase === 'wdl' ? 'setCode' : 'setDtm';
                const update = store[updateMethod];
                let firstUpdateAt;
                store[updateMethod] = function (slot, value) {
                    firstUpdateAt ??= performance.now();
                    update.call(this, slot, value);
                };
                const started = performance.now();
                const changed = runParallelPass(store, 4, lowerManifest, phase, {
                    workers, cacheMb, pageKb, filename,
                });
                const stopped = performance.now();
                store.close();
                assert(changed > 0 && firstUpdateAt !== undefined);
                const sha256 = sha256FileSync(filename);
                const reference = references.get(phase);
                if (reference) assert.deepEqual({ changed, sha256 }, reference);
                else references.set(phase, { changed, sha256 });
                const measurement = { phase, workers, changed, sha256, seedSha256, wallMs: stopped - started,
                    scanAndReadMs: firstUpdateAt - started, applyAndFlushMs: stopped - firstUpdateAt };
                measurements.push(measurement);
                console.log(JSON.stringify(measurement));
            }
        }
    }
    const summary = { node: process.version, cpu: os.cpus()[0]?.model, affinity: os.availableParallelism(),
        sourceSha256: sha256FileSync(source), initialized, initializeMs, cacheMb, pageKb, measurements };
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
}

if (require.main === module) main(...process.argv.slice(2));
