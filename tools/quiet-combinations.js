'use strict';
const fs = require('node:fs');
const { readGames, replayGame } = require('../pdn');
const { formatPosition, parsePosition } = require('../notation');
const { decodeMove64, move64ToString } = require('../movegen');
const { moves, key } = require('./promotion-suite');
const { sha256 } = require('./sprt-match');
const original = require('../test/promotions.json');
const captures = require('../test/promotion-captures.json');
const corpus = 'data/pdn/russian2012.pdn';

async function collect() {
    if (sha256(corpus) !== original.pdnSha256) throw Error('Unexpected PDN');
    const games = new Set([...original.cases, ...captures.cases].map(x => x.gameId));
    const positions = new Set(), pool = [];
    let gameId = 0;
    for await (const game of readGames(corpus)) {
        if (games.has(++gameId)) continue;
        const history = [];
        const replay = replayGame(game, (p, m, ply) => {
            const pieces = p.pieceCount[0] + p.pieceCount[1];
            if (pieces > 14) return;
            const d = decodeMove64(m.lo, m.hi);
            history.push({ pieces, ply: ply + 1, ...d, hi: m.hi, text: move64ToString(m.lo, m.hi),
                fen: pieces >= 5 && !d.capture && !d.promo ? formatPosition(p) : null });
        });
        if (!replay.ok) continue;
        for (let i = 0; i + 4 < history.length; i++) {
            const [a,b,c,d,e] = history.slice(i, i + 5);
            if (!a.fen || !b.fen || !c.fen || !(d.hi & (1 << c.to)) || !e.promo) continue;
            const id = key(a.fen);
            if (positions.has(id) || moves(parsePosition(a.fen)).length < 2) continue;
            positions.add(id);
            pool.push({ gameId, ply: a.ply, pieces: a.pieces, fen: a.fen,
                line: [a,b,c,d,e].map(m => m.text) });
            break;
        }
    }
    console.log(pool.length);
    fs.mkdirSync('reports', { recursive: true });
    fs.writeFileSync('reports/quiet-pool.json', JSON.stringify(pool));
    save(pool);
}

function save(pool) {
    const cases = [];
    for (let pieces = 5; pieces <= 14; pieces++) {
        for (const color of ['W', 'B']) {
            const rows = pool.filter(x => x.pieces === pieces && x.fen[0] === color);
            if (rows.length < 3) throw Error('Insufficient examples');
            for (let i = 0; i < 3; i++)
                cases.push({ split: i === 2 ? 'holdout' : 'dev', ...rows[Math.floor((i + 0.5) * rows.length / 3)] });
        }
    }
    fs.writeFileSync('test/quiet-combinations.json', JSON.stringify({
        format: 'quiet-combinations-v1', pdnSha256: original.pdnSha256, cases
    }, null, 2) + '\n');
}

module.exports = { save };
if (require.main === module) collect().catch(e => { console.error(e); process.exitCode = 1; });
