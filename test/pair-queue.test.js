'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { run, play, makeReport, sha256 } = require('../tools/sprt-match.js');
const { Sprt } = require('../sprt.js');
const { runParallel } = require('../tools/parallel-sprt-match.js');
const { identity, loadPairs } = require('../tools/pair-checkpoint.js');

function options(count = 5) {
    const candidate = require.resolve('../config/search-config.json');
    return { kind: 'search', candidate, baselineFile: candidate,
        candidateSha256: sha256(candidate), baselineSha256: sha256(candidate),
        depth: 3, timeMs: null, maxGames: count * 2, maxPly: 8, seed: 123,
        openingPly: 8, quiet: true, stopOnDecision: false, skipForcedSearch: true,
        elo0: -5, elo1: 20, alpha: 0.05, beta: 0.05,
        checkpointContext: { codeSha256: 'test-code', pdnSha256: 'test-pdn' },
        openingsData: Array.from({ length: count }, (_, index) => ({ sourceGame: index + 1,
            fen: index % 2 ? 'W:Wc3:Bb4' : 'W:Wa3,c3,e3,g3:Bb6,d6,f6,h6' })) };
}

function sameGames(a, b) {
    assert.deepEqual(a.games, b.games);
    assert.deepEqual([a.wins, a.draws, a.losses, a.sprt], [b.wins, b.draws, b.losses, b.sprt]);
    for (const key of ['baseline', 'candidate']) for (const field of ['nodes', 'searches'])
        assert.equal(a.speed[key][field], b.speed[key][field]);
}

test('a decisive move on the ply limit wins the game', () => {
    const player = { searcher: { clear() {} }, skipForcedSearch: true };
    const game = play({ fen: 'W:Wc3:Bb4' }, player, player, 1, {});
    assert.equal(game.result, 1);
    assert.equal(game.reason, 'no-legal-moves');
});

test('resuming a decided SPRT does not launch another pair', async () => {
    const opts = { ...options(), maxGames: 100, stopOnDecision: true };
    const sprt = new Sprt(opts), games = [];
    do {
        sprt.add(1);
        games.push({ points: 1 });
    } while (games.length % 2 || sprt.status() === 'continue');
    const previous = makeReport(opts, games.length, 0, 0, sprt, {}, games);
    const result = await run({ ...opts, resumeReport: previous, onProgress: () => assert.fail('unexpected game') });
    assert.deepEqual(result.games, previous.games);
    assert.equal(result.sprt.status, 'accepted-h1');
});

test('dynamic queue preserves every color pair, canonical order and fixed-depth results', async () => {
    const opts = options();
    const reference = await run(opts);
    for (const workers of [1, 2]) {
        const completed = [], progress = [];
        const result = await runParallel({ ...opts, onPairComplete: event => completed.push(event.index),
            onProgress: value => progress.push(value.games) }, workers);
        sameGames(result, reference);
        assert.deepEqual([...completed].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
        assert.equal(result.harnessWorkers, workers);
        assert.equal(progress[0], 0); assert.equal(progress.at(-1), opts.maxGames);
        assert.ok(progress.every((value, i) => !i || value > progress[i - 1]));
    }
});

test('interrupted queue resumes saved pairs once and complete resume launches no games', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-resume-'));
    const opts = { ...options(), pairCheckpointFile: path.join(dir, 'pairs.json') };
    await assert.rejects(runParallel({ ...opts,
        onPairComplete: () => { throw new Error('Simulated interruption'); } }, 2), /Simulated interruption/);
    const saved = JSON.parse(fs.readFileSync(opts.pairCheckpointFile, 'utf8'));
    assert.equal(saved.pairs.length, 1);
    const seen = [];
    const resumed = await runParallel({ ...opts, onPairComplete: event => seen.push(event.index) }, 2);
    assert.equal(resumed.resumedPairs, 1);
    assert.equal(seen.length, 4); assert.ok(!seen.includes(saved.pairs[0].index));
    sameGames(resumed, await run(opts));
    const finished = await runParallel({ ...opts,
        onPairComplete: () => { throw new Error('Already completed pair was replayed'); } }, 2);
    assert.equal(finished.resumedPairs, 5); sameGames(finished, resumed);
    const bytes = fs.readFileSync(opts.pairCheckpointFile, 'utf8');
    for (const change of [{ seed: 999 }, { timeMs: 250 }, { maxPly: 9 },
        { candidateSha256: 'changed' }, { checkpointContext: { codeSha256: 'new', pdnSha256: 'test-pdn' } }])
        await assert.rejects(runParallel({ ...opts, ...change }, 2), /incompatible/);
    await assert.rejects(runParallel(opts, 1), /incompatible/);
    assert.equal(fs.readFileSync(opts.pairCheckpointFile, 'utf8'), bytes);
    const data = JSON.parse(bytes); data.pairs.push(data.pairs[0]);
    fs.writeFileSync(opts.pairCheckpointFile, JSON.stringify(data));
    assert.throws(() => loadPairs(opts.pairCheckpointFile, identity(opts, 2), opts), /duplicate/);
});

