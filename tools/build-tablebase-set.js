'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { BitBoard, SQUARE_BB, popcount, WHITE_PROMOTION_BB,
    BLACK_PROMOTION_BB } = require('../bitboard.js');
const { MoveList, generateAllMoves, applyMove, undoMove } = require('../movegen.js');
const { EndgameTablebase, RULES_REVISION } = require('../tablebase.js');
const {
    DENSE_HEADER_SIZE, DENSE_RECORD_SIZE, DENSE_STATUS_WORK, DENSE_STATUS_READY,
    STATE_INVALID, STATE_UNKNOWN, STATE_LOSS, STATE_DRAW, STATE_WIN, DTM_UNKNOWN,
    denseSlotCount, decodeSlot, encodePosition, readDenseHeader, writeDenseHeader,
    PagedFileRecords, DenseTablebaseShard, TablebaseSet, sha256FileSync,
} = require('../tablebase-set.js');

const BUILDER_ID = 'dense-retrograde-v3';

function parseArgs(argv) {
    const options = { maxPieces: 4, output: 'tablebases/legacy-storage/endgames-large',
        base: 'tablebases/legacy-storage/endgames-3.jstb', cacheMb: 512, pageKb: 1024,
        workers: 1, resume: true, force: false };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (key === '--max-pieces') options.maxPieces = Number(argv[++i]);
        else if (key === '--output') options.output = argv[++i];
        else if (key === '--base') options.base = argv[++i];
        else if (key === '--cache-mb') options.cacheMb = Number(argv[++i]);
        else if (key === '--page-kb') options.pageKb = Number(argv[++i]);
        else if (key === '--workers') options.workers = Number(argv[++i]);
        else if (key === '--force') options.force = true;
        else if (key === '--no-resume') options.resume = false;
        else if (key === '--estimate-only') options.estimateOnly = true;
        else if (key === '--ignore-disk-space') options.ignoreDiskSpace = true;
        else throw new Error(`Unknown argument: ${key}`);
    }
    if (!Number.isInteger(options.maxPieces) || options.maxPieces < 4)
        throw new RangeError('--max-pieces must be an integer >= 4');
    if (!(options.cacheMb >= 1) || !(options.pageKb >= 4)
        || !Number.isInteger(options.workers) || options.workers < 1 || options.workers > 64)
        throw new RangeError('Invalid cache/page/workers value');
    options.output = path.resolve(options.output); options.base = path.resolve(options.base);
    return options;
}

function estimateDenseSet(maxPieces) {
    const shards = [];
    for (let pieces = 4; pieces <= maxPieces; pieces++) {
        const slots = denseSlotCount(pieces), bytes = DENSE_HEADER_SIZE + slots * DENSE_RECORD_SIZE;
        const parallelWorkingBytes = bytes + slots * 12;
        shards.push({ pieces, slots, bytes, gib: bytes / (1024 ** 3),
            parallelWorkingBytes, parallelWorkingGib: parallelWorkingBytes / (1024 ** 3) });
    }
    return { maxPieces, shards, totalBytes: shards.reduce((sum, shard) => sum + shard.bytes, 0) };
}

function assertDiskSpace(filename, pieceCount, workers) {
    const directory = path.dirname(filename); fs.mkdirSync(directory, { recursive: true });
    if (!fs.statfsSync) return;
    const slots = denseSlotCount(pieceCount), outputBytes = DENSE_HEADER_SIZE + slots * DENSE_RECORD_SIZE;
    const allocated = fs.existsSync(filename) ? Number(fs.statSync(filename).blocks || 0) * 512 : 0;
    const additional = Math.max(0, outputBytes - allocated) + (workers > 1 ? slots * 12 : 0);
    const stats = fs.statfsSync(directory), available = Number(stats.bavail) * Number(stats.bsize);
    if (available < additional * 1.05)
        throw new Error(`Not enough free disk for ${pieceCount}-piece shard: need approximately ${Math.ceil(additional / (1024 ** 3))} GiB, have ${(available / (1024 ** 3)).toFixed(1)} GiB`);
}

