'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const current = require('../evaluate-strategic.js');
const reference = require('./fixtures/evaluate-strategic.reference.cjs');
const model = require('../models/eval-strategic-domain-v1.json');
const { Position } = require('../position.js');
const { Searcher } = require('../search.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { parsePosition, formatPosition } = require('../notation.js');
const { retainOpening, collectOpenings } = require('../tools/depth-match.js');
const legacyOpenings = require('./fixtures/depth-match.reference.cjs');
const trainer = require('../tools/train-strategic-eval.js');
const legacyTrainer = require('./fixtures/train-strategic.reference.cjs');

function rng(seed) {
    let state = seed >>> 0;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
}

test('strategic masks exactly preserve all features and scores, including bit 31', () => {
    const random = rng(0x76543210), a = reference.createStrategicEvaluator(model), b = current.createStrategicEvaluator(model);
    for (let sample = 0; sample < 10000; sample++) {
        const pos = { b: new Uint32Array(4), sideToMove: sample & 1 };
        for (let square = 0; square < 32; square++) {
            const piece = random() % 8;
            if (piece < 4) pos.b[piece] |= 1 << square;
        }
        assert.deepEqual(current.extractStrategicFeatures(pos), reference.extractStrategicFeatures(pos));
        assert.ok(Object.is(a(pos), b(pos)));
        assert.equal(current.largestGroup(pos.b[0] | pos.b[1]), reference.largestGroup(pos.b[0] | pos.b[1]));
    }
    for (const pieces of [0, 1, 0x80000000, 0xffffffff, 0x55555555, 0xaaaaaaaa])
        assert.equal(current.largestGroup(pieces), reference.largestGroup(pieces));
});

test('optimized evaluation preserves fixed-depth and timed-profile search signatures', () => {
    const a = new Searcher(4, reference.createStrategicEvaluator(model));
    const b = new Searcher(4, current.createStrategicEvaluator(model));
    for (const fen of ['W:Wa3,c3,e3,g3:Bb6,d6,f6,h6', 'B:WKe5,e3:Bg7,Kg1', 'W:WKc3,Kg3:BKa7,Ke7']) {
        for (const timeMs of [Infinity, 60000]) {
            a.clear(); b.clear();
            const signature = s => {
                const r = s.search(parsePosition(fen), { depth: 8, timeMs });
                return { lo: r.moveLo, hi: r.moveHi, score: r.score, depth: r.depth,
                    nodes: r.nodes, qnodes: r.qnodes, ttHits: r.ttHits, cutoffs: r.cutoffs, pv: r.pv };
            };
            assert.deepEqual(signature(b), signature(a), fen);
        }
    }
});

test('opening max-heap retains exactly the same candidates, including ties and uint32 priorities', () => {
    const compare = (a, b) => a.priority - b.priority || a.gameIndex - b.gameIndex;
    const random = rng(98125);
    for (const limit of [1, 2, 33, 132, 2532]) {
        const all = [], heap = [];
        for (let gameIndex = 5000; gameIndex >= 0; gameIndex--) {
            const candidate = { gameIndex, priority: gameIndex % 3 ? random() : 0xffffffff };
            all.push(candidate); retainOpening(heap, candidate, limit);
            assert.equal(heap.length, Math.min(limit, all.length));
        }
        assert.deepEqual(heap.sort(compare), all.sort(compare).slice(0, limit));
    }
});

test('every tactical case keeps the frozen reference move, evaluation and PV', () => {
    const profile = require('./fixtures/search-pre-spsa-v4.json');
    const a = new Searcher(4, reference.createStrategicEvaluator(model), profile);
    const b = new Searcher(4, current.createStrategicEvaluator(model), profile);
    for (const item of require('./tactical.json').cases) {
        a.clear(); b.clear();
        const results = [a, b].map(searcher => {
            const r = searcher.search(parsePosition(item.fen), { depth: item.depth });
            return { move: move64ToString(r.moveLo, r.moveHi), score: r.score,
                depth: r.depth, nodes: r.nodes, qnodes: r.qnodes, pv: r.pv };
        });
        assert.deepEqual(results[1], results[0], item.id);
        if (item.best) assert.ok(item.best.includes(results[1].move), item.id);
        if (item.score != null) assert.ok(Math.abs(results[1].score - item.score) <= (item.tolerance || 0), item.id);
        if (item.referenceScore)
            assert.ok(Math.abs(results[1].score - item.referenceScore.score) <= item.referenceScore.tolerance, item.id);
    }
});

test('opening selection preserves train/validation split and full replay rejection', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-opening-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'games.pdn');
    let pdn = '';
    for (let game = 0; game < 120; game++) {
        pdn += `[Event "opening-${game}"]\n[Result "*"]\n`;
        if (game % 13 === 0) pdn += '[FEN "W:Wc3:Bb6"]\n';
        pdn += '1. c3-b4 b6-a5 2. b2-c3 a7-b6';
        pdn += game % 11 === 0 ? ' 3. a1-h8 *\n\n' : ' *\n\n';
    }
    fs.writeFileSync(file, pdn);
    for (const mode of ['train', 'validation']) for (const seed of [0, 42, 20260906]) {
        const split = { mode, validationModulo: 3, validationFold: 0 };
        assert.deepEqual(await collectOpenings(file, 8, 2, seed, split),
            await legacyOpenings.collectOpenings(file, 8, 2, seed, split));
    }
});

test('training scratch buffers preserve deep fit and every policy epoch exactly', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-training-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const targetFile = path.join(dir, 'targets.jsonl'), policyFile = path.join(dir, 'policy.jsonl');
    const position = new Position(); position.initializePosition();
    const list = new MoveList(), random = rng(1729), targets = [], policies = [];
    for (let ply = 0; ply < 60; ply++) {
        generateAllMoves(position, position.sideToMove, list);
        if (!list.count) break;
        const moves = Array.from({ length: list.count }, (_, i) => ({ lo: list.lo[i], hi: list.hi[i], policy: 1 / list.count }));
        const fen = formatPosition(position);
        targets.push({ rulesRevision: 2, fen, score: (ply - 25) * 9, source: ply % 3 ? 'pdn' : 'selfplay' });
        policies.push({ fen, moves, visits: ply + 1 });
        const index = random() % list.count; position.doMove64(list.lo[index], list.hi[index]);
    }
    targets.push({ rulesRevision: 1, score: 12 }, { rulesRevision: 2, score: 5000 });
    fs.writeFileSync(targetFile, targets.map(s => JSON.stringify(s)).join('\n'));
    fs.writeFileSync(policyFile, policies.map(s => JSON.stringify(s)).join('\n'));
    const options = { ridge: 200, selfPlayWeight: 0.25, epochs: 3, temperature: 50, batchSize: 7, rate: 2, l2: 0.5 };
    const a = await legacyTrainer.deepFit(targetFile, model.psqt, options);
    const b = await trainer.deepFit(targetFile, model.psqt, options);
    assert.deepEqual(b, a);
    assert.deepEqual(await trainer.policyFit(policyFile, model.psqt, b.weights, options),
        await legacyTrainer.policyFit(policyFile, model.psqt, a.weights, options));
});
