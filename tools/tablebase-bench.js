'use strict';

const path = require('node:path');
const { EndgameTablebase } = require('../tablebase.js');
const { Searcher } = require('../search.js');
const { parsePosition } = require('../notation.js');
const { move64ToString } = require('../movegen.js');

function median(values) { return values.sort((a, b) => a - b)[values.length >> 1]; }

function searchPair(tablebase, fen, depth, runs) {
    const plain = new Searcher(16), exact = new Searcher(16, undefined, { tablebase });
    const samples = { plain: [], tablebase: [] };
    const run = (searcher, target) => {
        searcher.clear();
        const position = parsePosition(fen), started = performance.now();
        const result = searcher.search(position, { depth });
        target.push(performance.now() - started);
        return result;
    };
    run(plain, []); run(exact, []);
    let plainResult, tablebaseResult;
    for (let i = 0; i < runs; i++) {
        if (i & 1) {
            tablebaseResult = run(exact, samples.tablebase); plainResult = run(plain, samples.plain);
        } else {
            plainResult = run(plain, samples.plain); tablebaseResult = run(exact, samples.tablebase);
        }
    }
    const summarize = (result, times) => ({ move: move64ToString(result.moveLo, result.moveHi),
        score: result.score, depth: result.depth, nodes: result.nodes, tbHits: result.tbHits,
        medianMs: median(times) });
    return { plain: summarize(plainResult, samples.plain),
        tablebase: summarize(tablebaseResult, samples.tablebase) };
}

function main() {
    const filename = path.resolve(process.argv[2] || 'tablebases/endgames-3.jstb');
    const depth = Math.max(1, Number(process.argv[3]) || 10);
    const runs = Math.max(3, Number(process.argv[4]) || 5);
    const loadStarted = performance.now(), tablebase = EndgameTablebase.load(filename);
    const loadMs = performance.now() - loadStarted;
    const d = tablebase.data, position = { b: new Uint32Array(4), sideToMove: 0, pieceTotal: 3 };
    let checksum = 0;
    const lookups = 250000, lookupStarted = performance.now();
    for (let i = 0; i < lookups; i++) {
        const index = Math.imul(i, 7919) >>> 0, state = index % d.count;
        position.b[0] = d.b0[state]; position.b[1] = d.b1[state];
        position.b[2] = d.b2[state]; position.b[3] = d.b3[state]; position.sideToMove = d.side[state];
        checksum += tablebase.lookup(position);
    }
    const lookupMs = performance.now() - lookupStarted;
    console.log(JSON.stringify({ file: filename, positions: d.count, loadMs,
        lookup: { count: lookups, ms: lookupMs, perSecond: Math.round(lookups * 1000 / lookupMs), checksum },
        openingNoHits: searchPair(tablebase,
            'W:Wa3,c3,e3,g3,b2,d2,f2,h2,a1,c1,e1,g1:Bb8,d8,f8,h8,a7,c7,e7,g7,b6,d6,f6,h6',
            depth, runs),
        endgame: searchPair(tablebase, 'W:WKc3,Kg3:BKa7', depth, runs) }, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { median, searchPair };
