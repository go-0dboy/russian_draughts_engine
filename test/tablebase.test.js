'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('../engine.js');
const { parsePosition } = require('../notation.js');
const { Searcher, toTT, fromTT } = require('../search.js');
const { move64ToString } = require('../movegen.js');
const { verifyTablebase } = require('../tools/verify-tablebase.js');
const { buildTablebase, encodeTablebase } = require('../tools/build-tablebase.js');
const { EndgameTablebase, parseTablebase, VALUE_TABLEBASE } = require('../tablebase.js');
const { TablebaseSet, denseSlotCount, rankSquares, unrankSquares,
    sha256FileSync } = require('../tablebase-set.js');
const { buildDenseShard, parseArgs: parseLargeArgs,
    estimateDenseSet } = require('../tools/build-tablebase-set.js');
const { verifySet, verifySetParallel } = require('../tools/verify-tablebase-set.js');
const { verifyEquivalence } = require('../tools/verify-tablebase-equivalence.js');
const { packSet } = require('../tools/pack-tablebases.js');
const { plan } = require('../tools/tablebase-resources.js');

const filename = path.join(__dirname, '..', 'tablebases', 'endgames-compact', 'tablebases.json');

test('retrograde builder is deterministic on the one-piece state space', () => {
    const first = buildTablebase(1), second = buildTablebase(1);
    const a = encodeTablebase(first.data), b = encodeTablebase(second.data);
    assert.ok(a.equals(b));
    assert.deepEqual(verifyTablebase(parseTablebase(a)), { maxPieces: 1, positions: 240,
        edges: 658, wins: 120, draws: 0, losses: 120, maxDtm: 1 });
});

test('bundled compact tablebase matches the exhaustive verification report', () => {
    const catalog = JSON.parse(fs.readFileSync(filename, 'utf8'));
    const report = require('../tablebases/endgames-compact/tablebases.verify.json');
    assert.equal(report.manifestSha256, sha256FileSync(filename));
    assert.equal(report.maxPieces, 4);
    assert.equal(report.positions, 14722180);
    assert.equal(report.edges, 97047626);
    assert.deepEqual(catalog.shards.map(shard => shard.sha256), report.shards.map(shard => shard.sha256));
    TablebaseSet.load(filename, { verify: true }).close();
});

test('tablebase probes wins, losses and theoretical draws', () => {
    const tablebase = TablebaseSet.load(filename, { maxPieces: 3 });
    const { wdl, dtm, pieces } = tablebase.probe(parsePosition('W:Wc3:Bb4'));
    assert.deepEqual({ wdl, dtm, pieces }, { wdl: 1, dtm: 1, pieces: 2 });
    assert.equal(tablebase.probe(parsePosition('W:WKc3:BKa7')).wdl, 0);
    assert.equal(tablebase.probe(parsePosition('B:Wc3:B')).wdl, -1);
    assert.equal(tablebase.probe(parsePosition('W:Wc3,e3:Bb4,d6')), null);
    tablebase.close();
});

test('search uses tablebase and respects the 15-move safety bound', () => {
    const tablebase = TablebaseSet.load(filename);
    const position = parsePosition('W:Wc3:Bb4');
    assert.ok(tablebase.probeScore(position).score > 0);
    position.reversiblePly = 30;
    assert.equal(tablebase.probeScore(position), null);
    position.reversiblePly = 0;
    const result = new Searcher(1, undefined, { tablebase }).search(position, { depth: 1 });
    assert.equal(move64ToString(result.moveLo, result.moveHi), 'c3xa5');
    assert.equal(result.score, 99999);
    assert.ok(result.tbHits > 0);
    tablebase.close();
});

