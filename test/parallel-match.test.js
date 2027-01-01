'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, normalize, play, validateGame, digest, acquire, aggregate, orderedReport } = require('../tools/parallel-match.js');
const { Engine } = require('../engine.js');
const { PairedSequential } = require('../tools/paired-sequential.js');
const { ParallelSearcher } = require('../parallel.js');
const { findLegalMove, parsePosition } = require('../notation.js');

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-parallel-match-'));
const options = dir => ({ outputDir: dir, tablebase: false, warmDepth: 0, hashMb: 2,
    maxGames: 4, maxPly: 10, timeMs: 20, depth: 4, resume: true,
    openingsData: [{ fen: 'W:Wc3:Bb4', sourceGame: 1 }, { fen: 'W:Wa1:Bb2,d4', sourceGame: 2 }] });

test('paired sequential statistic consumes whole pairs and keeps five outcome bins', () => {
    const p = new PairedSequential();
    for (const pair of [[0, 0], [0, 0.5], [0, 1], [0.5, 1], [1, 1]]) p.add(...pair);
    assert.deepEqual(p.report().pentanomial, [1, 1, 1, 1, 1]);
    for (const points of [0, 1]) {
        const x = new PairedSequential();
        for (let i = 0; i < 500; i++) x.add(points, points);
        assert.equal(x.report().status, points ? 'accepted-h1' : 'accepted-h0');
    }
    assert.throws(() => p.add(0.25, 0), /scores/);
    assert.throws(() => new PairedSequential({ alpha: 0 }), /Invalid/);
});

test('pool clear preserves workers and resets shared/private search state while idle', async () => {
    for (const shared of [true, false]) {
        const pool = new ParallelSearcher({ threads: 2, shared, hashMb: 2 });
        try {
            const pos = parsePosition('W:WKc3:BKa7');
            const workers = [...pool.workers];
            const first = await pool.search(pos, { depth: 4 });
            pool.mainSearcher.tt.store(123, 456, 7, 42, 0, 99, 0);
            await pool.clear();
            assert.deepEqual(pool.workers, workers);
            assert.ok(pool.mainSearcher.history.every(x => x === 0));
            assert.equal(pool.mainSearcher.tt.probe(123, 456), -1);
            const second = await pool.search(pos, { depth: 4 });
            // Selective parallel search is schedule-dependent; test the reset
            // contract, not equality of two different concurrent traversals.
            assert.equal(first.depth, 4); assert.equal(second.depth, 4);
            const busy = pool.search(pos, { depth: 4 });
            await assert.rejects(pool.clear(), /busy/);
            await busy;
        } finally { await pool.close(); }
    }
});