function enumerateCombinationRanks(pieceCount, visitor) {
    const squares = new Uint8Array(pieceCount);
    const total = denseSlotCount(pieceCount) / (4 ** pieceCount) / 2;
    for (let rank = 0; rank < total; rank++) visitor(rank, decodeSlot(rank * (4 ** pieceCount) * 2,
        pieceCount, squares).squares);
}

function boardsFromAssignment(board, squares, assignment) {
    const b = board.b; b.fill(0);
    let value = assignment;
    for (let i = 0; i < squares.length; i++) {
        const type = value & 3; value = Math.floor(value / 4);
        b[type] = (b[type] | SQUARE_BB[squares[i]]) >>> 0;
    }
}

function assignmentIsValid(board) {
    return (board.b[0] & WHITE_PROMOTION_BB) === 0 && (board.b[2] & BLACK_PROMOTION_BB) === 0;
}

function setBoardFromSlot(board, slot, pieceCount, squares) {
    const decoded = decodeSlot(slot, pieceCount, squares);
    boardsFromAssignment(board, squares, decoded.assignment);
    return decoded.side;
}

function createWorkFile(filename, pieceCount) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const slots = denseSlotCount(pieceCount), fd = fs.openSync(filename, 'w+');
    try {
        fs.ftruncateSync(fd, DENSE_HEADER_SIZE + slots * DENSE_RECORD_SIZE);
        writeDenseHeader(fd, { pieceCount, slots, positions: 0, status: DENSE_STATUS_WORK });
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return readDenseHeader(filename, true);
}

function writeCheckpoint(filename, state) {
    writeJsonAtomic(filename + '.checkpoint.json', state);
}

function writeJsonAtomic(filename, value) {
    const temporary = filename + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(temporary, filename);
}

function readCheckpoint(filename) {
    try { return JSON.parse(fs.readFileSync(filename + '.checkpoint.json', 'utf8')); }
    catch (_) { return null; }
}

function cleanupPassFiles(filename) {
    const directory = path.dirname(filename), prefix = path.basename(filename) + '.pass-';
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory))
        if (entry.startsWith(prefix) && (entry.endsWith('.updates') || entry.endsWith('.json')))
            fs.unlinkSync(path.join(directory, entry));
    try { fs.unlinkSync(filename + '.checkpoint.json.tmp'); } catch (_) {}
}

function initialize(store, pieceCount, options) {
    const board = new BitBoard(), list = new MoveList(), variants = 4 ** pieceCount;
    let positions = 0, edges = 0, terminals = 0, visitedSlots = 0;
    enumerateCombinationRanks(pieceCount, (rank, squares) => {
        for (let assignment = 0; assignment < variants; assignment++) {
            boardsFromAssignment(board, squares, assignment);
            if (!assignmentIsValid(board)) { visitedSlots += 2; continue; }
            for (let side = 0; side < 2; side++) {
                const slot = ((rank * variants + assignment) * 2) + side;
                generateAllMoves(board, side, list); edges += list.count; positions++;
                if (list.count === 0) { store.set(slot, STATE_LOSS, 0); terminals++; }
                else store.set(slot, STATE_UNKNOWN, DTM_UNKNOWN);
                visitedSlots++;
            }
        }
        if (options.progress && visitedSlots % 1048576 < variants * 2)
            options.progress({ phase: 'initialize', visited: visitedSlots, total: store.header.slots, positions, edges });
    });
    store.flush();
    return { positions, edges, terminals };
}

function childRecord(board, side, list, move, pieceCount, store, lower, scratch) {
    applyMove(board, list.lo[move], list.hi[move], side, 0);
    const pieces = popcount((board.b[0] | board.b[1] | board.b[2] | board.b[3]) >>> 0);
    let result;
    if (pieces === pieceCount) {
        board.sideToMove = side ^ 1;
        const slot = encodePosition(board, pieceCount, scratch);
        result = { code: store.getCode(slot), dtm: store.getDtm(slot) };
    } else {
        board.sideToMove = side ^ 1; board.reversiblePly = 0; board.pieceTotal = pieces;
        const probe = lower && lower.probe(board);
        if (!probe) { undoMove(board, 0); throw new Error(`Missing ${pieces}-piece child tablebase`); }
        result = { code: probe.wdl > 0 ? STATE_WIN : probe.wdl < 0 ? STATE_LOSS : STATE_DRAW,
            dtm: probe.dtm };
    }
    undoMove(board, 0);
    return result;
}

