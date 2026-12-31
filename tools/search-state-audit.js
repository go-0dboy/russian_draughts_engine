'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const { formatPosition } = require('../notation');
const { validateGame, digest } = require('./parallel-match');
const { extract } = require('./selective-losses');
const root = 'reports/selective-server-20261226/reports/selective-v1';
const read = name => JSON.parse(fs.readFileSync(root + '/' + name + '.json'));
const arrays = ['history', 'killerLo', 'killerHi', 'counterLo', 'counterHi', 'correction'];

function engine(selectiveV1) {
    return new Engine({ hashMb: 32, book: false, evalFile: 'models/eval-strategic-domain-v1.json',
        tablebaseFile: 'tablebases/endgames-compact/tablebases.json', searchOptions: { selectiveV1 } });
}

function inherit(target, source, mode) {
    if (['all', 'tt', 'movesOnly'].includes(mode)) {
        for (const k of Object.keys(source.tt)) {
            if (ArrayBuffer.isView(source.tt[k])) target.tt[k].set(source.tt[k]);
        }
        target.tt.generation = source.tt.generation;
        if (mode === 'movesOnly') target.tt.depth.fill(-128);
    }
    for (const k of arrays) {
        if (mode === 'all' || mode === 'heuristics' || mode === 'history' && k === 'history'
            || mode === 'killers' && k.startsWith('killer')) target[k].set(source[k]);
    }
}

function search(e, depth) {
    const trace = [];
    const r = e.search({ depth, timeMs: 120000, onInfo: v => trace.push([v.depth, v.score, v.moveLo, v.moveHi]) });
    assert.ok(!e.searcher.stop);
    return { move: r.bestMove, score: r.score, depth: r.depth, nodes: r.nodes, trace };
}

// Stop 1024 nodes into the next iteration. No reliance on machine speed.
function interrupt(e, depth) {
    const s = e.searcher;
    const original = s._negamax;
    let limit = Infinity;
    s._negamax = function (...args) {
        if (this.nodes >= limit) this.requestStop();
        return original.apply(this, args);
    };
    try {
        const r = e.search({ depth: depth + 1, timeMs: 120000, onInfo: v => {
            if (v.depth === depth) limit = s.nodes + 1024;
        } });
        return { interrupted: s.stop && r.depth === depth, move: r.bestMove, depth: r.depth };
    } finally { delete s._negamax; }
}

function audit(item, selectiveV1, manifest) {
    const record = read('pair-' + String(item.pair).padStart(6, '0'));
    assert.equal(record.identity, manifest.identity);
    assert.equal(record.sha256, digest(record.pair));
    const reverse = item.color === 'black' ? 1 : 0;
    const game = record.pair.games[reverse];
    validateGame(game, manifest.openings[item.pair], reverse, manifest.identityData.parameters);
    const previous = game.moves.slice(0, item.ply - 1);
    const last = previous.findLastIndex(m => m.player === 'candidate' && !m.forced);
    const e = engine(selectiveV1);
    e.setPosition(game.opening);
    let partial;
    for (const [i,m] of previous.entries()) {
        if (m.player === 'candidate' && !m.forced) {
            if (i === last) {
                partial = engine(selectiveV1);
                inherit(partial.searcher, e.searcher, 'all');
                partial.setPosition(game.opening);
                for (const t of previous.slice(0,i)) partial.position.doMove64(t.lo,t.hi);
                partial.check = interrupt(partial, m.depth);
            }
            const completed = search(e, m.depth);
            if (i === last && partial.check.interrupted) assert.equal(partial.check.move, completed.move);
        }
        e.position.doMove64(m.lo,m.hi);
        if (partial) partial.position.doMove64(m.lo,m.hi);
    }
    assert.equal(formatPosition(e.position), item.fen);
    const target = game.moves[item.ply - 1];
    const runs = {};
    for (const mode of ['cold','tt','movesOnly','history','killers','heuristics','all']) {
        const clone = engine(selectiveV1);
        clone.position = e.position;
        inherit(clone.searcher, e.searcher, mode);
        runs[mode] = search(clone, target.depth);
    }
    if (partial?.check.interrupted) runs.interrupted = search(partial, target.depth);
    return { pair: item.pair, color: item.color, ply: item.ply, fen: item.fen, selectiveV1,
        played: target.move, depth: target.depth, runs };
}

function main() {
    const manifest = read('campaign');
    assert.equal(digest(manifest.identityData), manifest.identity);
    const items = require('../test/selective-review.json').map(x => ({ ...x, color: 'black' }));
    const extra = extract(true).filter(x => x.pair !== 36 && x.pair !== 103 && x.ply >= 6);
    for (const color of ['white','black']) {
        const group = extra.filter(x => x.color === color);
        for (let i = 0; i < 4; i++) items.push(group[Math.floor((i + 0.5) * group.length / 4)]);
    }
    const results = [];
    if (process.argv.includes('--review-only')) items.length = 2;
    for (const item of items) for (const v1 of [false,true]) {
        const result = audit(item, v1, manifest);
        results.push(result);
        console.log(item.pair, v1, Object.entries(result.runs).map(([k,r]) => k + '=' + r.move + '/' + r.score).join(' '));
        fs.writeFileSync(process.argv.includes('--review-only') ? 'reports/search-state-review.json'
            : 'reports/search-state-audit.json', JSON.stringify(results, null, 2));
    }
}
module.exports = { inherit, interrupt, search };
if (require.main === module) main();
