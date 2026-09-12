'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { initialPosition, synchronizeMoves, moveSegments, challengeDecision,
    LiDraughtsApi, NativeBot, readNdjson, redact, allowedVariant } = require('../lidraughts.js');
const { formatPosition } = require('../notation.js');
const { SearchWorker } = require('../lidraughts.js');

test('native connector converts a complete multi-capture to API segments', () => {
    assert.deepEqual(moveSegments('a1:c3:e5'), ['2922', '2215']);
    assert.deepEqual(moveSegments('g3-f4'), ['2419']);
});

test('game state accepts joined and segmented multi-capture atomically', () => {
    const joined = initialPosition('W:WKa1:Bb2,d4');
    const beforeJoined = formatPosition(joined);
    const one = synchronizeMoves(joined, '292215');
    assert.equal(one.complete, false);
    assert.equal(one.transient, true);
    assert.equal(one.consumed, 0);
    assert.equal(formatPosition(joined), beforeJoined);

    const segmented = initialPosition('W:WKa1:Bb2,d4');
    const before = formatPosition(segmented);
    const partial = synchronizeMoves(segmented, '2922');
    assert.equal(partial.complete, false);
    assert.equal(formatPosition(segmented), before);
    const full = synchronizeMoves(segmented, '2922 2215');
    assert.equal(full.complete, true);
    assert.equal(full.consumed, 2);
    assert.notEqual(formatPosition(segmented), beforeJoined);
});

test('problem game replay stays synchronized through consecutive captures', () => {
    const position = initialPosition('W:W21,22,23,24,25,26,27,28,29,30,31,32:'
        + 'B1,2,3,4,5,6,7,8,9,10,11,12:H0:F1');
    const beforeLastJump = '2419 1115 2824 0711 2217 0914 2522 0609 1713 1417 1306 0209 2213';
    const partial = synchronizeMoves(position, beforeLastJump);
    assert.equal(partial.complete, false);
    assert.equal(partial.consumed, 12);
    const complete = synchronizeMoves(position, `${beforeLastJump} 1306`, partial.consumed);
    assert.equal(complete.complete, true);
    assert.equal(complete.consumed, 14);
    assert.match(formatPosition(position), /^B:/);
});

test('replay groups two executed jumps into a complete legal capture', () => {
    const position = initialPosition('W:WKa1:Bb2,d4');
    const resolved = synchronizeMoves(position, '2922 2215');
    assert.equal(resolved.complete, true);
    assert.equal(resolved.consumed, 2);
    assert.deepEqual(resolved.applied, ['a1:c3:e5']);
});

test('xwjmZjlf history consumes 0918 1827 as one complete bot capture', () => {
    const position = initialPosition('W:W21,22,23,24,25,26,27,28,29,30,31,32:'
        + 'B1,2,3,4,5,6,7,8,9,10,11,12:H0:F1');
    const moves = '2218 1116 2522 0913 1814 1017 2114 0609 2318 1620 2419 '
        + '0711 2723 0206 2925 1115 1910 0615 1811 0918 1827 3124';
    const replay = synchronizeMoves(position, moves);
    assert.equal(replay.complete, true);
    assert.equal(replay.consumed, 22);
    assert.equal(replay.applied[19], 'b6:d4:f2');
    assert.equal(replay.applied[20], 'e1:g3');
    assert.match(formatPosition(position), /^B:/);
});

// Reconstructed from the public game and the server's UciDump/Move.uci:
// a historical first jump retains its future landing route, even after the
// subsequent jump tokens have been appended. This is not a raw stream capture.
const XW_PREFIX = '2218 1116 2522 0913 1814 1017 2114 0609 2318 1620 2419 '
    + '0711 2723 0206 2925 1115 1910 0615 1811';
const XW_HISTORY = `${XW_PREFIX} 091827 1827 3124`;
const XW_FEN = 'B:Wf6,c3,g3,b2,d2,h2,c1,g1:Bb8,f8,h8,a7,g7,h6,a5,h4';

test('server history retains route suffix on the first jump after completion', () => {
    const position = initialPosition('startpos');
    const replay = synchronizeMoves(position, XW_HISTORY);
    assert.equal(replay.consumed, 22);
    assert.equal(replay.complete, true);
    assert.deepEqual(replay.applied.slice(-2), ['b6:d4:f2', 'e1:g3']);
    assert.equal(formatPosition(position), XW_FEN);
});

test('incremental stream and restart yield identical board after route-bearing history', () => {
    const position = initialPosition('startpos');
    let state = synchronizeMoves(position, XW_PREFIX);
    assert.equal(state.consumed, 19);
    const before = formatPosition(position);
    state = synchronizeMoves(position, `${XW_PREFIX} 091827`, state.consumed);
    assert.equal(state.consumed, 19);
    assert.equal(formatPosition(position), before);
    state = synchronizeMoves(position, `${XW_PREFIX} 091827 1827`, state.consumed);
    assert.equal(state.consumed, 21);
    assert.deepEqual(state.applied, ['b6:d4:f2']);
    state = synchronizeMoves(position, XW_HISTORY, state.consumed);
    assert.equal(state.consumed, 22);
    assert.equal(formatPosition(position), XW_FEN);
    const repeated = synchronizeMoves(position, XW_HISTORY, state.consumed);
    assert.deepEqual(repeated.applied, []);
    assert.equal(formatPosition(position), XW_FEN);
});