function scanWdlRange(store, pieceCount, lower, start, end, emit, progress) {
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount),
        scratch = new Uint8Array(pieceCount);
    let changed = 0;
    for (let slot = start; slot < end; slot++) {
        if (progress && (slot - start & 0xFFFF) === 0) progress(slot - start, end - start);
        if (store.getCode(slot) !== STATE_UNKNOWN) continue;
        const side = setBoardFromSlot(board, slot, pieceCount, squares);
        generateAllMoves(board, side, list);
        let hasLoss = false, allWin = true;
        for (let move = 0; move < list.count; move++) {
            const child = childRecord(board, side, list, move, pieceCount, store, lower, scratch);
            if (child.code === STATE_LOSS) { hasLoss = true; break; }
            if (child.code !== STATE_WIN) allWin = false;
        }
        if (hasLoss) { emit(slot, STATE_WIN); changed++; }
        else if (allWin) { emit(slot, STATE_LOSS); changed++; }
    }
    return changed;
}

function scanDtmRange(store, pieceCount, lower, start, end, emit, progress) {
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount),
        scratch = new Uint8Array(pieceCount);
    let changed = 0;
    for (let slot = start; slot < end; slot++) {
        if (progress && (slot - start & 0xFFFF) === 0) progress(slot - start, end - start);
        const code = store.getCode(slot), current = store.getDtm(slot);
        if (code === STATE_INVALID || code === STATE_DRAW || code === STATE_LOSS && current === 0) continue;
        const side = setBoardFromSlot(board, slot, pieceCount, squares);
        generateAllMoves(board, side, list);
        if (code === STATE_WIN) {
            let best = DTM_UNKNOWN;
            for (let move = 0; move < list.count; move++) {
                const child = childRecord(board, side, list, move, pieceCount, store, lower, scratch);
                if (child.code === STATE_LOSS && child.dtm !== DTM_UNKNOWN)
                    best = Math.min(best, child.dtm + 1);
            }
            if (best < current) { emit(slot, best); changed++; }
        } else if (code === STATE_LOSS) {
            let worst = 0, ready = true;
            for (let move = 0; move < list.count; move++) {
                const child = childRecord(board, side, list, move, pieceCount, store, lower, scratch);
                if (child.code !== STATE_WIN || child.dtm === DTM_UNKNOWN) { ready = false; break; }
                worst = Math.max(worst, child.dtm + 1);
            }
            if (ready && worst < current) { emit(slot, worst); changed++; }
        }
    }
    return changed;
}

function applyUpdateFile(store, filename, phase) {
    const fd = fs.openSync(filename, 'r'), size = fs.statSync(filename).size;
    if (size % 12 !== 0) { fs.closeSync(fd); throw new Error(`Invalid worker update file: ${filename}`); }
    const recordsPerBuffer = 87381, buffer = Buffer.allocUnsafe(recordsPerBuffer * 12);
    try {
        let position = 0;
        while (position < size) {
            const length = Math.min(buffer.length, size - position);
            let offset = 0;
            while (offset < length) {
                const count = fs.readSync(fd, buffer, offset, length - offset, position + offset);
                if (!count) throw new Error(`Truncated worker update file: ${filename}`);
                offset += count;
            }
            for (let record = 0; record < length; record += 12) {
                const slot = Number(buffer.readBigUInt64LE(record)), value = buffer.readUInt32LE(record + 8);
                if (phase === 'wdl') store.setCode(slot, value); else store.setDtm(slot, value);
            }
            position += length;
        }
    } finally { fs.closeSync(fd); }
}

