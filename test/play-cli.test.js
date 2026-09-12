'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Position } = require('../position.js');
const { parsePosition, findLegalMove, formatPdnMove } = require('../notation.js');
const { readGames, replayGame } = require('../pdn.js');
const { Engine } = require('../engine.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { BLACK } = require('../types.js');
const { parseArgs, resolveConsoleMove, serializePdnGame, appendPdnGame,
    selectGameTablebase, findEngineMove, runConsoleGame, searchAnnotation } = require('../play-cli.js');

const CLOSED_GATES = {
    book: { enabled: false }, eval: { enabled: false }, tablebase: { enabled: false },
    threads: { enabled: false, default: 1, mode: 'root' },
};

test('console move parser accepts full, compact and file-short quiet moves', () => {
    const pos = new Position(); pos.initializePosition();
    const moves = ['c3-d4', 'c3d4', 'cd4'].map(text => resolveConsoleMove(pos, text));
    assert.ok(moves.every(Boolean));
    assert.deepEqual(moves.map(move => [move.lo, move.hi]), Array(3).fill([moves[0].lo, moves[0].hi]));
    assert.ok(moves.every(move => move.pdn === 'c3-d4'));
});

test('console parser accepts both Russian capture separators', () => {
    const pos = parsePosition('W:We5:Bd4');
    const colon = resolveConsoleMove(pos, 'e5:c3'), cross = resolveConsoleMove(pos, 'e5xc3');
    assert.ok(colon && cross);
    assert.deepEqual([colon.lo, colon.hi], [cross.lo, cross.hi]);
    assert.equal(colon.pdn, 'e5:c3');
});

test('engine plays a sole mandatory capture without starting search', async () => {
    const position = parsePosition('W:Wc3:Bb4');
    const engine = { position, search() { throw new Error('search must not run'); } };
    const result = await findEngineMove(engine, { mode: 'depth', depth: 20 }, CLOSED_GATES);
    assert.equal(result.forced, true);
    assert.equal(result.nodes, 0);
    assert.equal(formatPdnMove(position, result.moveLo, result.moveHi), 'c3:a5');
});

test('public engine API also returns a sole legal move without search', () => {
    const engine = new Engine({ tablebase: false, book: false, evalFile: false });
    engine.setPosition('W:Wc3:Bb4');
    engine.searcher.search = () => { throw new Error('search must not run'); };
    const result = engine.search({ depth: 64, timeMs: 250 });
    assert.equal(result.forced, true);
    assert.equal(result.bestMove.startsWith('c3xa5'), true);
    assert.equal(result.nodes, 0);
});

test('console accepts a gated classical EvalFile instead of assuming NNUE', async () => {
    const engine = new Engine({ tablebase: false, book: false, evalFile: false });
    const evalFile = path.resolve(__dirname, '../models/eval-strategic-domain-v1.json');
    const gates = { ...CLOSED_GATES, eval: { enabled: true, file: evalFile } };
    const result = await runConsoleGame({ color: 'black', depth: 1, autoTablebase: false,
        output: { write() {} }, readline: { question: async () => 'выход' }, engine, gates });
    assert.equal(result.aborted, true);
    assert.equal(result.moves.length, 1);
    assert.equal(engine.evalFile, evalFile);
    assert.equal(engine.nnue, null);
    assert.equal(typeof engine.classicalEvaluator, 'function');
});

test('PDN formatter reconstructs a complete multi-capture route', () => {
    const pos = parsePosition('W:Wa1:Bb2,d4');
    const move = findLegalMove(pos, 'a1:c3:e5');
    assert.ok(move);
    assert.equal(formatPdnMove(pos, move.lo, move.hi), 'a1:c3:e5');
});

test('every generated move stays identical after PDN formatting and parsing', () => {
    const pos = new Position(), list = new MoveList(), parsedList = new MoveList();
    pos.initializePosition();
    for (let ply = 0; ply < 160; ply++) {
        generateAllMoves(pos, pos.sideToMove, list);
        if (!list.count) break;
        for (let index = 0; index < list.count; index++) {
            const text = formatPdnMove(pos, list.lo[index], list.hi[index]);
            const parsed = findLegalMove(pos, text, parsedList);
            assert.ok(parsed, `${text} at ply ${ply}`);
            assert.equal(parsed.lo, list.lo[index], `${text} lo at ply ${ply}`);
            assert.equal(parsed.hi, list.hi[index], `${text} hi at ply ${ply}`);
        }
        const selected = (ply * 17 + 3) % list.count;
        pos.doMove64(list.lo[selected], list.hi[selected]);
    }
});

test('finished console games append as replayable PDN 3.0 records', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-console-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'games.pdn');
    const game = { moves: ['c3-d4', 'b6-c5'], result: '1-0', reason: 'resignation',
        white: 'Player "One"', black: 'JS Russian Draughts', control: 'depth 8',
        date: new Date(2026, 8, 5) };
    appendPdnGame(filename, game);
    appendPdnGame(filename, { ...game, result: '1/2-1/2', reason: 'draw agreement' });
    const games = [];
    for await (const parsed of readGames(filename)) games.push(parsed);
    assert.equal(games.length, 2);
    assert.equal(games[0].headers.GameType, '25,W,8,8,A0,0');
    assert.equal(games[0].headers.White, 'Player "One"');
    assert.equal(replayGame(games[0]).ok, true);
    assert.throws(() => serializePdnGame({ ...game, result: '*' }), /не сохраняется/);
});

