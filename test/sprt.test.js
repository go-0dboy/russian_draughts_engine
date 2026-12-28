'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Sprt, eloProbability } = require('../sprt.js');
const { build, preferLargerTablebase } = require('../tools/release-gates.js');
const { promote } = require('../tools/promote-release-gates.js');
const { OpeningBook } = require('../book.js');

test('SPRT accepts sustained wins and rejects sustained losses', () => {
    const winning = new Sprt(), losing = new Sprt();
    while (winning.status() === 'continue') winning.add(1);
    while (losing.status() === 'continue') losing.add(0);
    assert.equal(winning.status(), 'accepted-h1');
    assert.equal(losing.status(), 'accepted-h0');
    assert.ok(eloProbability(20) > eloProbability(-5));
});

test('opening book runtime rejects missing rules provenance', () => {
    assert.throws(() => new OpeningBook({ format: 'js-russian-draughts-book-v1', positions: {} }),
        /rules revision missing; expected 2/);
});

test('release gates fail closed without evidence', () => {
    const gates = build({});
    assert.equal(gates.book.enabled, false);
    assert.equal(gates.eval.enabled, false);
    assert.equal(gates.tablebase.enabled, false);
    assert.equal(gates.threads.enabled, false);
});

test('closed candidate gates cannot replace the active engine configuration', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-promote-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const candidate = path.join(directory, 'candidate.json');
    fs.writeFileSync(candidate, JSON.stringify({ format: 'js-russian-draughts-release-gates-v1',
        book: { enabled: true, file: 'missing' }, eval: { enabled: false },
        tablebase: { enabled: true, file: 'missing' } }));
    assert.throws(() => promote(candidate, path.join(directory, 'active.json')),
        /eval gate is closed|missing or changed/);
    assert.equal(fs.existsSync(path.join(directory, 'active.json')), false);
});

test('default release gates prefer the widest verified tablebase', () => {
    const small = { tablebase: { enabled: true, maxPieces: 3, file: 'small' }, book: { enabled: true } };
    const large = { tablebase: { enabled: true, maxPieces: 4, file: 'large' }, book: { enabled: false } };
    const selected = preferLargerTablebase(small, large);
    assert.equal(selected.tablebase.file, 'large');
    assert.equal(selected.tablebase.maxPieces, 4);
    assert.equal(selected.book.enabled, true);
    assert.equal(preferLargerTablebase(selected, small).tablebase.file, 'large');
    assert.equal(preferLargerTablebase(small,
        { tablebase: { enabled: false, maxPieces: 6 } }).tablebase.file, 'small');
});

