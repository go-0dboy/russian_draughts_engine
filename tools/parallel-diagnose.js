'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Engine } = require('../engine.js');
const { ParallelSearcher } = require('../parallel.js');
const { snapshotPosition } = require('../parallel-state.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');

const UNIFORM = Object.freeze({ lmr: false, futilityPruning: false, reverseFutilityPruning: false,
    razoring: false, lateMovePruning: false, historyPruning: false, correctionHistory: false,
    maxExtensions: 0, forcedExtensions: false, promotionExtensions: false,
    threatQuiescence: false, aspirationEnabled: false });
const PROFILES = Object.freeze({ 'uniform-no-tt': { ...UNIFORM, useTT: false },
    uniform: UNIFORM, 'no-lmr': { lmr: false }, active: {} });
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function classify(reference, candidate, optimalMoves = null) {
    const sameScore = candidate.score === reference.score;
    const sameMove = candidate.bestMove === reference.bestMove;
    return { sameScore, sameMove, classification: !sameScore ? 'score-difference'
        : sameMove ? 'identical' : optimalMoves?.includes(candidate.bestMove) ? 'verified-tie' : 'move-difference',
    oracleOptimal: optimalMoves ? optimalMoves.includes(candidate.bestMove) : null };
}

function summary(result) {
    return { bestMove: result.bestMove || move64ToString(result.moveLo, result.moveHi),
        score: result.score, depth: result.depth, nodes: result.nodes,
        pv: result.pv, timeMs: result.timeMs };
}

