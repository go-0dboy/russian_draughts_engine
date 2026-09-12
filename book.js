'use strict';

const fs = require('node:fs');
const { readGames, replayGame } = require('./pdn.js');
const { RULES_REVISION } = require('./tablebase.js');

function positionKey(pos) { return `${pos.key >>> 0}:${pos.keyHi >>> 0}`; }
function moveKey(move) { return `${move.lo >>> 0}:${move.hi >>> 0}`; }

function whiteResult(result) {
    if (result === '2-0' || result === '1-0') return 1;
    if (result === '0-2' || result === '0-1') return -1;
    if (result === '1-1' || result === '1/2-1/2') return 0;
    return null;
}

async function buildBook(filename, options = {}) {
    const maxPly = options.maxPly || 20;
    const minGames = options.minGames || 3;
    const lateFromPly = options.lateFromPly ?? maxPly;
    const lateMinGames = options.lateMinGames || minGames;
    const table = new Map();
    const split = options.split || 'all', validationModulo = options.validationModulo || 10;
    const validationFold = options.validationFold || 0;
    let games = 0, eligible = 0, accepted = 0;
    for await (const game of readGames(filename)) {
        const gameIndex = games++;
        const validation = gameIndex % validationModulo === validationFold;
        if (split === 'train' && validation || split === 'validation' && !validation) continue;
        eligible++;
        const outcome = whiteResult(game.result);
        if (outcome == null || game.headers.FEN) continue;
        const replay = replayGame(game, (pos, move, ply) => {
            if (ply >= maxPly) return;
            const key = positionKey(pos);
            let entry = table.get(key);
            if (!entry) table.set(key, entry = { moves: new Map(), firstPly: ply });
            else entry.firstPly = Math.min(entry.firstPly, ply);
            const mk = moveKey(move);
            let stat = entry.moves.get(mk);
            if (!stat) entry.moves.set(mk, stat = { lo: move.lo | 0, hi: move.hi | 0,
                games: 0, wins: 0, draws: 0, losses: 0 });
            const perspective = pos.sideToMove === 0 ? outcome : -outcome;
            stat.games++;
            if (perspective > 0) stat.wins++;
            else if (perspective < 0) stat.losses++;
            else stat.draws++;
        });
        if (replay.ok) accepted++;
    }
    const positions = Object.create(null);
    for (const [key, entry] of table) {
        const threshold = entry.firstPly >= lateFromPly ? lateMinGames : minGames;
        const kept = [...entry.moves.values()].filter(m => m.games >= threshold)
            .sort((a, b) => b.games - a.games || b.wins - a.wins || (a.lo >>> 0) - (b.lo >>> 0));
        if (kept.length) positions[key] = kept;
    }
    return { format: 'js-russian-draughts-book-v1', rulesRevision: RULES_REVISION,
        maxPly, minGames, lateFromPly, lateMinGames, games, eligible, accepted,
        trainingSplit: { mode: split, validationModulo, validationFold }, positions };
}

class OpeningBook {
    constructor(data) {
        if (!data || data.format !== 'js-russian-draughts-book-v1') throw new Error('Unsupported opening book');
        if (data.rulesRevision !== RULES_REVISION)
            throw new Error(`Opening book rules revision ${data.rulesRevision ?? 'missing'}; expected ${RULES_REVISION}`);
        this.data = data;
    }
    static load(filename) { return new OpeningBook(JSON.parse(fs.readFileSync(filename, 'utf8'))); }
    probe(pos, randomness = 0) {
        const moves = this.data.positions[positionKey(pos)];
        if (!moves || !moves.length) return null;
        let best = moves[0], bestValue = -Infinity;
        for (const move of moves) {
            const value = (move.wins + 0.5 * move.draws + 1) / (move.games + 2)
                + (randomness ? Math.random() * randomness : 0);
            if (value > bestValue) { bestValue = value; best = move; }
        }
        return { lo: best.lo | 0, hi: best.hi | 0, games: best.games, score: bestValue };
    }
}

module.exports = { positionKey, whiteResult, buildBook, OpeningBook };
