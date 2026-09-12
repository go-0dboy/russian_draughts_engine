'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, normalize, digest, acquire } = require('../tools/parallel-match.js');
const { PairedSequential } = require('../tools/paired-sequential.js');
const { ParallelSearcher } = require('../parallel.js');
const { parsePosition } = require('../notation.js');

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

test('real non-forced root/lazy matches retain PV and wall-clock metrics', async () => {
    for (const mode of ['root', 'lazy']) {
        const dir = temp();
        try {
            const report = await run({ ...options(dir), mode, maxGames: 2, maxPly: 2, warmDepth: 3,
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