test('tablebase distance includes the search path and is relative to the TT node when stored', () => {
    const compact = TablebaseSet.load(filename);
    try {
        const legacy = new EndgameTablebase(buildTablebase(2).data);
        const win = parsePosition('W:Wc3:Bb4');
        const loss = parsePosition('B:Wc3:Ba5');
        for (const tablebase of [compact, legacy]) {
            for (const [position, expectedWdl] of [[win, 1], [loss, -1]]) {
                const local = tablebase.probeScore(position);
                assert.equal(local.wdl, expectedWdl);
                assert.ok(local.dtm > 0);
                assert.equal(local.score, expectedWdl * (VALUE_TABLEBASE - local.dtm));
                const searched = tablebase.probeScore(position, 7);
                assert.equal(searched.score, local.score - expectedWdl * 7);
                assert.equal(toTT(searched.score, 7), local.score);
                assert.equal(fromTT(toTT(searched.score, 7), 11), local.score - expectedWdl * 11);
            }
        }
    } finally { compact.close(); }
});

test('search prefers the shortest tabular win and longest defense', async () => {
    const engine = new Engine({ book: false, evalFile: false, tablebaseFile: filename, hashMb: 2 });
    try {
        for (const [fen, best, expected] of [
            ['W:Wf4,g3,Kf2:Bg7,h4', 'f2-g1', VALUE_TABLEBASE - 3],
            ['B:Wb2,a5:Bc5,b6,Kc7', 'c7-b8', VALUE_TABLEBASE - 3],
            ['B:WKh4,g1:Ba7,g5', 'g5-f4', -VALUE_TABLEBASE + 10],
        ]) {
            engine.setPosition(fen);
            engine.searcher.clear();
            const results = [engine.search({ depth: 5 })];
            for (const mode of ['root', 'lazy'])
                results.push(await engine.searchParallel({ mode, threads: 2, depth: 5 }));
            for (const result of results) {
                assert.equal(result.bestMove, best);
                assert.equal(result.score, expected);
            }
        }
    } finally { await engine.close(); }
});

test('dense index ranks positions bijectively through six pieces', () => {
    for (let pieces = 1; pieces <= 6; pieces++) {
        const combinations = denseSlotCount(pieces) / (4 ** pieces) / 2;
        for (const rank of [0, Math.floor(combinations / 2), combinations - 1]) {
            const squares = unrankSquares(rank, pieces);
            assert.equal(rankSquares(squares), rank);
        }
    }
});

test('large builder accepts five and six pieces and reports safe exact sizes', () => {
    assert.equal(parseLargeArgs(['--max-pieces', '5']).maxPieces, 5);
    assert.equal(parseLargeArgs(['--max-pieces', '6']).maxPieces, 6);
    const estimate = estimateDenseSet(6);
    assert.equal(estimate.shards.at(-1).slots, 7423524864);
    assert.ok(Number.isSafeInteger(estimate.shards.at(-1).bytes));
});

test('adaptive planning selects RAM or disk using the canonical working size', () => {
    const server = plan({ maxPieces: 7 }, { memoryMiB: 27903, cpus: 9 });
    const [six, seven] = server.levels.slice(-2);
    assert.equal(server.memoryMiB, 22322);
    assert.equal(six.canonicalSlots, 3711762432);
    assert.equal(six.mode, 'ram');
    assert.ok(six.ramMiB < 15000);
    assert.equal(seven.mode, 'disk');
    assert.ok(seven.peakBuildMiB > 400000);
    const limited = plan({ maxPieces: 6, memory: '32' }, { memoryMiB: 80, cpus: 32 });
    assert.equal(limited.levels[5].mode, 'disk');
    assert.ok(limited.levels[5].workers < 32);
    assert.ok(limited.levels[5].minimumMiB <= 32);
    assert.throws(() => plan({ maxPieces: 12 }), /1–11/);
});

