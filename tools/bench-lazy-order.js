'use strict';

// Stage-4 A/B benchmark. Frozen reference is development-only, never shipped.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Searcher } = require('../test/fixtures/search-lazy-order.candidate.cjs');
const { Searcher: Reference } = require('../test/fixtures/search-pre-leaf.reference.cjs');
const { Position } = require('../position.js');
const { parsePosition } = require('../notation.js');
const { createStrategicEvaluator } = require('../evaluate-strategic.js');
const model = require('../models/eval-strategic-domain-v1.json');

const runs = Number(process.argv[2] || 7);
if (!Number.isSafeInteger(runs) || runs < 3) throw new Error('At least 3 runs required');
const median = values => [...values].sort((a, b) => a - b)[values.length >>> 1];
const cases = [
    { id: 'start', depth: 11 },
    { id: 'men', fen: 'W:Wa3,c3,e3,g3:Bb6,d6,f6,h6', depth: 11 },
    { id: 'kings', fen: 'W:WKc3,Kg3:BKa7,Ke7', depth: 11 },
];
const records = [];
for (const item of cases) {
    const samples = { reference: [], candidate: [] }, cpu = { reference: [], candidate: [] };
    let expected;
    for (let run = -1; run < runs; run++) {
        for (const name of (run & 1 ? ['candidate', 'reference'] : ['reference', 'candidate'])) {
            const Constructor = name === 'candidate' ? Searcher : Reference;
            const searcher = new Constructor(16, createStrategicEvaluator(model));
            const pos = item.fen ? parsePosition(item.fen) : new Position();
            if (!item.fen) pos.initializePosition();
            const startCpu = process.cpuUsage(), start = performance.now();
            const result = searcher.search(pos, { depth: item.depth });
            const ms = performance.now() - start, consumed = process.cpuUsage(startCpu);
            const signature = { lo: result.moveLo, hi: result.moveHi, depth: result.depth,
                score: result.score, nodes: result.nodes, qnodes: result.qnodes,
                ttHits: result.ttHits, cutoffs: result.cutoffs, pv: result.pv };
            assert.equal(result.depth, item.depth);
            if (expected) assert.deepEqual(signature, expected, item.id); else expected = signature;
            if (run >= 0) { samples[name].push(ms); cpu[name].push((consumed.user + consumed.system) / 1000); }
        }
    }
    const record = { ...item, signature: expected, samples, cpu,
        referenceMs: median(samples.reference), candidateMs: median(samples.candidate),
        speedup: median(samples.reference) / median(samples.candidate) };
    records.push(record);
    console.error(`${item.id}: ${record.referenceMs.toFixed(2)} -> ${record.candidateMs.toFixed(2)} ms (${record.speedup.toFixed(3)}x)`);
}
const report = { format: 'lazy-order-ab-v1', node: process.version,
    date: new Date().toISOString(), runs, records };
if (process.argv[3]) fs.writeFileSync(process.argv[3], JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify(report, null, 2));