function runParallelPass(store, pieceCount, lowerManifest, phase, options) {
    if (!lowerManifest) throw new Error('Parallel tablebase passes require a lower tablebase manifest');
    store.flush();
    const workers = Math.min(options.workers, store.header.slots), totalCacheMb = options.cacheMb || 512,
        statusBuffer = new SharedArrayBuffer(workers * 8),
        status = new Int32Array(statusBuffer), running = [], prefix = `${options.filename}.pass-${phase}-${process.pid}`;
    for (let id = 0; id < workers; id++) {
        const start = Math.floor(store.header.slots * id / workers),
            end = Math.floor(store.header.slots * (id + 1) / workers), output = `${prefix}-${id}.updates`,
            result = `${prefix}-${id}.json`;
        for (const file of [output, result]) try { fs.unlinkSync(file); } catch (_) {}
        const worker = new Worker(path.join(__dirname, 'tablebase-pass-worker.js'), { workerData: {
            id, statusBuffer, filename: options.filename, lowerManifest, pieceCount, phase,
            start, end, output, result,
            cacheMb: Math.max(8, Math.floor(totalCacheMb / (workers * 2))),
            pageKb: options.pageKb,
        }});
        running.push({ worker, output, result });
    }
    let lastProgress = performance.now();
    while (true) {
        const pending = Array.from({ length: workers }, (_, id) => id)
            .filter(id => Atomics.load(status, id) === 0);
        if (!pending.length) break;
        Atomics.wait(status, pending[0], 0, 1000);
        if (performance.now() - lastProgress >= 5000) {
            let total = 0;
            for (let id = 0; id < workers; id++) total += Atomics.load(status, workers + id);
            options.progress?.({ phase: `${phase}-scan`, percent: total / workers / 100 });
            lastProgress = performance.now();
        }
    }
    let changed = 0;
    for (let id = 0; id < workers; id++) {
        const item = running[id], state = Atomics.load(status, id);
        let result;
        try { result = JSON.parse(fs.readFileSync(item.result, 'utf8')); }
        catch (_) { result = { error: `worker ${id} did not write a result` }; }
        if (state < 0 || result.error) throw new Error(result.error || `tablebase worker ${id} failed`);
        applyUpdateFile(store, item.output, phase); changed += result.changed;
        for (const file of [item.output, item.result]) try { fs.unlinkSync(file); } catch (_) {}
    }
    store.flush();
    return changed;
}

function solveWdlParallel(store, pieceCount, lower, startPass, options) {
    let pass = startPass;
    while (true) {
        const changed = runParallelPass(store, pieceCount, options.lowerManifest, 'wdl', options);
        pass++; options.progress?.({ phase: 'wdl', pass, changed });
        writeCheckpoint(options.filename, { format: 'js-russian-draughts-tablebase-checkpoint-v2',
            builder: BUILDER_ID, dependencySha256: options.dependencySha256 || '',
            pieceCount, phase: 'wdl', pass, ...options.initial });
        if (changed === 0) break;
    }
    for (let slot = 0; slot < store.header.slots; slot++)
        if (store.getCode(slot) === STATE_UNKNOWN) store.set(slot, STATE_DRAW, 0);
    store.flush();
    return pass;
}

function solveDtmParallel(store, pieceCount, lower, startPass, options) {
    let pass = startPass;
    while (true) {
        const changed = runParallelPass(store, pieceCount, options.lowerManifest, 'dtm', options);
        pass++; options.progress?.({ phase: 'dtm', pass, changed });
        writeCheckpoint(options.filename, { format: 'js-russian-draughts-tablebase-checkpoint-v2',
            builder: BUILDER_ID, dependencySha256: options.dependencySha256 || '',
            pieceCount, phase: 'dtm', pass, ...options.initial, wdlPasses: options.wdlPasses || 0 });
        if (changed === 0) break;
        if (pass > 65534) throw new Error('DTM exceeds Uint16 capacity');
    }
    for (let slot = 0; slot < store.header.slots; slot++) {
        const code = store.getCode(slot);
        if (code >= STATE_LOSS && code !== STATE_DRAW && store.getDtm(slot) === DTM_UNKNOWN)
            throw new Error(`Unresolved DTM at slot ${slot}`);
    }
    return pass;
}

