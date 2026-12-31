'use strict';

const fs = require('node:fs');
const { Engine } = require('../engine');
const config = require('../config/search-config.json');
const cases = require('../test/quiet-stability.json');
const { move64ToString } = require('../movegen');
const { sha256 } = require('./sprt-match');

const evalFile = 'models/eval-strategic-domain-v1.json';
const tablebaseFile = 'tablebases/endgames-compact/tablebases.json';
// Simulate the timed policy with no clock cutoff, keeping depth comparable.
const timed = { maxExtensions: 0, lmrMinDepth: config.timedLmrMinDepth,
    lmrMoveIndex: config.timedLmrMoveIndex };
const profiles = {
    timed,
    noLmr: { ...timed, lmr: false },
    extensions: { ...timed, maxExtensions: config.maxExtensions },
    noTT: { ...timed, useTT: false },
    natural: timed,
    fixed: {},
};

function run(item, profile, depth) {
    const e = new Engine({ book: false, evalFile, tablebaseFile, hashMb: 16,
        searchOptions: profiles[profile] });
    e.setPosition(item.fen);
    if (profile === 'natural') e.searcher._order = () => {};
    const trace = [];
    e.searcher.search(e.position, { depth, onInfo(r) {
        trace.push({ depth: r.depth, move: move64ToString(r.moveLo, r.moveHi),
            score: r.score, nodes: r.nodes, ttHits: r.ttHits });
    } });
    return trace;
}

function main() {
    if (process.argv.includes('--replay')) {
        const results = cases.map(item => {
            const trace = run(item, 'timed', Math.max(item.fastDepth, item.slowDepth));
            const matches = ['fast', 'slow'].every(k => trace[item[k + 'Depth'] - 1]?.move === item[k]);
            return { gameId: item.gameId, matches, trace };
        });
        fs.mkdirSync('reports', { recursive: true });
        fs.writeFileSync('reports/quiet-replay.json', JSON.stringify(results, null, 2) + '\n');
        console.log('Reproduced both moves:', results.filter(r => r.matches).length, '/', results.length);
        return;
    }
    const depth = 12;
    const results = [];
    for (const item of cases) {
        const traces = {};
        for (const name of Object.keys(profiles)) traces[name] = run(item, name, depth);
        results.push({ ...item, traces });
        console.log(item.gameId, results.length, '/', cases.length);
    }
    fs.mkdirSync('reports', { recursive: true });
    fs.writeFileSync('reports/quiet-stability.json', JSON.stringify({ depth, profiles,
        hashes: [evalFile, tablebaseFile, 'config/search-config.json', 'search.js',
            'test/quiet-stability.json', __filename].map(sha256), results }, null, 2) + '\n');
}

module.exports = { profiles, run };
if (require.main === module) main();
