'use strict';
const { Engine } = require('../engine');
const cases = require('../test/quiet-stability.json');
const tactical = require('./tactical');
const evalFile = 'models/eval-strategic-domain-v1.json';
const totals = [0, 1].map(() => ({ nodes: 0, ms: 0, depth: 0 }));
for (const selectiveV1 of [false, true]) {
    const r = tactical.run('test/tactical.json', evalFile, { selectiveV1 });
    console.log({ selectiveV1, passed: r.passed, total: r.total });
    if (!r.ok) throw Error('Tactical regression');
}
let changed = 0;
for (const [i, item] of cases.entries()) {
    const choices = [];
    for (const idx of [i % 2, 1 - i % 2]) {
        const e = new Engine({ book: false, hashMb: 16, evalFile,
            tablebaseFile: 'tablebases/endgames-compact/tablebases.json', searchOptions: { selectiveV1: !!idx } });
        e.setPosition(item.fen);
        const r = e.search({ timeMs: 60000, depth: 12 });
        choices.push(r.bestMove);
        totals[idx].nodes += r.nodes;
        totals[idx].ms += r.timeMs;
        totals[idx].depth += r.depth;
    }
    if (choices[0] !== choices[1]) changed++;
}
console.log({ baseline: totals[0], candidate: totals[1], changed });