function solveWdl(store, pieceCount, lower, startPass, options) {
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount),
        scratch = new Uint8Array(pieceCount);
    let pass = startPass;
    while (true) {
        let changed = 0;
        for (let slot = 0; slot < store.header.slots; slot++) {
            if (store.getCode(slot) !== STATE_UNKNOWN) continue;
            const side = setBoardFromSlot(board, slot, pieceCount, squares);
            generateAllMoves(board, side, list);
            let hasLoss = false, allWin = true;
            for (let move = 0; move < list.count; move++) {
                const child = childRecord(board, side, list, move, pieceCount, store, lower, scratch);
                if (child.code === STATE_LOSS) { hasLoss = true; break; }
                if (child.code !== STATE_WIN) allWin = false;
            }
            if (hasLoss) { store.setCode(slot, STATE_WIN); changed++; }
            else if (allWin) { store.setCode(slot, STATE_LOSS); changed++; }
        }
        pass++; store.flush();
        options.progress?.({ phase: 'wdl', pass, changed });
        writeCheckpoint(options.filename, { format: 'js-russian-draughts-tablebase-checkpoint-v2',
            builder: BUILDER_ID, dependencySha256: options.dependencySha256 || '',
            pieceCount, phase: 'wdl', pass, ...options.initial });
        if (changed === 0) break;
    }
    for (let slot = 0; slot < store.header.slots; slot++)
        if (store.getCode(slot) === STATE_UNKNOWN) store.set(slot, STATE_DRAW, 0);
    store.flush();
    return pass;
}

function solveDtm(store, pieceCount, lower, startPass, options) {
    const board = new BitBoard(), list = new MoveList(), squares = new Uint8Array(pieceCount),
        scratch = new Uint8Array(pieceCount);
    let pass = startPass;
    while (true) {
        let changed = 0;
        for (let slot = 0; slot < store.header.slots; slot++) {
            const code = store.getCode(slot), current = store.getDtm(slot);
            if (code === STATE_INVALID || code === STATE_DRAW || code === STATE_LOSS && current === 0) continue;
            const side = setBoardFromSlot(board, slot, pieceCount, squares);
            generateAllMoves(board, side, list);
            if (code === STATE_WIN) {
                let best = DTM_UNKNOWN;
                for (let move = 0; move < list.count; move++) {
                    const child = childRecord(board, side, list, move, pieceCount, store, lower, scratch);
                    if (child.code === STATE_LOSS && child.dtm !== DTM_UNKNOWN)
                        best = Math.min(best, child.dtm + 1);
                }
                if (best < current) { store.setDtm(slot, best); changed++; }
            } else if (code === STATE_LOSS) {
                let worst = 0, ready = true;
                for (let move = 0; move < list.count; move++) {
                    const child = childRecord(board, side, list, move, pieceCount, store, lower, scratch);
                    if (child.code !== STATE_WIN || child.dtm === DTM_UNKNOWN) { ready = false; break; }
                    worst = Math.max(worst, child.dtm + 1);
                }
                if (ready && worst < current) { store.setDtm(slot, worst); changed++; }
            }
        }
        pass++; store.flush();
        options.progress?.({ phase: 'dtm', pass, changed });
        writeCheckpoint(options.filename, { format: 'js-russian-draughts-tablebase-checkpoint-v2',
            builder: BUILDER_ID, dependencySha256: options.dependencySha256 || '',
            pieceCount, phase: 'dtm', pass, ...options.initial, wdlPasses: options.wdlPasses || 0 });
        if (changed === 0) break;
        if (pass > 65534) throw new Error('DTM exceeds Uint16 capacity');
    }
    for (let slot = 0; slot < store.header.slots; slot++) {
        const code = store.getCode(slot);
        if (code >= STATE_LOSS && code !== STATE_DRAW && store.getDtm(slot) === DTM_UNKNOWN)
            throw new Error(`Unresolved DTM at slot ${slot}`);
    }
    return pass;
}

function collectStats(store) {
    let positions = 0, wins = 0, draws = 0, losses = 0, maxDtm = 0;
    for (let slot = 0; slot < store.header.slots; slot++) {
        const code = store.getCode(slot);
        if (code < STATE_LOSS) continue;
        positions++;
        if (code === STATE_WIN) wins++; else if (code === STATE_LOSS) losses++; else draws++;
        maxDtm = Math.max(maxDtm, store.getDtm(slot));
    }
    return { positions, wins, draws, losses, maxDtm };
}

