'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DEFINITIONS, resolveSearchParameters } = require('../search-params.js');
const { randomSigns, concrete, perturb, updateTheta, formatDuration,
    shouldPrintProgress } = require('../tools/tune-search-spsa.js');
const { promote } = require('../tools/promote-search.js');
const { mergeReports } = require('../tools/parallel-sprt-match.js');
const { play } = require('../tools/sprt-match.js');

test('SPSA search tuner is deterministic and keeps every candidate inside declared bounds', () => {
    const parameters = Object.entries(DEFINITIONS).filter(([, definition]) => definition.group === 'lmr');
    const theta = Object.fromEntries(Object.entries(DEFINITIONS).map(([name, definition]) =>
        [name, definition.type === 'boolean' ? Number(definition.default) : definition.default]));
    const signs = randomSigns(parameters, 12345);
    assert.deepEqual(signs, randomSigns(parameters, 12345));
    const plus = perturb(theta, parameters, signs, 100, 1);
    const minus = perturb(theta, parameters, signs, 100, -1);
    assert.doesNotThrow(() => resolveSearchParameters(plus));
    assert.doesNotThrow(() => resolveSearchParameters(minus));
    assert.doesNotThrow(() => resolveSearchParameters(concrete(updateTheta(theta, parameters, signs, 100, 100))));
});

test('tuner reports readable ETA and skips a sole legal move without searching', () => {
    assert.equal(formatDuration(65), '1:05');
    assert.equal(formatDuration(3661), '1:01:01');
    assert.deepEqual(Array.from({ length: 12 }, (_, index) => index + 1)
        .filter(game => shouldPrintProgress(game, 12)), [1, 5, 10, 12]);
    const never = { search() { throw new Error('forced move must not start search'); }, clear() {} };
    const player = { searcher: never, skipForcedSearch: true, statKey: 'candidate' };
    const totals = { candidate: { searches: 0, nodes: 0, ms: 0 } };
    const result = play({ fen: 'W:Wc3:Bb4' }, player, player, 1, totals);
    assert.equal(result.forcedMoves, 1);
    assert.equal(result.moves.length, 1);
    assert.equal(totals.candidate.searches, 0);
});

test('parallel tuner merge restores deterministic opening-pair order and exact totals', () => {
    const game = (opening, color, points) => ({ opening, openingSourceGame: opening,
        candidateColor: color, points, result: points === 1 ? '1-0' : points === 0 ? '0-1' : '1/2-1/2',
        reason: 'test', plies: 2 });
    const speed = n => ({ baseline: { searches: n, nodes: n * 10, ms: n * 2 },
        candidate: { searches: n, nodes: n * 20, ms: n * 2 } });
    const reports = [
        { games: [game(1, 'white', 1), game(1, 'black', 0)], speed: speed(2) },
        { games: [game(1, 'white', 0.5), game(1, 'black', 1)], speed: speed(3) },
    ];
    const options = { kind: 'search', candidate: 'plus.json', candidateSha256: 'plus',
        baselineFile: 'minus.json', baselineSha256: 'minus', evalFile: 'eval.json', evalSha256: 'eval',
        depth: 64, timeMs: 250, maxGames: 4, openingPly: 8, openingSplit: { mode: 'train' },
        seed: 1, maxPly: 160, elo0: -5, elo1: 20, alpha: 0.05, beta: 0.05 };
    const merged = mergeReports(options, reports, [[0], [1]]);
    assert.equal(merged.games.length, 4);
    assert.deepEqual(merged.games.map(value => [value.opening, value.candidateColor]),
        [[1, 'white'], [1, 'black'], [2, 'white'], [2, 'black']]);
    assert.deepEqual([merged.wins, merged.draws, merged.losses], [2, 1, 1]);
    assert.equal(merged.speed.candidate.searches, 5);
    assert.equal(merged.harnessWorkers, 2);
});

test('search promotion fails closed and is bound to candidate and baseline hashes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-promote-'));
    const baseline = path.join(dir, 'baseline.json'), candidate = path.join(dir, 'candidate.json');
    const report = path.join(dir, 'report.json');
    const active = require('../config/search-config.json');
    fs.writeFileSync(baseline, JSON.stringify(active));
    fs.writeFileSync(candidate, JSON.stringify({ ...active, aspirationInitialWindow: 28 }));
    const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const data = { format: 'js-russian-draughts-sprt-v2', kind: 'search', timeMs: 250,
        rulesRevision: require('../tablebase.js').RULES_REVISION, openingSplit: { mode: 'validation' },
        evalSha256: hash(path.resolve(__dirname, '..', require('../release-gates.json').eval.file)),
        candidateSha256: hash(candidate), baselineSha256: hash(baseline),
        sprt: { status: 'continue', games: 100, score: 0.52, llr: 0.2 },
        speed: { baseline: { nps: 1000 }, candidate: { nps: 900 } } };
    fs.writeFileSync(report, JSON.stringify(data));
    assert.throws(() => promote(report, candidate, baseline), /gate is closed/);
    data.sprt.status = 'accepted-h1'; fs.writeFileSync(report, JSON.stringify(data));
    assert.doesNotThrow(() => promote(report, candidate, baseline));
    const promoted = JSON.parse(fs.readFileSync(baseline, 'utf8'));
    assert.equal(promoted.aspirationInitialWindow, 28);
    assert.equal(promoted.format, 'js-russian-draughts-search-v4');
});