test('release gates require independent SPRT and all parallel depths', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-gates-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const book = path.join(directory, 'book.json'), report = path.join(directory, 'book-report.json');
    fs.writeFileSync(book, JSON.stringify({ format: 'js-russian-draughts-book-v1', rulesRevision: 2,
        trainingSplit: { mode: 'train', validationModulo: 10, validationFold: 0 }, positions: {} }));
    const bookSha256 = crypto.createHash('sha256').update(fs.readFileSync(book)).digest('hex');
    fs.writeFileSync(report, JSON.stringify({ format: 'js-russian-draughts-sprt-v2', rulesRevision: 2, kind: 'book',
        candidate: 'book.json', candidateSha256: bookSha256,
        openingSplit: { mode: 'validation', validationModulo: 10, validationFold: 0 },
        sprt: { status: 'accepted-h1' } }));
    assert.equal(build({ bookReport: report, bookFile: book }).book.enabled, true);
    fs.appendFileSync(book, 'corruption');
    assert.equal(build({ bookReport: report, bookFile: book }).book.enabled, false);
    fs.writeFileSync(report, JSON.stringify({ format: 'js-russian-draughts-sprt-v1', kind: 'book',
        candidate: 'book.json', sprt: { status: 'accepted-h1' } }));
    assert.equal(build({ bookReport: report, bookFile: book }).book.enabled, false);

    const parallel = path.join(directory, 'parallel.json');
    const records = [11, 12, 13].map(depth => ({ depth, sameMove: true, sameScore: true, completed: true, speedup: 1.06 }));
    fs.writeFileSync(parallel, JSON.stringify({ format: 'js-russian-draughts-parallel-gate-v2', rulesRevision: 2,
        mode: 'root-work-stealing', passed: true, minimumSpeedup: 1.06, threads: 4, records }));
    assert.equal(build({ parallelReport: parallel }).threads.enabled, false);
    const parallelReport = () => ({ format: 'js-russian-draughts-parallel-gate-v3', rulesRevision: 2,
        mode: 'root-work-stealing', configuration: { book: false }, passed: true,
        minimumSpeedup: 1.06, threads: 4, runs: 3, records });
    fs.writeFileSync(parallel, JSON.stringify(parallelReport()));
    assert.equal(build({ parallelReport: parallel }).threads.enabled, true);
    records[2].sameScore = false;
    fs.writeFileSync(parallel, JSON.stringify(parallelReport()));
    assert.equal(build({ parallelReport: parallel }).threads.enabled, false);
    records[2].sameScore = true;
    records[2].sameMove = false;
    fs.writeFileSync(parallel, JSON.stringify(parallelReport()));
    assert.equal(build({ parallelReport: parallel }).threads.enabled, false);

    const tablebase = path.join(directory, 'endgames.jstb');
    const tablebaseReport = path.join(directory, 'tablebase-report.json');
    fs.writeFileSync(tablebase, 'verified tablebase');
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tablebase)).digest('hex');
    fs.writeFileSync(tablebaseReport, JSON.stringify({
        format: 'js-russian-draughts-tablebase-verification-v1', rulesRevision: 2, valid: true,
        file: 'endgames.jstb', sha256, maxPieces: 2, positions: 100, edges: 200
    }));
    const tablebaseGate = build({ tablebaseReport, tablebaseFile: tablebase }).tablebase;
    assert.equal(tablebaseGate.enabled, true);
    assert.equal(tablebaseGate.sha256, sha256);
    assert.equal(tablebaseGate.maxPieces, 2);
    fs.appendFileSync(tablebase, 'corruption');
    assert.equal(build({ tablebaseReport, tablebaseFile: tablebase }).tablebase.enabled, false);

    const shard = path.join(directory, 'endgames-4.jstb2');
    const manifestFile = path.join(directory, 'tablebases.json');
    fs.writeFileSync(shard, 'verified dense shard');
    const shardHash = crypto.createHash('sha256').update(fs.readFileSync(shard)).digest('hex');
    fs.writeFileSync(manifestFile, JSON.stringify({
        format: 'js-russian-draughts-tablebase-set-v2', version: 2,
        rules: 'russian-draughts', rulesRevision: 2, reversiblePlyLimit: 30, maxPieces: 4,
        shards: [{ format: 'legacy-v1', minPieces: 1, maxPieces: 4,
            file: 'endgames-4.jstb2', bytes: fs.statSync(shard).size, sha256: shardHash }]
    }));
    const manifestHash = crypto.createHash('sha256').update(fs.readFileSync(manifestFile)).digest('hex');
    fs.writeFileSync(tablebaseReport, JSON.stringify({
        format: 'js-russian-draughts-tablebase-set-verification-v2', rulesRevision: 2, valid: true,
        manifest: 'tablebases.json', manifestSha256: manifestHash, maxPieces: 4,
        positions: 100, edges: 200,
        shards: [{ file: 'endgames-4.jstb2', bytes: fs.statSync(shard).size, sha256: shardHash }]
    }));
    const setGate = build({ tablebaseReport, tablebaseFile: manifestFile }).tablebase;
    assert.equal(setGate.enabled, true);
    assert.equal(setGate.kind, 'set-v2');
    assert.equal(setGate.maxPieces, 4);
    fs.appendFileSync(shard, 'corruption');
    assert.equal(build({ tablebaseReport, tablebaseFile: manifestFile }).tablebase.enabled, false);
});