test('console PDN preserves structured search annotations without breaking replay', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-console-annotations-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'annotated.pdn');
    const blackComment = searchAnnotation({ score: -125, depth: 10, timeMs: 250.4,
        nodes: 12345, qnodes: 234, nps: 49000, ttHits: 90, tbHits: 3, cutoffs: 45,
        hashfull: 12, pvText: ['b6-c5', 'd4:b6'] }, BLACK, 7);
    appendPdnGame(filename, { moves: [
        { pdn: 'c3-d4', comment: '[%source human] [%evalWhite +15] [%depth 0] [%nodes 0]' },
        { pdn: 'b6-c5', comment: blackComment },
    ], result: '1/2-1/2', reason: 'draw agreement', white: 'Human', black: 'Engine',
    control: 'movetime 250 ms', date: new Date(2026, 8, 5) });
    const games = [];
    for await (const game of readGames(filename)) games.push(game);
    assert.equal(games[0].headers.EngineAnnotations.startsWith('v1;'), true);
    assert.equal(games[0].annotations[0].evalWhite, 15);
    assert.equal(games[0].annotations[1].evalWhite, 125);
    assert.equal(games[0].annotations[1].scoreStm, -125);
    assert.equal(games[0].annotations[1].nodes, 12345);
    assert.equal(games[0].annotations[1].pv, 'b6-c5 d4:b6');
    assert.equal(replayGame(games[0]).ok, true);
});

test('console game automatically selects the widest completed tablebase catalog', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-console-tb-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const largeDir = path.join(directory, 'tablebases', 'endgames-large');
    fs.mkdirSync(largeDir, { recursive: true });
    const catalog = path.join(largeDir, 'tablebases.json');
    fs.writeFileSync(catalog, JSON.stringify({
        format: 'js-russian-draughts-tablebase-set-v2', rulesRevision: 2, maxPieces: 6 }));
    fs.writeFileSync(path.join(directory, 'release-gates.large.json'), JSON.stringify({
        tablebase: { enabled: true, file: catalog, maxPieces: 6 }
    }));
    const selected = selectGameTablebase({}, { tablebase: { enabled: true,
        file: path.join(directory, 'small.jstb'), maxPieces: 3 } }, directory);
    assert.equal(selected.file, catalog);
    assert.equal(selected.maxPieces, 6);
    assert.equal(parseArgs(['--tablebase', catalog, '--tablebase-cache-mb', '128']).tablebaseFile, catalog);
    assert.throws(() => parseArgs(['--tablebase', catalog, '--no-tablebase']), /несовместимы/);
});

test('resignation completes and saves, while exit does not save a game', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-console-flow-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filename = path.join(directory, 'games.pdn');
    const output = { write() {} };
    const resignEngine = new Engine({ tablebase: false });
    const resigned = await runConsoleGame({ color: 'white', depth: 1, gamesFile: filename, autoTablebase: false,
        date: new Date(2026, 8, 5), output, readline: { question: async () => 'сдаюсь' },
        engine: resignEngine, gates: CLOSED_GATES });
    assert.equal(resigned.saved, true);
    assert.equal(resigned.result, '0-1');
    const size = fs.statSync(filename).size;

    const exitEngine = new Engine({ tablebase: false });
    const aborted = await runConsoleGame({ color: 'white', depth: 1, gamesFile: filename, autoTablebase: false,
        output, readline: { question: async () => 'выход' }, engine: exitEngine, gates: CLOSED_GATES });
    assert.equal(aborted.saved, false);
    assert.equal(fs.statSync(filename).size, size);
});