function finalizeHeader(store, stats) {
    store.flush();
    writeDenseHeader(store.fd, { pieceCount: store.header.pieceCount, slots: store.header.slots,
        positions: stats.positions, status: DENSE_STATUS_READY,
        // Convergence counts belong to metadata. Keeping them out of the
        // binary makes the shard identical for single-worker and parallel runs.
        wdlPasses: 0, dtmPasses: 0 });
    fs.fsyncSync(store.fd);
}

function buildDenseShard(pieceCount, filename, lower, options = {}) {
    cleanupPassFiles(filename);
    const checkpoint = options.resume && !options.force ? readCheckpoint(filename) : null;
    const dependencySha256 = options.dependencySha256 || '';
    if (checkpoint && (checkpoint.builder !== BUILDER_ID
        || (checkpoint.dependencySha256 || '') !== dependencySha256))
        throw new Error(`Checkpoint dependencies do not match; use --force: ${filename}`);
    let header;
    if (!options.force && fs.existsSync(filename)) {
        try {
            header = readDenseHeader(filename, true);
            if (header.pieceCount !== pieceCount) throw new Error('piece count mismatch');
            if (header.status === DENSE_STATUS_READY) {
                const meta = readMeta(filename);
                if (!meta || meta.builder !== BUILDER_ID
                    || (meta.dependencySha256 || '') !== dependencySha256
                    || meta.sha256 !== sha256FileSync(filename))
                    throw new Error(`Completed shard failed SHA-256 validation: ${filename}`);
                return meta;
            }
        } catch (error) {
            if (checkpoint || header?.status === DENSE_STATUS_READY) throw error;
            header = null;
        }
    }
    if (!options.ignoreDiskSpace) assertDiskSpace(filename, pieceCount, options.workers || 1);
    if (!checkpoint || !header) header = createWorkFile(filename, pieceCount);
    const mainCacheMb = options.workers > 1
        ? Math.max(8, Math.floor((options.cacheMb || 512) / (options.workers + 1)))
        : options.cacheMb || 512;
    const store = new PagedFileRecords(filename, header, { writable: true,
        cacheMb: mainCacheMb, pageKb: options.pageKb || 1024 });
    const started = performance.now();
    try {
        let initial = checkpoint && checkpoint.pieceCount === pieceCount ? {
            positions: checkpoint.positions, edges: checkpoint.edges, terminals: checkpoint.terminals } : null;
        let phase = checkpoint?.phase, wdlPasses = checkpoint?.phase === 'wdl' ? checkpoint.pass : 0,
            dtmPasses = checkpoint?.phase === 'dtm' ? checkpoint.pass : 0;
        if (!initial) {
            initial = initialize(store, pieceCount, options); phase = 'wdl';
            writeCheckpoint(filename, { format: 'js-russian-draughts-tablebase-checkpoint-v2',
                builder: BUILDER_ID, dependencySha256,
                pieceCount, phase, pass: 0, ...initial });
        }
        const common = { ...options, filename, initial };
        if (phase === 'wdl') {
            wdlPasses = options.workers > 1
                ? solveWdlParallel(store, pieceCount, lower, wdlPasses, common)
                : solveWdl(store, pieceCount, lower, wdlPasses, common);
            phase = 'dtm'; dtmPasses = 0;
            writeCheckpoint(filename, { format: 'js-russian-draughts-tablebase-checkpoint-v2',
                builder: BUILDER_ID, dependencySha256,
                pieceCount, phase, pass: 0, ...initial, wdlPasses });
        } else wdlPasses = checkpoint.wdlPasses || header.wdlPasses;
        common.wdlPasses = wdlPasses;
        dtmPasses = options.workers > 1
            ? solveDtmParallel(store, pieceCount, lower, dtmPasses, common)
            : solveDtm(store, pieceCount, lower, dtmPasses, common);
        const stats = collectStats(store);
        finalizeHeader(store, stats);
        store.close();
        const meta = { format: 'js-russian-draughts-dense-tablebase-meta-v2',
            builder: BUILDER_ID, rulesRevision: RULES_REVISION, dependencySha256,
            file: path.basename(filename), pieceCount, slots: header.slots,
            bytes: fs.statSync(filename).size, sha256: sha256FileSync(filename),
            seconds: (performance.now() - started) / 1000, edges: initial.edges,
            terminals: initial.terminals, wdlPasses, dtmPasses, ...stats };
        writeJsonAtomic(filename + '.json', meta);
        try { fs.unlinkSync(filename + '.checkpoint.json'); } catch (_) {}
        return meta;
    } catch (error) {
        try { store.close(); } catch (_) {}
        throw error;
    }
}

