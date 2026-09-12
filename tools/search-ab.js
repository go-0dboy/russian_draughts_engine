'use strict';

const { Searcher } = require('../search.js');
const { Position } = require('../position.js');
const { parsePosition } = require('../notation.js');
const { move64ToString } = require('../movegen.js');

const cases = [null, 'W:Wc3,e3:Bb4,f4', 'W:WKc3,Kg3:BKa7,Ke7'];
function position(fen) { if (fen) return parsePosition(fen); const pos = new Position(); pos.initializePosition(); return pos; }
function median(values) { return values.sort((a, b) => a - b)[values.length >> 1]; }
function one(searcher, fen, depth) {
    searcher.clear(); const start = performance.now(), result = searcher.search(position(fen), { depth });
    const ms = performance.now() - start;
    return { signature: `${move64ToString(result.moveLo, result.moveHi)}:${result.score}:${result.nodes}`,
        nodes: result.nodes, ms, nps: result.nodes * 1000 / ms };
}
function summarize(samples) {
    return { signature: samples[0].signature, nodes: samples[0].nodes,
        ms: median(samples.map(x => x.ms)), nps: Math.round(median(samples.map(x => x.nps))) };
}
function compare(fen, depth, runs) {
    const legacySearcher = new Searcher(32, undefined, { cacheMoveScores: false, rootTtMove: false });
    const optimizedSearcher = new Searcher(32, undefined, { cacheMoveScores: true, rootTtMove: false });
    legacySearcher.search(position(fen), { depth: Math.min(depth, 8) });
    optimizedSearcher.search(position(fen), { depth: Math.min(depth, 8) });
    const legacy = [], optimized = [];
    for (let run = 0; run < runs; run++) {
        if (run & 1) { optimized.push(one(optimizedSearcher, fen, depth)); legacy.push(one(legacySearcher, fen, depth)); }
        else { legacy.push(one(legacySearcher, fen, depth)); optimized.push(one(optimizedSearcher, fen, depth)); }
    }
    const a = summarize(legacy), b = summarize(optimized);
    return { fen: fen || 'startpos', legacy: a, optimized: b, speedup: a.ms / b.ms,
        identical: a.signature === b.signature };
}

const depth = Number(process.argv[2]) || 11, runs = Number(process.argv[3]) || 9;
const results = cases.map(fen => compare(fen, depth, runs));
console.log(JSON.stringify({ depth, runs, results }, null, 2));
if (results.some(result => !result.identical)) process.exitCode = 1;
