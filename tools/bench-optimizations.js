'use strict';

// Exact A/B against the frozen pre-optimization implementation. Never changes
// model/config files or opens release gates; reports contain raw timings.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const assert = require('node:assert/strict');
const { Engine } = require('../engine.js');
const { readGames, replayGame } = require('../pdn.js');
const { RULES_REVISION } = require('../tablebase.js');
const current = require('../evaluate-strategic.js');
const reference = require('../test/fixtures/evaluate-strategic.reference.cjs');
const { collectOpenings } = require('./depth-match.js');
const legacyOpenings = require('../test/fixtures/depth-match.reference.cjs');
const trainer = require('./train-strategic-eval.js');
const legacyTrainer = require('../test/fixtures/train-strategic.reference.cjs');
const root = path.resolve(__dirname, '..');
const pdn = path.join(root, 'data/pdn/russian2012.pdn');
const modelFile = path.join(root, 'models/eval-strategic-domain-v1.json');
const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
const median = values => [...values].sort((a, b) => a - b)[values.length >> 1];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');

async function paired(label, baseline, optimized, runs, signature = result => result) {
    const samples = { baseline: [], optimized: [] };
    let expected;
    // Both paths warm up before measurement. Nothing runs concurrently.
    assert.deepEqual(signature(await optimized()), signature(await baseline()), `${label}: warm-up`);
    for (let run = 0; run < runs; run++) {
        const order = run & 1 ? ['optimized', 'baseline'] : ['baseline', 'optimized'];
        for (const name of order) {
            const cpuStart = process.cpuUsage(), start = performance.now();
            const result = await (name === 'baseline' ? baseline() : optimized());
            const ms = performance.now() - start, cpu = process.cpuUsage(cpuStart);
            const value = signature(result);
            if (expected !== undefined) assert.deepEqual(value, expected, `${label}, ${name}, run ${run + 1}`);
            expected = value;
            samples[name].push({ ms, cpuMs: (cpu.user + cpu.system) / 1000 });
        }
        process.stderr.write(`${label}: ${run + 1}/${runs}, results identical\n`);
    }
    const baselineMs = median(samples.baseline.map(s => s.ms)), optimizedMs = median(samples.optimized.map(s => s.ms));
    return { label, baselineMs, optimizedMs, speedup: baselineMs / optimizedMs,
        identical: true, signature: expected, samples };
}

async function validateFeatures(limit = 100000) {
    let positions = 0, games = 0;
    const a = new Float64Array(13), b = new Float64Array(13);
    const white = new Float64Array(13), black = new Float64Array(13);
    const oldEval = reference.createStrategicEvaluator(model), newEval = current.createStrategicEvaluator(model);
    for await (const game of readGames(pdn)) {
        if (positions >= limit) break;
        games++;
        const result = replayGame(game, position => {
            if (positions >= limit) return;
            reference.extractStrategicFeatures(position, a, white, black);
            current.extractStrategicFeatures(position, b, white, black);
            assert.deepEqual(b, a); assert.ok(Object.is(newEval(position), oldEval(position)));
            positions++;
        });
        assert.equal(result.ok, true, `PDN replay at game ${games}`);
    }
    assert.equal(positions, limit);
    process.stderr.write(`features: ${positions} PDN positions, exact equality\n`);
    return { positions, games, exact: true };
}

async function engineBench(runs) {
    const validation = await validateFeatures();
    const engines = [reference, current].map(module => {
        const engine = new Engine({ book: false, evalFile: modelFile });
        const evaluate = module.createStrategicEvaluator(model);
        engine.classicalEvaluator = evaluate;
        engine.searcher.evaluateFn = evaluate;
        engine.searcher.incrementalPieceSquare = evaluate.incrementalPieceSquare;
        return engine;
    });
    const cases = [
        { label: 'start-depth11', fen: 'startpos', depth: 11 },
        { label: 'pdn-4-ply24', fen: 'W:Wh4,a3,c3,e3,b2,h2,c1,g1:Bb8,d8,f8,e7,g7,b6,d6,h6,g3', depth: 11 },
        { label: 'pdn-5-ply24', fen: 'W:Wa5,d4,a3,e3,g3,f2,a1,c1,g1:Bb8,d8,f8,c7,b6,d6,f6,h6,g5', depth: 11 },
        { label: 'pdn-6-ply24', fen: 'W:Wa3,c3,d2,f2,h2,a1,e1,g1:Bf8,h8,a7,c7,g7,d6,h6,e5', depth: 11 },
        { label: 'kings-6', fen: 'W:WKc3,Kg3,Ka1:BKa7,Ke7,Kh8', depth: 9 },
        { label: 'tb-4', fen: 'W:WKc3,Kg3:BKa7,Ke7', depth: 11 },
        { label: 'start-timed-profile13', fen: 'startpos', depth: 13, timeMs: 60000 },
    ];
    const records = [];
    try {
        for (const item of cases) {
            const search = engine => {
                engine.setPosition(item.fen); engine.searcher.clear();
                return engine.search({ depth: item.depth, timeMs: item.timeMs, useBook: false, searchForced: true });
            };
            const signature = r => ({ moveLo: r.moveLo, moveHi: r.moveHi, score: r.score,
                depth: r.depth, nodes: r.nodes, qnodes: r.qnodes, ttHits: r.ttHits,
                tbHits: r.tbHits, cutoffs: r.cutoffs, pv: r.pv, pvText: r.pvText });
            const result = await paired(item.label, () => search(engines[0]), () => search(engines[1]), runs, signature);
            records.push({ ...item, ...result, meaningfulTiming: result.baselineMs >= 20 });
        }
        return { validation, evalFile: modelFile, evalSha256: sha(fs.readFileSync(modelFile)),
            tablebase: engines[0].tablebaseFile, hashMb: 32, book: false,
            timing: 'end-to-end: includes identical setPosition/clear overhead; warm-up excluded', records };
    } finally { for (const engine of engines) await engine.close(); }
}