test('three-jump server route prefixes are applied once, only after completion', () => {
    const position = initialPosition('W:Wa1:Bb2,d4,f6');
    const before = formatPosition(position);
    for (const moves of ['29221508', '29221508 221508']) {
        const pending = synchronizeMoves(position, moves);
        assert.equal(pending.consumed, 0);
        assert.equal(pending.complete, false);
        assert.equal(formatPosition(position), before);
    }
    const done = synchronizeMoves(position, '29221508 221508 1508');
    assert.equal(done.complete, true);
    assert.equal(done.consumed, 3);
    assert.deepEqual(done.applied, ['a1:c3:e5:g7']);
});

test('bot resumes black turn from route-bearing gameFull and submits one legal move', async () => {
    const sent = [];
    const config = { challenge: { variants: ['russian'] }, logLevel: 'quiet',
        engine: { hashMb: 1, maxDepth: 2, minThinkMs: 10, maxThinkMs: 50,
            moveOverheadMs: 0, useBook: false } };
    const api = {
        async stream(endpoint, handle) {
            await handle({ type: 'gameFull', variant: { key: 'russian' },
                initialFen: 'startpos', white: { id: 'human' }, black: { id: 'bot' },
                state: { type: 'gameState', moves: XW_HISTORY, status: 'started' } });
            await handle({ type: 'gameState', moves: XW_HISTORY, status: 'started' });
            await handle({ type: 'gameState', moves: XW_HISTORY, status: 'resign' });
        },
        async move(id, uci) { sent.push(uci); },
    };
    const bot = new NativeBot(config, api);
    bot.profile = { id: 'bot' };
    await bot.runGame('xwjmZjlf');
    assert.equal(sent.length, 1);
    const p = initialPosition(XW_FEN);
    assert.equal(synchronizeMoves(p, sent.join(' ')).complete, true);
});

test('LiDraughts Russian Forsyth accepts H/F clock suffixes', () => {
    const fen = 'W:W21,22,23,24,25,26,27,28,29,30,31,32:'
        + 'B1,2,3,4,5,6,7,8,9,10,11,12:H7:F19';
    const position = initialPosition(fen);
    assert.equal(formatPosition(position),
        'W:Wa3,c3,e3,g3,b2,d2,f2,h2,a1,c1,e1,g1:Bb8,d8,f8,h8,a7,c7,e7,g7,b6,d6,f6,h6');
    assert.equal(position.reversiblePly, 7);
});

test('challenge policy only accepts configured Russian games', () => {
    const policy = { variants: ['russian'], speeds: ['blitz'], modes: ['casual', 'rated'],
        acceptBots: true, minBaseSeconds: 30, maxBaseSeconds: 600,
        minIncrementSeconds: 0, maxIncrementSeconds: 30 };
    const challenge = { variant: { key: 'russian' }, speed: 'blitz', rated: true,
        timeControl: { limit: 180, increment: 2 }, challenger: { name: 'human' } };
    assert.equal(challengeDecision(challenge, policy, 0, 1).accept, true);
    assert.equal(challengeDecision({ ...challenge, variant: { key: 'standard' } }, policy, 0, 1).reason, 'variant');
    assert.equal(challengeDecision(challenge, policy, 1, 1).reason, 'later');
    assert.equal(allowedVariant({ name: 'Russian' }, policy), true);
    assert.equal(allowedVariant({ key: 'brazilian', name: 'Brazilian' }, policy), false);
});

test('NDJSON reader handles chunk boundaries and keepalive lines', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode('{"type":"challenge"}\n\n{"type":'));
        controller.enqueue(encoder.encode('"gameStart"}\n'));
        controller.close();
    } });
    const values = [];
    await readNdjson(new Response(body), value => values.push(value));
    assert.deepEqual(values.map(value => value.type), ['challenge', 'gameStart']);
});

test('API sends bearer token and correct multi-capture endpoints', async () => {
    const calls = [];
    const api = new LiDraughtsApi({ url: 'https://lidraughts.org', token: 'secret-token-value',
        fetchImpl: async (url, options) => {
            calls.push({ url, options });
            return new Response('', { status: 200 });
        } });
    for (const segment of moveSegments('g1:d4:f6')) await api.move('game/id', segment);
    assert.deepEqual(calls.map(call => new URL(call.url).pathname),
        ['/api/bot/game/game%2Fid/move/3218', '/api/bot/game/game%2Fid/move/1811']);
    assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-token-value');
    assert.equal(redact('secret-token-value').includes('secret-token-value'), false);
});

test('account upgrade uses the dedicated bot endpoint exactly once', async () => {
    const calls = [];
    const api = new LiDraughtsApi({ url: 'https://lidraughts.org', token: 'token',
        fetchImpl: async (url, options) => {
            calls.push({ url, options });
            return new Response('', { status: 200 });
        } });
    await api.upgrade();
    assert.equal(new URL(calls[0].url).pathname, '/api/bot/account/upgrade');
    assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls.length, 1);
});

test('search worker reports whether a mandatory capture is truly unique', async () => {
    const worker = new SearchWorker({ hashMb: 1, book: false, evalFile: false, tablebase: false });
    try {
        const unique = await worker.search({ fen: 'W:Wc3:Bb4', depth: 4,
            timeMs: 50, useBook: false, threads: 1 });
        assert.equal(unique.info.legalMoves, 1);
        assert.equal(unique.info.captureMoves, 1);
        assert.equal(unique.info.forced, true);

        const choice = await worker.search({
            fen: 'W:Wa5,f4,a3,c3,e3,g3,d2,f2,a1,c1,e1,g1:'
                + 'Bb8,d8,f8,h8,a7,e7,b6,d6,f6,h6,e5,b4',
            depth: 2, timeMs: 50, useBook: false, threads: 1 });
        assert.equal(choice.info.legalMoves, 2);
        assert.equal(choice.info.captureMoves, 2);
        assert.equal(choice.info.forced, false);
    } finally { await worker.close(); }
});