function readMeta(filename) {
    try { return JSON.parse(fs.readFileSync(filename + '.json', 'utf8')); }
    catch (_) { return null; }
}

function legacyEntry(filename) {
    const tablebase = EndgameTablebase.load(filename), buffer = fs.readFileSync(filename);
    return { format: 'legacy-v1', rulesRevision: RULES_REVISION,
        file: filename, minPieces: 1, maxPieces: tablebase.maxPieces,
        bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
        positions: tablebase.data.count };
}

function writeManifest(outputDir, baseEntry, denseEntries) {
    const entries = [baseEntry, ...denseEntries].map(entry => ({ ...entry,
        file: path.relative(outputDir, entry.file).split(path.sep).join('/') }));
    const maxPieces = Math.max(...entries.map(entry => entry.maxPieces || entry.pieceCount));
    const manifest = { format: 'js-russian-draughts-tablebase-set-v2', version: 2,
        rules: 'russian-draughts', rulesRevision: RULES_REVISION,
        reversiblePlyLimit: 30, maxPieces, shards: entries };
    const filename = path.join(outputDir, 'tablebases.json');
    writeJsonAtomic(filename, manifest);
    return { filename, manifest };
}

function main() {
    const options = parseArgs(process.argv.slice(2));
    if (options.estimateOnly) { console.log(JSON.stringify(estimateDenseSet(options.maxPieces), null, 2)); return; }
    fs.mkdirSync(options.output, { recursive: true });
    if (!fs.existsSync(options.base)) throw new Error(`Base tablebase not found: ${options.base}`);
    const baseEntry = legacyEntry(options.base), tablebases = new TablebaseSet(options.base)
        .add(EndgameTablebase.load(options.base), 1, baseEntry.maxPieces);
    if (options.maxPieces <= baseEntry.maxPieces) throw new Error('Requested maximum is already covered by --base');
    const denseEntries = [];
    const dependencyHashes = [baseEntry.sha256];
    const progress = info => {
        if (info.phase === 'initialize') console.log(`initialize ${info.visited}/${info.total}`);
        else if (info.phase.endsWith('-scan')) console.log(`${info.phase}: ${info.percent.toFixed(1)}%`);
        else console.log(`${info.phase} pass ${info.pass}: ${info.changed} changed`);
    };
    for (let pieces = baseEntry.maxPieces + 1; pieces <= options.maxPieces; pieces++) {
        const filename = path.join(options.output, `endgames-${pieces}.jstb2`);
        console.log(`Building exact ${pieces}-piece shard: ${filename}`);
        const lowerManifest = writeManifest(options.output, baseEntry, denseEntries).filename;
        const dependencySha256 = crypto.createHash('sha256').update(dependencyHashes.join('\n')).digest('hex');
        const meta = buildDenseShard(pieces, filename, tablebases,
            { ...options, lowerManifest, dependencySha256, progress });
        denseEntries.push({ ...meta, format: 'dense-v2', file: filename, pieces });
        dependencyHashes.push(meta.sha256);
        if (options.workers === 1) tablebases.add(DenseTablebaseShard.load(filename, { mode: 'paged',
            cacheMb: options.cacheMb, pageKb: options.pageKb }), pieces, pieces);
        const written = writeManifest(options.output, baseEntry, denseEntries);
        console.log(JSON.stringify({ manifest: written.filename, shard: meta }, null, 2));
    }
    tablebases.close();
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { BUILDER_ID, parseArgs, enumerateCombinationRanks, boardsFromAssignment, assignmentIsValid,
    setBoardFromSlot, createWorkFile, initialize, childRecord, solveWdl, solveDtm,
    scanWdlRange, scanDtmRange, applyUpdateFile, runParallelPass,
    solveWdlParallel, solveDtmParallel, collectStats, cleanupPassFiles, writeJsonAtomic,
    assertDiskSpace, buildDenseShard,
    writeManifest, legacyEntry, estimateDenseSet };
