'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const { play, validateGame, aggregate } = require('./parallel-match');

async function controls(dir) {
    const options = { depth: 4, threads: 1, maxGames: 100, maxPly: 200, timeMs: null };
    const settings = { hashMb: 4, book: false, tablebase: false };
    const openings = Array.from({ length: 50 }, (_, i) => {
        const file = 'reports/blockade-server-20261226/reports/blockade-confirm/pair-' + String(i).padStart(6,'0') + '.json';
        return { fen: JSON.parse(fs.readFileSync(file)).pair.games[0].opening };
    });
    assert.equal(new Set(openings.map(x => x.fen)).size, 50);
    fs.mkdirSync(dir, { recursive: true });
    const report = { options, settings, node: process.version };
    for (const depth of [4, 1]) {
        const baseline = new Engine(settings), candidate = new Engine(settings);
        const search = baseline.search.bind(baseline);
        baseline.search = opts => search({ ...opts, depth });
        const pairs = [];
        for (const [index, opening] of openings.entries()) {
            const games = [];
            for (const reverse of [false, true]) {
                const file = dir + '/' + depth + '-' + index + '-' + Number(reverse) + '.json';
                if (!fs.existsSync(file)) {
                    const game = await play(opening, reverse, options, baseline, candidate);
                    fs.writeFileSync(file, JSON.stringify(game), { flag: 'wx' });
                }
                const game = JSON.parse(fs.readFileSync(file));
                validateGame(game, opening, reverse, options);
                assert(game.moves.every(m => m.forced || m.depth <= (m.player === "baseline" ? depth : 4)));
                games.push(game);
            }
            if (depth === 4) {
                const line = g => g.moves.map(m => [m.lo,m.hi]);
                assert.deepEqual(line(games[0]), line(games[1]));
            }
            pairs.push({ index, games });
        }
        const r = aggregate(pairs, options);
        report['depth4vs' + depth] = { wins:r.wins, draws:r.draws, losses:r.losses,
            bins:r.pairedSequential.pentanomial, capped:r.maxPlyDraws };
        assert(depth === 4 ? r.wins === r.losses : r.wins > r.losses);
    }
    console.log(JSON.stringify(report, null, 2));
}
controls(process.argv[2] || 'reports/2-3-controls-v2').catch(e => { console.error(e); process.exitCode = 1; });
