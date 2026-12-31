'use strict';

const fs = require('node:fs');
const { Engine } = require('../engine');
const extended = process.argv.includes('--extended');
const { cases } = extended ? JSON.parse(fs.readFileSync('reports/blockade-extended.json', 'utf8')) : require('../test/blockade.json');
const { run } = require('./tactical');
const files = ['models/eval-strategic-domain-v1.json','models/eval-blockade-v1.json'];
const timed = process.argv.includes('--timed');
const engines = files.map(evalFile => {
    const r = run('test/tactical.json',evalFile);
    console.log(evalFile, r.passed, '/', r.total);
    if (!r.ok) throw Error('Tactical regression');
    return new Engine({ hashMb: 16, book: false, evalFile, tablebaseFile: 'tablebases/endgames-compact/tablebases.json' });
});
const training = new Set(fs.readFileSync('data/nnue/dataset-v2.train.jsonl','utf8').trim()
    .split('\n').map(line => JSON.parse(line).fen));
const results = [];
for (const [i,x] of cases.entries()) {
    if (training.has(x.fen)) continue;
    const pair = [];
    for (const j of [i%2,1-i%2]) {
        const e = engines[j];
        e.setPosition(x.fen);
        e.searcher.clear();
        const r = e.search(timed ? { timeMs: 250 } : { depth: 12, timeMs: 60000 });
        pair[j] = { move: r.bestMove, score: r.score, depth: r.depth, nodes: r.nodes, ms: r.timeMs, forced: r.forced };
    }
    results.push({ gameId: x.gameId, kind: x.kind, played: x.played, pair });
}
for (const j of [0,1]) {
    const choices = results.filter(x => !x.pair[j].forced);
    const sum = k => choices.reduce((a,x) => a + x.pair[j][k],0);
    console.log(files[j],{ choices: choices.length, matches: choices.filter(x=>x.played === x.pair[j].move).length,
        depth: sum('depth')/choices.length, nodes: sum('nodes'), ms: sum('ms') });
}
console.log('Changed',results.filter(x=>x.pair[0].move !== x.pair[1].move).length);
fs.mkdirSync('reports',{recursive:true});
fs.writeFileSync('reports/blockade-' + (extended ? 'extended-' : '') + (timed ? 'timed' : 'depth') + '.json',JSON.stringify(results,null,2)+'\n');
