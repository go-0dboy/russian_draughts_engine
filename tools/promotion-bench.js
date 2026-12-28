'use strict';
const { Engine } = require('../engine');
const { sha256 } = require('./sprt-match');
const filename = process.argv[2] === 'captures' ? 'test/promotion-captures.json' : 'test/promotions.json';
const suite = require('../' + filename);
const [split = 'dev', control = '6', evalFile = 'models/eval-strategic-domain-v1.json'] = process.argv.slice(process.argv[2] === 'captures' ? 3 : 2);
if (!['dev', 'holdout'].includes(split) || !/^([1-9]\d?|250ms)$/.test(control))
    throw Error('Expected dev|holdout and depth 1..99 or 250ms');
const options = control.endsWith('ms') ? { timeMs: parseInt(control) } : { depth: Number(control) };
console.log(split, control, sha256(filename), sha256(evalFile));
for (const group of new Set(suite.cases.map(x => x.group))) {
    const items = suite.cases.filter(x => x.split === split && x.group === group);
    let correct = 0, nodes = 0, ms = 0, depth = 0;
    const misses = [];
    for (const x of items) {
        const engine = new Engine({ hashMb: 16, book: false, tablebase: false, evalFile });
        engine.setPosition(x.fen);
        const r = engine.search(options);
        if (!Object.hasOwn(x.outcomes, r.bestMove)) throw Error('Unexpected move ' + r.bestMove);
        if (x.best.includes(r.bestMove)) correct++;
        else misses.push([x.gameId, x.ply, r.bestMove, x.wdl, x.outcomes[r.bestMove]]);
        nodes += r.nodes;
        ms += r.timeMs;
        depth += r.depth;
    }
    console.log(group, correct + '/' + items.length, { nodes, ms: Math.round(ms),
        depth: depth / items.length, misses });
}