test('eval gate is bound to the exact model used by SPRT', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-eval-gate-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const model = path.join(directory, 'candidate.q.json');
    const match = path.join(directory, 'sprt.json');
    const validation = path.join(directory, 'validation.json');
    const tactical = path.join(directory, 'tactical.json');
    fs.writeFileSync(model, JSON.stringify({ rulesRevision: 2 }));
    const candidateSha256 = crypto.createHash('sha256').update(fs.readFileSync(model)).digest('hex');
    fs.writeFileSync(match, JSON.stringify({ format: 'js-russian-draughts-sprt-v2', rulesRevision: 2,
        kind: 'eval', candidate: path.basename(model), candidateSha256,
        openingSplit: { mode: 'validation' }, sprt: { status: 'accepted-h1' },
        speed: { baseline: { nps: 1000 }, candidate: { nps: 950 } } }));
    fs.writeFileSync(validation, JSON.stringify({ format: 'js-russian-draughts-nnue-validation-v1',
        rulesRevision: 2, positions: 1000, model: path.basename(model), modelSha256: candidateSha256,
        improvementVsZero: 0.1, improvementVsClassical: 0.1 }));
    fs.writeFileSync(tactical, JSON.stringify({ format: 'js-russian-draughts-tactical-report-v1',
        rulesRevision: 2, ok: true, evalFile: path.basename(model), evalSha256: candidateSha256 }));
    const options = { evalReport: match, evalFile: model, validationReport: validation,
        tacticalReport: tactical };
    const gate = build(options).eval;
    assert.equal(gate.enabled, true);
    assert.equal(gate.sha256, candidateSha256);
    fs.appendFileSync(model, 'corruption');
    assert.equal(build(options).eval.enabled, false);
});

test('strategic eval gate allows a measured speed-for-strength tradeoff', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-strategic-gate-test-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const model = path.join(directory, 'strategic.json');
    const match = path.join(directory, 'sprt.json');
    const validation = path.join(directory, 'validation.json');
    const tactical = path.join(directory, 'tactical.json');
    fs.writeFileSync(model, JSON.stringify({ format: 'js-russian-draughts-strategic-v1', rulesRevision: 2 }));
    const candidateSha256 = crypto.createHash('sha256').update(fs.readFileSync(model)).digest('hex');
    fs.writeFileSync(match, JSON.stringify({ format: 'js-russian-draughts-sprt-v2', rulesRevision: 2,
        kind: 'eval', candidate: 'strategic.json', candidateSha256,
        openingSplit: { mode: 'validation' }, sprt: { status: 'accepted-h1' },
        speed: { baseline: { nps: 1000000 }, candidate: { nps: 350000 } } }));
    fs.writeFileSync(validation, JSON.stringify({ format: 'js-russian-draughts-strategic-validation-v1',
        rulesRevision: 2, model: 'strategic.json', modelSha256: candidateSha256,
        targets: { samples: 5000, improvement: { mse: 0.01, mae: -0.005 } },
        policy: { positions: 10000, visits: 20000, relativeImprovement: 0.01 } }));
    fs.writeFileSync(tactical, JSON.stringify({ format: 'js-russian-draughts-tactical-report-v1',
        rulesRevision: 2, ok: true, evalFile: 'strategic.json', evalSha256: candidateSha256 }));
    const options = { evalReport: match, evalFile: model, validationReport: validation,
        tacticalReport: tactical };
    assert.equal(build(options).eval.enabled, true);
    assert.equal(build({ ...options, evalTimeMs: 250 }).eval.enabled, false);
    const timed = JSON.parse(fs.readFileSync(match));
    timed.timeMs = 250;
    timed.openingSplit.uniquePositions = true;
    timed.skipForcedSearch = true;
    timed.sprt.games = 100;
    fs.writeFileSync(match, JSON.stringify(timed));
    assert.equal(build({ ...options, evalTimeMs: 250 }).eval.enabled, true);
    const slow = JSON.parse(fs.readFileSync(match));
    slow.speed.candidate.nps = 249999;
    fs.writeFileSync(match, JSON.stringify(slow));
    assert.equal(build(options).eval.enabled, false);
});
