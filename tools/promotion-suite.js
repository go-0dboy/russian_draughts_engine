'use strict';

const fs = require('node:fs');
const { readGames, replayGame } = require('../pdn');
const { formatPosition, parsePosition } = require('../notation');
const { MoveList, generateAllMoves, decodeMove64, move64ToString } = require('../movegen');
const { TablebaseSet } = require('../tablebase-set');
const { sha256 } = require('./sprt-match');

const corpus = 'data/pdn/russian2012.pdn';
const manifest = 'tablebases/endgames-compact/tablebases.json';

function moves(p) {
    const list = new MoveList();
    generateAllMoves(p, p.sideToMove, list);
    return Array.from({ length: list.count }, (_, i) => {
        const lo = list.lo[i], hi = list.hi[i];
        return { lo, hi, ...decodeMove64(lo, hi), text: move64ToString(lo, hi) };
    });
}

function after(p, m) {
    const q = p.copy();
    q.doMove64(m.lo, m.hi);
    return q;
}

function classify(p, tb) {
    const legal = moves(p);
    if (legal.length < 2) return [];
    const root = tb.probeScore(p);
    if (!root || root.wdl < 0) return [];
    for (const m of legal) {
        m.child = after(p, m);
        const probe = tb.probeScore(m.child);
        if (!probe) return [];
        m.wdl = probe.wdl === 0 ? 0 : -probe.wdl;
    }
    const best = legal.filter(m => m.wdl === root.wdl);
    if (!best.length || best.length === legal.length) return [];
    const result = {};
    for (const m of legal) {
        const good = m.wdl === root.wdl;
        const replies = moves(m.child);
        const takes = r => r.hi & (1 << m.to);
        if (good && m.promo && !replies.some(takes)) result.free = [m];
        if (!good && (m.promo || ((p.b[p.sideToMove * 2] & (1 << m.from)) &&
            (m.to >> 2) === (p.sideToMove ? 6 : 1)))) {
            const stop = replies.find(r => takes(r) && tb.probeScore(after(m.child, r))?.wdl === m.wdl);
            if (stop) result.intercept = [m, stop];
        }
        if (good && !m.capture && replies.length && replies.every(takes)) {
            const lines = replies.map(r => {
                const q = after(m.child, r);
                const promo = moves(q).find(n => n.promo && tb.probeScore(after(q, n))?.wdl === -root.wdl);
                return promo && [m, r, promo];
            });
            if (lines.every(Boolean)) result.sacrifice = lines[0];
        }
    }
    return Object.entries(result).map(([group, line]) => ({ group, line: line.map(m => m.text),
        wdl: root.wdl, best: best.map(m => m.text), outcomes: Object.fromEntries(legal.map(m => [m.text, m.wdl])) }));
}

async function build() {
    const tb = TablebaseSet.load(manifest);
    let gameId = 0;
    const cases = [];
    for await (const game of readGames(corpus)) {
        gameId++;
        const batch = [];
        const replay = replayGame(game, (pos, move, ply) => {
            if (pos.pieceCount[0] + pos.pieceCount[1] > 4) return;
            const fen = formatPosition(pos);
            for (const item of classify(parsePosition(fen), tb))
                batch.push({ gameId, ply: ply + 1, fen, played: move64ToString(move.lo, move.hi), ...item });
        });
        if (replay.ok) cases.push(...batch);
    }
    tb.close();
    const suite = { format: 'promotion-v1', games: gameId, pdnSha256: sha256(corpus),
        manifestSha256: sha256(manifest), cases: select(cases) };
    fs.writeFileSync('test/promotions.json', JSON.stringify(suite, null, 2) + '\n');
}

function key(fen) {
    const p = parsePosition(fen);
    const pieces = [];
    for (let i = 0; i < 32; i++) {
        const piece = p.getPiece(i);
        if (piece) pieces.push(p.sideToMove ? [31 - i, ((piece - 1) ^ 2) + 1] : [i, piece]);
    }
    return JSON.stringify(p.sideToMove ? pieces.reverse() : pieces);
}

function select(pool) {
    const games = new Set(), positions = new Set(), cases = [];
    for (const group of ['sacrifice', 'intercept', 'free']) {
        for (const color of ['W', 'B']) {
            const candidates = pool.filter(x => x.group === group && x.fen[0] === color);
            // Spread sources across the corpus independently of any engine score.
            candidates.sort((a, b) => (a.gameId * 7919 % 109621) - (b.gameId * 7919 % 109621));
            let n = 0;
            for (const item of candidates) {
                const id = key(item.fen);
                if (games.has(item.gameId) || positions.has(id)) continue;
                positions.add(id);
                games.add(item.gameId);
                cases.push({ split: n % 3 === 2 ? 'holdout' : 'dev', ...item });
                if (++n === 15) break;
            }
            if (n !== 15) throw Error('Insufficient distinct positions for ' + group + color);
        }
    }
    return cases;
}

module.exports = { classify, key, select, moves, after };
if (require.main === module) build().catch(e => { console.error(e); process.exitCode = 1; });