async function run(options = {}) {
    const depths = options.depths || [6], profiles = options.profiles || Object.keys(PROFILES);
    const threads = options.threads ?? 2, runs = options.runs ?? 2;
    const warmDepth = options.warmDepth ?? 0;
    if (!Number.isInteger(warmDepth) || warmDepth < 0 || warmDepth > 30) throw new Error('Invalid warm depth');
    const positions = options.positions || [{ id: 'start', fen: 'startpos' },
        { id: 'kings', fen: 'W:WKc3,Kg3:BKa7,Ke7' },
        { id: 'capture', fen: 'B:WKe5,e3:Bg7,Kg1' }];
    if (!depths.length || depths.some(d => !Number.isInteger(d) || d < 1 || d > 30)) throw new Error('Invalid depths');
    if (!Number.isInteger(runs) || runs < 1 || !Number.isInteger(threads) || threads < 2 || threads > 32)
        throw new Error('Invalid runs/threads');
    if (profiles.some(p => !Object.hasOwn(PROFILES, p))) throw new Error('Unknown profile');
    const records = [];
    const sources = ['search.js', 'parallel.js', 'parallel-worker.js', 'parallel-state.js',
        'tt.js', 'position.js', 'movegen.js', 'evaluate-strategic.js', 'tools/parallel-diagnose.js',
        'engine.js', 'evaluate.js', 'evaluate-psqt.js', 'evaluate-v2.js', 'evaluator-loader.js',
        'search-params.js', 'bitboard.js', 'types.js', 'nnue.js', 'notation.js'];
    const sourceSha256 = Object.fromEntries(sources.map(f => [f, sha(path.join(__dirname, '..', f))]));
    let configuration, expectedAssets;
    for (const position of positions) for (const depth of depths) for (const profile of profiles) {
        const engine = new Engine({ book: false, tablebase: false, hashMb: 8, searchOptions: PROFILES[profile] });
        try {
            engine.setPosition(position.fen);
            configuration = { evalFile: engine.evalFile, evalSha256: engine.evalFile && sha(engine.evalFile),
                searchConfigSha256: sha(path.join(__dirname, '..', 'config/search-config.json')),
                book: false, tablebase: false, timeMs: null, warmDepth, hashMb: 8,
                privateHashMb: Math.max(1, Math.floor(8 / threads)) };
            const assets = JSON.stringify({ eval: configuration.evalSha256, search: configuration.searchConfigSha256 });
            expectedAssets ??= assets;
            if (expectedAssets !== assets) throw new Error('Assets changed during diagnosis');
            const before = snapshotPosition(engine.position);
            if (warmDepth) engine.search({ depth: Math.min(depth, warmDepth), searchForced: true, useBook: false });
            const reference = summary(engine.search({ depth, searchForced: true, useBook: false }));
            // Equal total memory is appropriate for performance tests, but also
            // isolate private-cache capacity when diagnosing search semantics.
            const control = new Engine({ book: false, tablebase: false, evalFile: engine.evalFile,
                hashMb: configuration.privateHashMb, searchOptions: PROFILES[profile] });
            let privateReference;
            try {
                control.setPosition(position.fen);
                if (warmDepth) control.search({ depth: Math.min(depth, warmDepth), searchForced: true, useBook: false });
                privateReference = summary(control.search({ depth, searchForced: true, useBook: false }));
            } finally { await control.close(); }
            let optimalMoves = null;
            // Separate full-window per-move re-search using the same recursive implementation.
            // Bound the cost explicitly; deep results are never presented as oracle-proven.
            if (profile === 'uniform-no-tt' && depth <= 6) {
                const list = new MoveList(); generateAllMoves(engine.position, engine.position.sideToMove, list);
                const scored = [];
                for (let i = 0; i < list.count; i++) {
                    engine.searcher.clear();
                    const result = engine.searcher.searchRootMove(engine.position, list.lo[i], list.hi[i], depth);
                    scored.push({ move: move64ToString(list.lo[i], list.hi[i]), score: result.score });
                }
                const best = Math.max(...scored.map(item => item.score));
                optimalMoves = scored.filter(item => item.score === best).map(item => item.move);
                if (best !== reference.score) throw new Error('Single PVS disagrees with per-move full-window reference');
            }
            for (const mode of ['root', 'lazy']) for (const shared of [false, true]) for (let trial = 0; trial < runs; trial++) {
                const pool = new ParallelSearcher({ threads, shared, hashMb: 8,
                    evalFile: engine.evalFile, searchOptions: PROFILES[profile] });
                try {
                    await pool.ready;
                    const method = mode === 'root' ? 'search' : 'searchLazy';
                    if (warmDepth) await pool[method](engine.position, { depth: Math.min(depth, warmDepth) });
                    const raw = await pool[method](engine.position, { depth });
                    const candidate = summary(raw), comparison = classify(reference, candidate, optimalMoves);
                    if (!engine.legalMoves().includes(candidate.bestMove)) throw new Error('Illegal parallel move');
                    if (JSON.stringify(snapshotPosition(engine.position)) !== JSON.stringify(before))
                        throw new Error('Search changed input position');
                    const record = { position, depth, profile, mode, shared, trial, reference, candidate,
                        privateReference, matchedCache: classify(shared ? reference : privateReference, candidate, optimalMoves),
                        optimalMoves, ...comparison };
                    records.push(record);
                    if (!options.quiet) process.stderr.write(`${position.id} d${depth} ${profile} ${mode} shared=${shared} ${trial + 1}/${runs}: ${comparison.classification}; matched-cache=${record.matchedCache.classification}\n`);
                    options.onRecord?.(record);
                } finally { await pool.close(); }
            }
        } finally { await engine.close(); }
    }
    for (const [file, hash] of Object.entries(sourceSha256))
        if (sha(path.join(__dirname, '..', file)) !== hash) throw new Error('Sources changed during diagnosis: ' + file);
    if (configuration && ((configuration.evalFile && sha(configuration.evalFile)) !== configuration.evalSha256
        || sha(path.join(__dirname, '..', 'config/search-config.json')) !== configuration.searchConfigSha256))
        throw new Error('Assets changed during diagnosis');
    return { format: 'js-russian-draughts-parallel-diagnosis-v1', sourceSha256, configuration,
        node: process.version, arch: process.arch, threads, runs, profiles: Object.fromEntries(profiles.map(p => [p, PROFILES[p]])),
        records, summary: { total: records.length, scoreDifferences: records.filter(r => !r.sameScore).length,
            matchedCacheScoreDifferences: records.filter(r => !r.matchedCache.sameScore).length,
            verifiedTies: records.filter(r => r.classification === 'verified-tie').length,
            oracleFailures: records.filter(r => r.oracleOptimal === false).length } };
}

async function main() {
    const depths = (process.argv[2] || '6').split(',').map(Number);
    const output = path.resolve(process.argv[3] || 'reports/parallel-diagnosis-v1.json');
    const profiles = process.argv[4]?.split(','), runs = Number(process.argv[5] || 2);
    const positions = process.argv[6] === 'start' ? [{ id: 'start', fen: 'startpos' }] : undefined;
    const warmDepth = Number(process.argv[7] || 0);
    const threads = Number(process.argv[8] || 2);
    const report = await run({ depths, profiles, runs, positions, warmDepth, threads });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output + '.tmp', JSON.stringify(report, null, 2) + '\n');
    fs.renameSync(output + '.tmp', output);
    console.log(JSON.stringify({ output, ...report.summary }));
    if (report.summary.oracleFailures) process.exitCode = 1;
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
module.exports = { UNIFORM, PROFILES, classify, run };