test('dense shard can be loaded from a local or remote manifest', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-dense-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const shardFile = path.join(directory, 'endgames-1.jstb2');
    const meta = buildDenseShard(1, shardFile, null,
        { force: true, resume: false, cacheMb: 4, pageKb: 16 });
    const emptyLower = path.join(directory, 'empty-lower.json');
    fs.writeFileSync(emptyLower, JSON.stringify({ format: 'js-russian-draughts-tablebase-set-v2',
        version: 2, rules: 'russian-draughts', rulesRevision: 2,
        reversiblePlyLimit: 30, maxPieces: 1, shards: [] }));
    const parallelMeta = buildDenseShard(1, path.join(directory, 'endgames-1-parallel.jstb2'), null,
        { force: true, resume: false, cacheMb: 4, pageKb: 16, workers: 2, lowerManifest: emptyLower });
    assert.equal(parallelMeta.sha256, meta.sha256);
    const manifest = { format: 'js-russian-draughts-tablebase-set-v2', version: 2,
        rules: 'russian-draughts', rulesRevision: 2, reversiblePlyLimit: 30, maxPieces: 1,
        shards: [{ ...meta, format: 'dense-v2', pieces: 1, file: path.basename(shardFile) }] };
    const manifestFile = path.join(directory, 'tablebases.json');
    fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    const verification = verifySet(manifestFile, { cacheMb: 4, pageKb: 16 });
    assert.equal(verification.valid, true);
    assert.equal(verification.positions, 240);
    assert.equal(verification.edges, 658);

    const local = TablebaseSet.load(manifestFile, { mode: 'paged', cacheMb: 4, verify: true });
    assert.equal(local.probe(parsePosition('W:Wc3:B')).wdl, 1);

    // This is the small equivalent of the 4 -> 5 -> 6 dependency chain.
    // Captures in a newly built shard must resolve through the completed lower
    // manifest in every worker.
    const twoFile = path.join(directory, 'endgames-2.jstb2');
    const twoMeta = buildDenseShard(2, twoFile, local, { force: true, resume: false,
        cacheMb: 4, pageKb: 16, workers: 2, lowerManifest: manifestFile,
        dependencySha256: meta.sha256 });
    const twoManifestFile = path.join(directory, 'tablebases-2.json');
    fs.writeFileSync(twoManifestFile, JSON.stringify({ ...manifest, maxPieces: 2,
        shards: [...manifest.shards, { ...twoMeta, format: 'dense-v2', pieces: 2,
            file: path.basename(twoFile) }] }));
    const chained = TablebaseSet.load(twoManifestFile, { mode: 'paged', cacheMb: 4, verify: true });
    const chainedProbe = chained.probe(parsePosition('W:Wc3:Bb4'));
    assert.deepEqual({ wdl: chainedProbe.wdl, dtm: chainedProbe.dtm, pieces: chainedProbe.pieces },
        { wdl: 1, dtm: 1, pieces: 2 });
    chained.close();
    local.close();

    const packed = packSet(twoManifestFile, path.join(directory, 'packed'));
    const denseVerification = verifySet(twoManifestFile);
    const denseCertificate = path.join(directory, 'dense-report.json');
    fs.writeFileSync(denseCertificate, JSON.stringify(denseVerification));
    const compactVerification = verifySet(packed.manifest);
    const equivalenceOptions = { denseReport: denseCertificate,
        checkpointFile: path.join(directory, 'equivalence.progress.json') };
    assert.throws(() => verifyEquivalence(twoManifestFile, packed.manifest, { ...equivalenceOptions,
        onCheckpoint() { throw new Error('interrupted equivalence'); } }), /interrupted equivalence/);
    const { verification: equivalence, ...equivalentReport } = verifyEquivalence(twoManifestFile, packed.manifest, equivalenceOptions);
    assert.deepEqual(equivalentReport, compactVerification);
    assert.equal(equivalence.method, 'dense-equivalence-v1');
    assert.equal(equivalence.comparedSlots, denseSlotCount(1) + denseSlotCount(2));
    const { build: releaseGates } = require('../tools/release-gates.js');
    const compactCertificate = path.join(directory, 'compact-report.json');
    const gateFiles = { tablebaseFile: packed.manifest, tablebaseReport: compactCertificate };
    fs.writeFileSync(compactCertificate, JSON.stringify({ ...equivalentReport, verification: equivalence }));
    assert.equal(releaseGates(gateFiles).tablebase.enabled, true);
    fs.writeFileSync(compactCertificate, JSON.stringify({ ...equivalentReport,
        verification: { ...equivalence, comparedSlots: equivalence.comparedSlots - 1 } }));
    assert.equal(releaseGates(gateFiles).tablebase.enabled, false);
    const compactManifest = fs.readFileSync(packed.manifest);
    const compactData = JSON.parse(compactManifest);
    const compactFile = path.join(path.dirname(packed.manifest), compactData.shards[0].file);
    const originalCompact = fs.readFileSync(compactFile);
    const changedCompact = Buffer.from(originalCompact);
    const firstBlock = Number(changedCompact.readBigUInt64LE(64));
    const rows = require('node:zlib').inflateRawSync(changedCompact.subarray(firstBlock));
    rows[0] ^= 1;
    const replacement = Buffer.concat([changedCompact.subarray(0, firstBlock), rows]);
    replacement.writeBigUInt64LE(BigInt(replacement.length), 72);
    fs.writeFileSync(compactFile, replacement);
    compactData.shards[0].bytes = replacement.length;
    compactData.shards[0].sha256 = sha256FileSync(compactFile);
    fs.writeFileSync(packed.manifest, JSON.stringify(compactData));
    try { assert.throws(() => verifyEquivalence(twoManifestFile, packed.manifest, equivalenceOptions), /WDL\/DTM differs/); }
    finally { fs.writeFileSync(compactFile, originalCompact); fs.writeFileSync(packed.manifest, compactManifest); }

    await assert.rejects(verifySetParallel(twoManifestFile, { workers: 2,
        checkpointFile: path.join(directory, 'parallel.progress.json'), checkpointIntervalMs: 0,
        onCheckpoint(state) {
            if (state.ranges.some(range => range.nextSlot > range.start && range.nextSlot < range.end))
                throw new Error('interrupted workers');
        } }), /interrupted workers/);
    const resumed = [];
    assert.deepEqual(await verifySetParallel(twoManifestFile, { workers: 1,
        checkpointFile: path.join(directory, 'parallel.progress.json'), onProgress: msg => resumed.push(msg) }), denseVerification);
    assert(resumed.some(msg => msg.includes('resume ')));
    assert.deepEqual(await verifySetParallel(packed.manifest, { workers: 2 }), compactVerification);
    for (const source of [twoManifestFile, packed.manifest]) {
        const checkpointFile = path.join(path.dirname(source), 'verification.progress.json');
        const interrupted = new Error('verification interrupted after checkpoint');
        assert.throws(() => verifySet(source, { checkpointFile, checkpointIntervalMs: 0,
            onCheckpoint() { throw interrupted; } }), interrupted);
        const snapshot = fs.readFileSync(checkpointFile, 'utf8');
        const { state } = JSON.parse(snapshot);
        assert.equal(state.shards.length, 1);
        assert.equal(state.current.nextSlot, 4096);
        assert.ok(state.current.edges > 0);
        const original = fs.readFileSync(source);
        const messages = [];
        const resume = () => verifySet(source, { checkpointFile, onProgress: msg => messages.push(msg) });
        const complete = verifySet(source);
        assert.deepEqual(resume(), complete);
        assert.ok(messages.some(msg => msg.includes('verified shard resumed')));
        assert.ok(messages.some(msg => msg.includes('resume slot 4096')));

        const lowerFile = path.join(path.dirname(source), complete.shards[0].file);
        const lowerBytes = fs.readFileSync(lowerFile), damaged = Buffer.from(lowerBytes);
        damaged[damaged.length - 1] ^= 1;
        fs.writeFileSync(lowerFile, damaged);
        try { assert.throws(resume, /SHA-256 mismatch/); }
        finally { fs.writeFileSync(lowerFile, lowerBytes); }

        messages.length = 0;
        fs.writeFileSync(source, original.toString() + '\n');
        try {
            assert.deepEqual(resume(), verifySet(source));
            assert.ok(messages.some(msg => msg.includes('checkpoint incompatible')));
            assert.ok(!messages.some(msg => msg.includes('resumed') || msg.includes('resume slot')));
        } finally { fs.writeFileSync(source, original); }

        const damagedCheckpoint = JSON.parse(snapshot);
        damagedCheckpoint.state.current.edges++;
        fs.writeFileSync(checkpointFile, JSON.stringify(damagedCheckpoint));
        messages.length = 0;
        assert.deepEqual(resume(), complete);
        assert.ok(messages.some(msg => msg.includes('checkpoint incompatible or damaged')));
    }
    const dense = TablebaseSet.load(twoManifestFile);
    for (const mode of ['memory', 'paged']) {
        const compact = TablebaseSet.load(packed.manifest, { mode, verify: true });
        for (const fen of ['W:Wc3:Bb4', 'B:Wg5:Bf6', 'W:WKc3:BKa7', 'B:Wc3:B']) {
            const position = parsePosition(fen);
            const { wdl, dtm, pieces } = dense.probe(position);
            assert.deepEqual({ ...compact.probe(position), index: undefined },
                { wdl, dtm, pieces, index: undefined });
        }
        compact.close();
    }
    dense.close();

    const realFetch = globalThis.fetch;
    let servedManifest = manifest;
    let observedRange = '';
    const shardBytes = fs.readFileSync(shardFile);
    globalThis.fetch = async (url, init) => url.endsWith('/tablebases.json')
        ? new Response(JSON.stringify(servedManifest), { headers: { 'content-type': 'application/json' } })
        : url.endsWith('/endgames-1.jstb2') ? (() => {
            observedRange = init?.headers?.Range || '';
            if (!observedRange) return new Response(shardBytes);
            const start = Number(observedRange.match(/bytes=(\d+)-/)[1]);
            return new Response(shardBytes.subarray(start), { status: 206,
                headers: { 'content-range': `bytes ${start}-${shardBytes.length - 1}/${shardBytes.length}` } });
        })()
            : new Response('', { status: 404 });
    t.after(() => { globalThis.fetch = realFetch; });
    const cacheDir = path.join(directory, 'cache');
    fs.mkdirSync(cacheDir);
    fs.writeFileSync(path.join(cacheDir,
        `${meta.sha256.slice(0, 16)}-endgames-1.jstb2.part`), shardBytes.subarray(0, 100));
    const remote = await TablebaseSet.open(
        'https://tablebases.example/tablebases.json',
        { cacheDir, mode: 'paged', cacheMb: 4 });
    assert.equal(remote.probe(parsePosition('W:Wc3:B')).wdl, 1);
    assert.equal(sha256FileSync(path.join(directory, 'cache',
        `${meta.sha256.slice(0, 16)}-endgames-1.jstb2`)), meta.sha256);
    assert.equal(observedRange, 'bytes=100-');
    assert.ok(fs.existsSync(remote.source));
    remote.close();
    servedManifest = { ...manifest, shards: manifest.shards.map(shard => ({ ...shard, sha256: '0'.repeat(64) })) };
    await assert.rejects(() => TablebaseSet.open(
        'https://tablebases.example/tablebases.json',
        { cacheDir: path.join(directory, 'cache-corrupt') }), /SHA-256 mismatch/);
    servedManifest = manifest;
    await assert.rejects(() => TablebaseSet.open(
        'https://tablebases.example/tablebases.json',
        { cacheDir: path.join(directory, 'cache-bad'), manifestSha256: '0'.repeat(64) }),
    /SHA-256 mismatch/);
    servedManifest = JSON.parse(fs.readFileSync(packed.manifest, 'utf8'));
    globalThis.fetch = async url => url.endsWith('/tablebases.json')
        ? new Response(JSON.stringify(servedManifest))
        : new Response(fs.readFileSync(path.join(path.dirname(packed.manifest), path.basename(url))));
    const compactRemote = await TablebaseSet.open('https://tablebases.example/tablebases.json', {
        cacheDir: path.join(directory, 'packed-cache'), mode: 'paged',
    });
    assert.equal(compactRemote.probe(parsePosition('B:Wg5:Bf6')).dtm, 1);
    const cachedManifest = compactRemote.source;
    compactRemote.close();
    const reloaded = TablebaseSet.load(cachedManifest, { verify: true });
    assert.equal(reloaded.probe(parsePosition('W:Wc3:Bb4')).wdl, 1);
    reloaded.close();
});
