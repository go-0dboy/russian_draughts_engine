'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const { parsePosition, formatPosition } = require('../notation');
const { digest, validateGame } = require('./parallel-match');
const { moves } = require('./promotion-suite');
const { move64ToString } = require('../movegen');

const profiles = ['baseline', 'selectiveV1', 'extendCapture', 'extendPromotion',
    'protectPromotion', 'protectOffer', 'verifySwing'];
const dir = 'reports/selective-server-20261226/reports/selective-v1';
const read = name => JSON.parse(fs.readFileSync(dir + '/' + name + '.json'));

function pick(game, early = false) {
    const choices = game.moves.map((m, i) => ({ ...m, i }))
        .filter(m => m.player === 'candidate' && !m.forced);
    const clip = n => Math.max(-500, Math.min(500, n));
    const ranked = choices.slice(0, -1).map((m, i) => ({
        ply: m.i + 1, played: m.move, before: m.score, next: choices[i + 1].score,
        drop: clip(m.score) - clip(choices[i + 1].score)
    }));
    if (early) return ranked.find((x, i) => x.before >= -50 && x.next < -50
        && choices[i + 2]?.score < -50);
    return ranked.sort((a,b) => b.drop - a.drop)[0];
}

function extract(early = false) {
    const manifest = read('campaign'), report = read('report');
    assert.equal(manifest.identity, digest(manifest.identityData));
    assert.equal(report.identity, manifest.identity);
    assert.equal(report.completedPairs, 151);
    const cases = [];
    for (let i = 0; i < report.completedPairs; i++) {
        const record = read('pair-' + String(i).padStart(6, '0'));
        assert.equal(record.identity, manifest.identity);
        assert.equal(record.sha256, digest(record.pair));
        assert.equal(record.pair.index, i);
        for (const [reverse, game] of record.pair.games.entries()) {
            if (game.points !== 0) continue;
            validateGame(game, manifest.openings[i], reverse, manifest.identityData.parameters);
            const item = pick(game, early);
            if (!item && early) continue;
            assert.ok(item);
            const p = parsePosition(game.opening);
            const prefix = game.moves.slice(0, item.ply - 1).map(m => [m.lo,m.hi]);
            for (const [lo,hi] of prefix) p.doMove64(lo,hi);
            cases.push({ pair: i, color: game.candidateColor, ...item, fen: formatPosition(p),
                opening: game.opening, prefix });
        }
    }
    if (!early) assert.equal(cases.length, report.losses);
    return cases;
}

function search(item, profile, move) {
    const e = new Engine({ hashMb: 4, book: false, evalFile: 'models/eval-strategic-domain-v1.json',
        tablebaseFile: 'tablebases/endgames-compact/tablebases.json',
        searchOptions: profile === 'baseline' ? {} : { [profile]: true } });
    e.setPosition(item.opening);
    for (const [lo,hi] of item.prefix) e.position.doMove64(lo,hi);
    if (move) e.position.doMove64(move.lo, move.hi);
    const trace = {};
    e.searcher.search(e.position, { depth: move ? 14 : 12, timeMs: 60000, onInfo(r) {
        trace[r.depth] = { name: move64ToString(r.moveLo, r.moveHi), lo: r.moveLo, hi: r.moveHi,
            score: move ? -r.score : r.score, nodes: r.nodes };
    } });
    return trace;
}

function main() {
    const early = process.argv.includes('--early');
    const cases = extract(early);
    const results = [];
    for (const item of cases) {
        const runs = Object.fromEntries(profiles.map(k => [k, search(item, k)]));
        const last = t => t[12] || Object.values(t).at(-1);
        const choices = new Map(Object.values(runs).map(last).map(m => [m.name,m]));
        choices.set(item.played, moves(parsePosition(item.fen)).find(m => m.text === item.played));
        const review = {};
        if (choices.size > 1) for (const [name, m] of choices)
            review[name] = search(item, 'baseline', m);
        results.push({ ...item, runs, review });
        if (results.length % 10 === 0) console.log(results.length, '/', cases.length);
    }
    fs.writeFileSync(early ? 'reports/selective-early.json' : 'reports/selective-losses.json', JSON.stringify(results));
}
module.exports = { pick, extract, search, profiles };
if (require.main === module) main();