test('half-pair checkpoint resumes exactly once; completed resume does no searches', async () => {
    const dir = temp();
    try {
        let stop = false;
        const partial = await run({ ...options(dir), shouldStop: () => stop,
            onProgress: p => { if (p.phase === 'saved') stop = true; } });
        assert.equal(partial.games, 0); assert.equal(partial.pendingGames, 1);
        assert.equal(partial.pairedSequential.pairs, 0);
        const completed = await run(options(dir));
        assert.equal(completed.games, 4); assert.equal(completed.wins, 2); assert.equal(completed.losses, 2);
        assert.equal(completed.pairedSequential.pairs, 2); assert.equal(completed.releaseEligible, false);
        const file = path.join(dir, 'pair-000000.json'), bytes = fs.readFileSync(file, 'utf8');
        const again = await run({ ...options(dir), onProgress: () => { throw new Error('Should not play'); } });
        assert.deepEqual(again, completed); assert.equal(fs.readFileSync(file, 'utf8'), bytes);
        await assert.rejects(run({ ...options(dir), timeMs: 21 }), /Incompatible/);
        assert.equal(fs.readFileSync(file, 'utf8'), bytes);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Fischer clock charges the moving color, adds increment and rejects a late move', async t => {
    const o = normalize({ threads: 1, clockMs: 180000, incrementMs: 2000 });
    const baseline = new Engine({ book: false, tablebase: false, hashMb: 1 });
    const candidate = new Engine({ book: false, tablebase: false, hashMb: 1 });
    const opening = { fen: baseline.fen() };

    const budgets = [];
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    function scriptedSearch({ timeMs }) {
        budgets.push(timeMs);
        if (budgets.length === 3) {
            now += 181000; // White's clock is exactly exhausted.
            return {};
        }
        const elapsed = budgets.length === 1 ? 1000 : 1500;
        now += elapsed;
        const bestMove = budgets.length === 1 ? 'c3-d4' : 'f6-e5';
        const { lo, hi } = findLegalMove(this.position, bestMove);
        return { moveLo: lo, moveHi: hi, bestMove, score: 0, depth: 1, nodes: 1, timeMs: elapsed };
    }
    baseline.search = candidate.searchParallel = scriptedSearch;
    const games = [];
    for (const reverse of [false, true]) {
        budgets.length = 0;
        const game = await play(opening, reverse, o, baseline, candidate);
        assert.deepEqual(budgets, [7600, 7600, 181000 / 30 + 1600]);
        assert.equal(game.points, reverse ? 1 : 0);
        assert.equal(game.reason, 'flag-fall');
        assert.equal(game.moves.length, 2);
        assert.deepEqual(game.moves.map(move => move.clockAfterMs), [181000, 180500]);
        assert.deepEqual(game.remainingMs, [0, 180500]);
        validateGame(game, opening, reverse, o);
        games.push(structuredClone(game));
        const tampered = structuredClone(game);
        tampered.flag.wallMs--;
        assert.throws(() => validateGame(tampered, opening, reverse, o), /flag fall/);
        game.moves[0].clockAfterMs++;
        assert.throws(() => validateGame(game, opening, reverse, o), /move clock/);
    }
    const report = aggregate([{ games }], o);
    for (const side of ['baseline', 'candidate']) {
        assert.equal(report.stats[side].flagFalls, 1);
        assert.equal(report.stats[side].meanRemainingMs, 90250);
    }
});

test('clocked campaign resumes a saved half-pair with the original time control', async t => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const opts = { ...options(dir), threads: 1, maxGames: 2, clockMs: 180000, incrementMs: 2000 };
    delete opts.timeMs;
    assert.throws(() => normalize({ ...opts, timeMs: 20 }), /without time-ms/);
    assert.throws(() => normalize({ ...opts, incrementMs: -1 }), /increment-ms/);
    let stop = false;
    const first = await run({ ...opts, shouldStop: () => stop, onProgress: p => {
        if (p.phase === 'saved') stop = true;
    } });
    assert.equal(first.pendingGames, 1);
    const file = path.join(dir, 'pair-000000.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).pair.games[0];
    await assert.rejects(run({ ...opts, incrementMs: 1000 }), /Incompatible/);
    const report = await run(opts);
    assert.equal(report.games, 2);
    assert.deepEqual(report.timeControl, { initialMs: 180000, incrementMs: 2000 });
    assert.equal(report.stats.candidate.flagFalls, 0);
    assert.equal(report.stats.baseline.flagFalls, 0);
    const resumed = JSON.parse(fs.readFileSync(file, 'utf8')).pair.games;
    assert.deepEqual(resumed[0], saved);
    assert.equal(resumed[1].moves[0].clockBeforeMs, 180000);
    assert.deepEqual(await run(opts), report);
});

test('campaign budget extends without replaying or changing completed pairs', async () => {
    const dir = temp();
    try {
        const first = await run({ ...options(dir), maxGames: 2 });
        const file = path.join(dir, 'pair-000000.json');
        const bytes = fs.readFileSync(file, 'utf8');
        const played = [];
        const extended = await run({ ...options(dir), onProgress: p => {
            if (p.phase === 'game') played.push(p.game);
        } });
        assert.equal(extended.identity, first.identity);
        assert.equal(extended.games, 4);
        assert.equal(extended.maxGames, 4);
        assert.deepEqual(played, [3, 4]);
        assert.equal(fs.readFileSync(file, 'utf8'), bytes);
        await assert.rejects(run({ ...options(dir), maxGames: 2 }), /Incompatible/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ordered statistics wait for gaps and exclude work past the first decision', () => {
    const win = { games: [{ points: 1, moves: [] }, { points: 1, moves: [] }] };
    const o = { alpha: 0.95 };
    const buffered = orderedReport([null, win], o);
    assert.equal(buffered.games, 0);
    assert.equal(buffered.bufferedPairs, 1);
    const decided = orderedReport([win, win], o);
    assert.equal(decided.pairedSequential.status, 'accepted-h1');
    assert.equal(decided.games, 2);
    assert.equal(decided.bufferedPairs, 1);
    const full = orderedReport([win, win], { ...o, playAll: true });
    assert.equal(full.games, 4);
    assert.equal(full.bufferedPairs, 0);
});

test('pair workers save in-flight work on stop and resume without replay', async t => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const opts = { ...options(dir), pairWorkers: 2, maxGames: 6 };
    opts.openingsData.push({ fen: 'B:Wb4:Bc5', sourceGame: 3 });
    let stop = false;
    const partial = await run({ ...opts, shouldStop: () => stop,
        onProgress: p => { if (p.phase === 'saved') stop = true; } });
    assert.equal(partial.games, 4);
    const files = ['pair-000000.json', 'pair-000001.json'].map(name => path.join(dir, name));
    const originals = files.map(file => fs.readFileSync(file, 'utf8'));
    const complete = await run(opts);
    assert.equal(complete.games, 6);
    assert.deepEqual(files.map(file => fs.readFileSync(file, 'utf8')), originals);
    assert.deepEqual(await run(opts), complete);
    await assert.rejects(run({ ...opts, pairWorkers: 1 }), /Incompatible/);
});

test('resume rejects tampered outcome even when its pair checksum was recomputed', async () => {
    const dir = temp();
    try {
        await run(options(dir));
        const file = path.join(dir, 'pair-000000.json');
        const data = JSON.parse(fs.readFileSync(file)); data.pair.games[0].points = 0;
        data.sha256 = digest(data.pair); fs.writeFileSync(file, JSON.stringify(data));
        await assert.rejects(run(options(dir)), /saved result/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('campaign refuses concurrent writers and malformed limits', () => {
    const dir = temp(), release = acquire(dir);
    try {
        assert.throws(() => acquire(dir), /lock exists/);
        for (const input of [{ maxGames: 3 }, { timeMs: NaN }, { threads: 1 }, { depth: 0 }])
            assert.throws(() => normalize(input));
    } finally { release(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('paired evaluation match binds the candidate model and uses single-thread search on both sides', async t => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const candidateEvalFile = require.resolve('../models/eval-strategic-deep-v1.json');
    const opts = { ...options(dir), threads: 1, pairWorkers: 2, maxPly: 2, candidateEvalFile,
        openingsData: [{ fen: 'W:Wa3,c3,e3,g3:Bb6,d6,f6,h6', sourceGame: 1 },
            { fen: 'B:Wa3,c3,e3,g3:Bb6,d6,f6,h6', sourceGame: 2 }] };
    const report = await run(opts);
    assert.equal(report.games, 4);
    assert.ok(report.stats.baseline.searches > 0 && report.stats.candidate.searches > 0);
    const { identityData } = JSON.parse(fs.readFileSync(path.join(dir, 'campaign.json')));
    assert.equal(identityData.candidateEvalFile, candidateEvalFile);
    assert.notEqual(identityData.evalFile, candidateEvalFile);
    assert.ok(identityData.hashes['models/eval-strategic-deep-v1.json']);
    assert.throws(() => normalize({ ...opts, threads: 2 }), /requires/);
});

test('real non-forced root/lazy matches retain PV and wall-clock metrics', async () => {
    for (const mode of ['root', 'lazy']) {
        const dir = temp();
        try {
            const report = await run({ ...options(dir), mode, maxGames: 2, maxPly: 2, warmDepth: 3,
                baselineLazy: mode === 'lazy', lazySharedGeneration: mode === 'lazy',
                openingsData: [{ fen: 'W:Wa3,c3,e3,g3:Bb6,d6,f6,h6', sourceGame: 1 }] });
            assert.equal(report.games, 2);
            assert.ok(report.stats.candidate.searches > 0); assert.ok(report.stats.baseline.searches > 0);
            assert.ok(report.stats.candidate.nodes > 0);
            assert.equal(report.maxPlyDraws, 2);
            const pair = JSON.parse(fs.readFileSync(path.join(dir, 'pair-000000.json'))).pair;
            assert.ok(pair.games.every(g => g.moves.every(m => Array.isArray(m.pv))));
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
});

test('selective search is limited to one thread with the same evaluator and bound to resume', async t => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const opts = { ...options(dir), threads: 1, pairWorkers: 2, selectiveV1: true };
    assert.throws(() => normalize({ ...opts, threads: 2 }), /Selective/);
    assert.throws(() => normalize({ ...opts, candidateEvalFile: 'other.json' }), /Selective/);
    const report = await run(opts);
    assert.equal(report.games, 4);
    const { identityData } = JSON.parse(fs.readFileSync(path.join(dir, 'campaign.json')));
    assert.equal(identityData.parameters.selectiveV1, true);
    assert.equal(identityData.candidateEvalFile, identityData.evalFile);
    await assert.rejects(run({ ...options(dir), pairWorkers: 2 }), /Incompatible/);
});

test('freshBounds is isolated and bound to campaign identity', async t => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const opts = { ...options(dir), threads: 1, pairWorkers: 2, freshBounds: true };
    assert.throws(() => normalize({ ...opts, threads: 2 }), /freshBounds/);
    assert.throws(() => normalize({ ...opts, selectiveV1: true }), /freshBounds/);
    assert.equal((await run(opts)).games, 4);
    const { identityData } = JSON.parse(fs.readFileSync(path.join(dir, 'campaign.json')));
    assert.equal(identityData.parameters.freshBounds,true);
    await assert.rejects(run({ ...options(dir), threads: 1, selectiveV1: true, pairWorkers: 2 }), /Incompatible/);
});

test('excluded FENs outside the split do not inflate the required opening count', async t => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pdn = path.join(dir, 'input.pdn');
    fs.writeFileSync(pdn, ['c3-b4','g3-f4'].map((m,i) =>
        '[Event "game-' + i + '"]\n[Result "*"]\n1. ' + m + ' b6-a5 *\n\n').join(''));
    const { collectOpenings } = require('../tools/depth-match');
    const split = { mode: 'validation', validationModulo: 1, validationFold: 0, uniquePositions: true };
    const both = await collectOpenings(pdn, 2, 1, 42, split);
    const result = await collectOpenings(pdn, 1, 1, 42,
        { ...split, excludedFens: [both[0].fen, 'W:Wc3:Bb6'] });
    assert.deepEqual(result, [both[1]]);
});
