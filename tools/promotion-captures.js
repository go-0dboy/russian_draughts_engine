'use strict';

const fs = require('node:fs');
const { readGames, replayGame } = require('../pdn');
const { formatPosition, parsePosition } = require('../notation');
const { move64ToString } = require('../movegen');
const { TablebaseSet } = require('../tablebase-set');
const { moves, after, key } = require('./promotion-suite');
const { sha256 } = require('./sprt-match');
const original = require('../test/promotions.json');

const corpus = 'data/pdn/russian2012.pdn';
const manifest = 'tablebases/endgames-compact/tablebases.json';

// Each edge removes material. Reject the entire root if any leaf is unknown.
function solve(p, tb) {
    if (p.pieceCount[0] + p.pieceCount[1] <= 4) {
        const hit = tb.probeScore(p);
        return hit && { wdl: hit.wdl, line: [] };
    }
    const legal = moves(p);
    if (!legal[0]?.capture) return null;
    const branches = [];
    for (const m of legal) {
        const child = solve(after(p, m), tb);
        if (!child) return null;
        branches.push({ wdl: -child.wdl || 0, line: [m.text, ...child.line] });
    }
    const wdl = Math.max(...branches.map(b => b.wdl));
    return { wdl, line: branches.find(b => b.wdl === wdl).line, branches };
}

function classify(p, tb) {
    const tree = solve(p, tb);
    if (!tree?.branches || tree.branches.length < 2) return null;
    const { branches, wdl } = tree;
    const outcomes = Object.fromEntries(branches.map(b => [b.line[0], b.wdl]));
    const best = Object.keys(outcomes).filter(m => outcomes[m] === wdl);
    if (best.length === Object.keys(outcomes).length) return null;
    const example = branches.find(b => b.line.some(m => m.includes('[D]')));
    if (!example) return null;
    return { wdl, best, outcomes, line: example.line };
}

async function build() {
    if (sha256(corpus) !== original.pdnSha256 || ![
        sha256(manifest), JSON.parse(fs.readFileSync(manifest, 'utf8')).sourceManifestSha256
    ].includes(original.manifestSha256))
        throw Error('Expected the original promotion corpus and tablebase manifest');
    const tb = TablebaseSet.load(manifest);
    const games = new Set(original.cases.map(x => x.gameId));
    const pool = [];
    let gameId = 0;
    try {
        for await (const game of readGames(corpus)) {
            if (games.has(++gameId)) continue;
            const batch = [];
            const replay = replayGame(game, (p, m, ply) => {
                const pieces = p.pieceCount[0] + p.pieceCount[1];
                if (!m.hi || pieces < 5 || pieces > 9) return;
                const fen = formatPosition(p);
                const label = classify(parsePosition(fen), tb);
                if (label) batch.push({ gameId, ply: ply + 1, pieces, fen,
                    played: move64ToString(m.lo, m.hi), ...label });
            });
            if (replay.ok) pool.push(...batch);
        }
    } finally { tb.close(); }
    save(pool);
}

function save(pool) {
    const games = new Set(), positions = new Set(), cases = [];
    const counts = { W: 0, B: 0 };
    for (const item of pool) {
        const id = key(item.fen);
        if (games.has(item.gameId) || positions.has(id)) continue;
        games.add(item.gameId);
        positions.add(id);
        const split = ++counts[item.fen[0]] % 3 === 0 ? 'holdout' : 'dev';
        cases.push({ group: 'capture', split, ...item });
    }
    if (!cases.length) throw Error('No verified captures');
    const suite = { format: 'promotion-captures-v1', pdnSha256: original.pdnSha256,
        manifestSha256: original.manifestSha256, cases };
    fs.writeFileSync('test/promotion-captures.json', JSON.stringify(suite, null, 2) + '\n');
    console.log(counts);
}

module.exports = { classify, save };
if (require.main === module) build().catch(e => { console.error(e); process.exitCode = 1; });