async function prefix(source, output, limit) {
    const input = fs.createReadStream(source, 'utf8');
    const reader = readline.createInterface({ input, crlfDelay: Infinity }), rows = [];
    try {
        for await (const line of reader) {
            if (line.trim()) rows.push(line);
            if (rows.length >= limit) break;
        }
    } finally { reader.close(); input.destroy(); }
    fs.writeFileSync(output, rows.join('\n') + '\n');
    return rows.length;
}

async function toolsBench(runs) {
    const records = [], split = { mode: 'train', validationModulo: 10, validationFold: 0 };
    for (const count of [100, 2500]) {
        const result = await paired(`openings-${count}`,
            () => legacyOpenings.collectOpenings(pdn, count, 8, 20260906, split),
            () => collectOpenings(pdn, count, 8, 20260906, split), runs,
            entries => ({ count: entries.length, sha256: sha(JSON.stringify(entries)) }));
        records.push(result);
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draughts-fit-bench-'));
    try {
        const targets = path.join(dir, 'targets.jsonl'), policies = path.join(dir, 'policy.jsonl');
        const targetCount = await prefix(path.join(root, 'data/nnue/dataset-v2.train.jsonl'), targets, 4000);
        const policyCount = await prefix(path.join(root, 'data/policy/professional-v1.train.jsonl'), policies, 1000);
        const options = { ridge: 200, selfPlayWeight: 0.25, epochs: 2, temperature: 50, batchSize: 256, rate: 2, l2: 0.5 };
        records.push(await paired('deep-fit-buffers', () => legacyTrainer.deepFit(targets, model.psqt, options),
            () => trainer.deepFit(targets, model.psqt, options), runs));
        const initial = (await trainer.deepFit(targets, model.psqt, options)).weights;
        records.push(await paired('policy-fit-buffers', () => legacyTrainer.policyFit(policies, model.psqt, initial, options),
            () => trainer.policyFit(policies, model.psqt, initial, options), runs));
        return { targetCount, policyCount, options, records };
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function main() {
    const mode = process.argv[2] || 'all', runs = Number(process.argv[3] ?? 5);
    if (!['engine', 'tools', 'all'].includes(mode)) throw new Error('mode: engine, tools or all');
    if (!Number.isInteger(runs) || runs < 1) throw new RangeError('runs must be a positive integer');
    const output = path.resolve(process.argv[4] || path.join(root, 'reports/optimization-bench.json'));
    const files = ['evaluate-strategic.js', 'tools/depth-match.js', 'tools/train-strategic-eval.js',
        'config/search-config.json', 'models/eval-strategic-domain-v1.json', 'release-gates.json',
        'test/fixtures/evaluate-strategic.reference.cjs', 'test/fixtures/depth-match.reference.cjs',
        'test/fixtures/train-strategic.reference.cjs'];
    const report = { format: 'js-russian-draughts-optimization-bench-v1', rulesRevision: RULES_REVISION,
        node: process.version, arch: process.arch, runs,
        sourceSha256: Object.fromEntries(files.map(file => [file, sha(fs.readFileSync(path.join(root, file)))])) };
    const save = () => {
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output + '.tmp', JSON.stringify(report, null, 2) + '\n'); fs.renameSync(output + '.tmp', output);
    };
    if (mode !== 'tools') { report.engine = await engineBench(runs); save(); }
    if (mode !== 'engine') { report.tools = await toolsBench(runs); save(); }
    const summary = [...(report.engine?.records || []), ...(report.tools?.records || [])]
        .map(r => ({ label: r.label, baselineMs: r.baselineMs, optimizedMs: r.optimizedMs, speedup: r.speedup, identical: r.identical }));
    console.log(JSON.stringify({ output, summary }, null, 2));
}
if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { paired, validateFeatures, engineBench, toolsBench };
