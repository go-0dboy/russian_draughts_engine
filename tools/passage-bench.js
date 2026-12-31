'use strict';

const fs = require('node:fs');
const { FORMAT, names, extractor } = require('../evaluate-passage');
const { createClassicalEvaluator } = require('../evaluator-loader');
const { parsePosition } = require('../notation');
const { Engine } = require('../engine');
const { TablebaseSet } = require('../tablebase-set');
const { moves, after } = require('./promotion-suite');
const { sha256 } = require('./sprt-match');
const base = require('../models/eval-strategic-domain-v1.json');
const manifest = 'tablebases/endgames-compact/tablebases.json';
const suite = require('../test/promotions.json');
const cases = suite.cases.filter(x => x.split === 'dev');
const stability = require('../test/quiet-stability.json');
const proposals = { route: 3, distance: 1, intercept: -5, support: 2, race: 5, sacrifice: 10 };
const weights = k => Object.fromEntries(names.map(name => [name, name === k ? proposals[k] : 0]));

function validate() {
    if (sha256(manifest) !== suite.manifestSha256) throw Error('Wrong tablebase manifest');
    const tb = TablebaseSet.load(manifest);
    try {
        for (const x of cases) {
            const p = parsePosition(x.fen);
            for (const m of moves(p)) {
                const hit = tb.probeScore(after(p,m));
                if (!hit || -hit.wdl !== x.outcomes[m.text]) throw Error('WDL mismatch ' + x.gameId);
            }
        }
    } finally { tb.close(); }
}

function measure(k, timed = false, trained = null) {
    const model = trained || (k === 'baseline' ? base : { format: FORMAT, version: 1, rulesRevision: 2, base, weights: weights(k) });
    const evaluate = createClassicalEvaluator(model);
    const engine = new Engine({ hashMb: 8, book: false, tablebase: false, evalFile: false });
    engine.classicalEvaluator = evaluate;
    engine._replaceSearcher();
    const result = { name: k, staticCorrect: 0, depthCorrect: 0, nodes: 0, ms: 0, choices: [] };
    if (timed) {
        let correct = 0, depth = 0, ms = 0, nodes = 0;
        const misses = [];
        for (const x of cases) {
            engine.setPosition(x.fen);
            engine.searcher.clear();
            const r = engine.search({ timeMs: 250 });
            if (x.best.includes(r.bestMove)) correct++;
            else misses.push([x.gameId,r.bestMove]);
            depth += r.depth;
            ms += r.timeMs;
            nodes += r.nodes;
        }
        return { name: k, correct, misses, meanDepth: depth/cases.length, ms, nodes };
    }
    for (const x of cases) {
        const p = parsePosition(x.fen);
        const ranked = moves(p).map(m => ({ name: m.text, score: -evaluate(after(p,m)) }));
        ranked.sort((a,b) => b.score - a.score);
        result.staticCorrect += Number(x.best.includes(ranked[0].name));
        engine.setPosition(x.fen);
        engine.searcher.clear();
        const r = engine.search({ depth: 6 });
        result.depthCorrect += Number(x.best.includes(r.bestMove));
    }
    for (const x of stability) {
        engine.setPosition(x.fen);
        engine.searcher.clear();
        const r = engine.search({ depth: 10, timeMs: 60000 });
        result.choices.push(r.bestMove);
        result.nodes += r.nodes;
        result.ms += r.timeMs;
    }
    return result;
}

function targetCheck() {
    const evalBase = createClassicalEvaluator(base);
    const get = extractor(proposals);
    const sums = Object.fromEntries(['baseline',...names].map(k => [k,0]));
    let n = 0;
    for (const line of fs.readFileSync('data/nnue/dataset-v2.validation.jsonl','utf8').trim().split('\n')) {
        const x = JSON.parse(line);
        if (x.rulesRevision !== 2 || !Number.isFinite(x.score) || Math.abs(x.score) >= 3000) continue;
        const p = parsePosition(x.fen);
        const err = evalBase(p) * (p.sideToMove ? -1 : 1) - x.score;
        const f = get(p);
        sums.baseline += Math.abs(err);
        for (const k of names) sums[k] += Math.abs(err + proposals[k] * f[k]);
        n++;
    }
    return { n, mae: Object.fromEntries(Object.entries(sums).map(([k,v]) => [k,v/n])) };
}

validate();
if (process.argv.includes('--trained')) {
    const timed = process.argv.includes('--timed');
    const models = { baseline: base, full: require('../models/eval-passage-full-v1.json'),
        race: require('../models/eval-passage-race-v1.json') };
    const results = Object.entries(models).map(([k,m]) => measure(k,timed,m));
    if (!timed) for (const r of results)
        r.changed = r.choices.filter((move,i) => move !== results[0].choices[i]).length;
    console.table(results.map(({choices,...rest}) => rest));
    fs.mkdirSync('reports', { recursive: true });
    fs.writeFileSync('reports/passage-trained' + (timed ? '-timed' : '') + '.json', JSON.stringify(results,null,2)+'\n');
} else if (process.argv.includes('--timed')) {
    const results = ['baseline','race'].map(k => measure(k,true));
    console.table(results);
    fs.mkdirSync('reports', { recursive: true });
    fs.writeFileSync('reports/passage-timed.json',JSON.stringify(results,null,2)+'\n');
} else {
    const target = targetCheck();
    const results = ['baseline',...names].map(k => measure(k));
    for (const r of results) {
        r.changed = r.choices.filter((m,i) => m !== results[0].choices[i]).length;
        r.mae = target.mae[r.name];
    }
    console.table(results.map(({ choices, ...rest }) => rest));
    fs.mkdirSync('reports', { recursive: true });
    fs.writeFileSync('reports/passage-bench.json', JSON.stringify({ proposals, target, results },null,2)+'\n');
}