test('partial pair and failed worker never masquerade as completed work', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-partial-'));
    const opts = { ...options(2), pairCheckpointFile: path.join(dir, 'pairs.json') };
    await assert.rejects(runParallel({ ...opts, onProgress: progress => {
        if (progress.games === 1) throw new Error('Interrupt after one color');
    } }, 1), /Interrupt after one color/);
    assert.equal(fs.existsSync(opts.pairCheckpointFile), false);
    await assert.rejects(runParallel({ ...options(2), candidate: path.join(dir, 'missing.json') }, 2), /ENOENT/);
    await assert.rejects(runParallel({ ...options(2), maxGames: 3 }, 2), /one opening/);
});

test('tuner recovers completed pairs before theta commit without applying the signal twice', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuner-pair-commit-'));
    const { Position } = require('../position.js');
    const { MoveList, generateAllMoves } = require('../movegen.js');
    const { formatPdnMove } = require('../notation.js');
    const pos = new Position(); pos.initializePosition();
    const list = new MoveList(), moves = [];
    for (let ply = 0; ply < 10; ply++) {
        generateAllMoves(pos, pos.sideToMove, list);
        assert.ok(list.count);
        moves.push(formatPdnMove(pos, list.lo[0], list.hi[0]));
        pos.doMove64(list.lo[0], list.hi[0]);
    }
    const pdn = path.join(dir, 'input.pdn'), output = path.join(dir, 'output');
    fs.writeFileSync(pdn, [0, 1].map(i => `[Event "fixture-${i}"]\n[Result "*"]\n${moves.join(' ')} *\n\n`).join(''));
    const args = [require.resolve('../tools/tune-search-spsa.js'), '--pdn', pdn,
        '--output-dir', output, '--iterations', '1', '--games', '2', '--time-ms', '1', '--workers', '1', '--resume'];
    const invoke = () => spawnSync(process.execPath, args,
        { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000 });
    const first = invoke(); assert.equal(first.status, 0, first.stderr);
    const stateFile = path.join(output, 'state.json');
    const finished = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(finished.completedIterations, 1);
    const pairsFile = path.join(output, 'iteration-0001-pairs.json');
    const pairs = fs.readFileSync(pairsFile, 'utf8');
    assert.equal(JSON.parse(pairs).pairs.length, 1);
    const beforeCommit = { ...finished, completedIterations: 0, trials: [],
        theta: require('../search-params.js').resolveSearchParameters(require('../config/search-config.json')) };
    fs.writeFileSync(stateFile, JSON.stringify(beforeCommit));
    const second = invoke(); assert.equal(second.status, 0, second.stderr);
    const recovered = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(recovered, finished);
    assert.equal(fs.readFileSync(pairsFile, 'utf8'), pairs);
    assert.match(second.stderr, /games 2\/2/);
});
