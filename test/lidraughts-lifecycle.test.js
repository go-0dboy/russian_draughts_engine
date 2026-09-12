'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { NativeBot } = require('../lidraughts.js');

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
function offer(id, opponent = 'human') {
    return { id, variant: { key: 'russian' }, speed: 'blitz', rated: false,
        challenger: { id: opponent }, timeControl: { limit: 300, increment: 0 } };
}
function setup() {
    const config = { concurrency: 1, logLevel: 'quiet', engine: { hashMb: 1 },
        challenge: { variants: ['russian'], speeds: ['blitz'], modes: ['casual'],
            acceptBots: true, minBaseSeconds: 30, maxBaseSeconds: 3600,
            minIncrementSeconds: 0, maxIncrementSeconds: 60 } };
    const accepted = [], declined = [];
    const api = { async playing() { return { nowPlaying: [] }; },
        async accept(id) { accepted.push(id); },
        async decline(id) { declined.push(id); } };
    const bot = new NativeBot(config, api);
    bot.profile = { id: 'bot' };
    return { bot, api, config, accepted, declined };
}

test('rematch changes game ID, releases reservation, and accepts next offer during PDN export', async () => {
    const { bot, api, config, accepted, declined } = setup();
    const exporting = deferred(), finishExport = deferred();
    config.gamesFile = 'unused-in-this-test.pdn';
    api.stream = async (endpoint, handle) => {
        await handle({ type: 'gameFull', variant: { key: 'russian' }, initialFen: 'startpos',
            white: { id: 'human' }, black: { id: 'bot' },
            state: { type: 'gameState', moves: '', status: 'started' } });
        assert.equal(bot.reserved.size, 0, 'new gameFull consumes old-ID rematch reservation');
        // LiDraughts may end the stream without a terminal gameState.
    };
    api.exportGame = async () => {
        exporting.resolve();
        await finishExport.promise;
        throw new Error('test export failure; no file is written');
    };
    await bot.handleChallenge(offer('previous-game'));
    bot.startGame('rematch-new-id');
    const task = bot.games.get('rematch-new-id');
    try {
        await exporting.promise;
        assert.equal(bot.games.size, 1, 'cleanup/export is still pending');
        assert.equal(bot.activeGames.size, 0, 'completed game no longer consumes a slot');
        await bot.handleChallenge(offer('next-challenge'));
        assert.deepEqual(accepted, ['previous-game', 'next-challenge']);
        assert.deepEqual(declined, []);
    } finally { finishExport.resolve(); await task; }
    assert.equal(bot.games.size, 0);
});

test('server confirms completion before local stream closes: rematch is accepted', async () => {
    const { bot, accepted } = setup();
    bot.activeGames.add('old-game');
    bot.games.set('old-game', Promise.resolve());
    await bot.handleChallenge(offer('old-game'));
    assert.deepEqual(accepted, ['old-game']);
});

test('duplicate offers do not decline their own reservation; another offer stays limited', async () => {
    const { bot, accepted, declined } = setup();
    await Promise.all([bot.handleChallenge(offer('one')), bot.handleChallenge(offer('one')),
        bot.handleChallenge(offer('two'))]);
    assert.deepEqual(accepted, ['one']);
    assert.deepEqual(declined, ['two']);
});

test('server reconciliation binds rematch by opponent and preserves a genuinely active slot', async () => {
    const { bot, api, accepted, declined } = setup();
    await bot.handleChallenge(offer('old-id'));
    api.playing = async () => ({ nowPlaying: [{ gameId: 'new-id',
        variant: { key: 'russian' }, opponent: { id: 'human' } }] });
    await bot.handleChallenge(offer('other'));
    assert.equal(bot.reserved.size, 0);
    assert.deepEqual([...bot.activeGames], ['new-id']);
    assert.deepEqual(declined, ['other']);
    api.playing = async () => ({ nowPlaying: [] });
    await bot.handleChallenge(offer('after-finish'));
    assert.deepEqual(accepted, ['old-id', 'after-finish']);
});

test('unrelated game cannot consume accepted reservation; unstarted reservation expires', async () => {
    const { bot, accepted } = setup();
    await bot.handleChallenge(offer('pending'));
    bot.bindReservation('another-game', 'another-human', 'russian');
    assert.equal(bot.reserved.size, 1);
    bot.reserved.get('pending').createdAt -= 60001;
    await bot.handleChallenge(offer('fresh'));
    assert.deepEqual(accepted, ['pending', 'fresh']);
    assert.deepEqual([...bot.reserved.keys()], ['fresh']);
});

test('failed accept does not permanently occupy a slot', async () => {
    const { bot, api, accepted } = setup();
    api.accept = async () => { throw new Error('accept failed'); };
    await assert.rejects(bot.handleChallenge(offer('failed')), /accept failed/);
    assert.equal(bot.reserved.size, 0);
    api.accept = async id => accepted.push(id);
    await bot.handleChallenge(offer('retry'));
    assert.deepEqual(accepted, ['retry']);
});
