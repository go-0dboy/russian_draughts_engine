'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { formatPosition, parsePosition } = require('../notation.js');
const { Searcher } = require('../search.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { popcount } = require('../bitboard.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');

function makeRng(seed) {
    let state = seed | 0;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
}

function wilson(successes, count) {
    if (!count) return { low: null, high: null };
    const z = 1.959963984540054, p = successes / count, z2 = z * z;
    const center = (p + z2 / (2 * count)) / (1 + z2 / count);
    const radius = z * Math.sqrt((p * (1 - p) + z2 / (4 * count)) / count) / (1 + z2 / count);
    return { low: center - radius, high: center + radius };
}

async function samplePositions(filename, options) {
    const rng = makeRng(options.seed), reservoir = [];
    let games = 0, eligibleGames = 0;
    for await (const game of readGames(filename)) {
        const gameIndex = games++;
        if (gameIndex % options.validationModulo !== options.validationFold || game.moves.length <= options.minPly) continue;
        if ((options.validationSubModulo || 1) > 1
            && Math.floor(gameIndex / options.validationModulo) % options.validationSubModulo !== options.validationSubFold) continue;
        const span = game.moves.length - options.minPly;
        const targetPly = options.minPly + (rng() % span);
        let candidate = null;
        const replay = replayGame(game, (pos, move, ply) => {
            if (ply !== targetPly) return;
            const list = new MoveList(); generateAllMoves(pos, pos.sideToMove, list);
            const pieces = popcount(pos.b[0] | pos.b[1] | pos.b[2] | pos.b[3]);
            candidate = { fen: formatPosition(pos), humanLo: move.lo | 0, humanHi: move.hi | 0,
                humanMove: move64ToString(move.lo, move.hi), legalMoves: list.count,
                capture: (move.lo & (1 << 10)) !== 0, pieces, ply,
                game: gameIndex + 1, event: game.headers.Event || '', date: game.headers.Date || '', result: game.result };
        });
        if (!replay.ok || !candidate) continue;
        const seen = eligibleGames++;
        if (reservoir.length < options.samples) reservoir.push(candidate);
        else {
            const replacement = rng() % (seen + 1);
            if (replacement < options.samples) reservoir[replacement] = candidate;
        }
    }
    return { positions: reservoir, games, eligibleGames };
}

function newBucket() { return { positions: 0, matches: 0, randomExpected: 0 }; }
function add(bucket, matched, legalMoves) {
    bucket.positions++; if (matched) bucket.matches++; bucket.randomExpected += 1 / legalMoves;
}
function finish(bucket) {
    return { ...bucket, agreement: bucket.positions ? bucket.matches / bucket.positions : null,
        randomBaseline: bucket.positions ? bucket.randomExpected / bucket.positions : null,
        confidence95: wilson(bucket.matches, bucket.positions) };
}

function stage(sample) { return sample.pieces >= 20 ? 'opening' : sample.pieces >= 9 ? 'middlegame' : 'endgame'; }

async function benchmark(options) {
    const sampled = await samplePositions(options.pdn, options), reports = {};
    const evalParams = options.evalFile ? JSON.parse(fs.readFileSync(options.evalFile, 'utf8')) : null;
    const evaluator = evalParams ? createClassicalEvaluator(evalParams) : undefined;
    for (const depth of options.depths) {
        const searcher = new Searcher(options.hashMb, evaluator, options.searchOptions || {});
        const buckets = Object.fromEntries(['all', 'choice', 'forced', 'capture', 'quiet',
            'opening', 'middlegame', 'endgame'].map(name => [name, newBucket()]));
        let nodes = 0, ms = 0;
        const disagreements = [];
        for (let index = 0; index < sampled.positions.length; index++) {
            const sample = sampled.positions[index], pos = parsePosition(sample.fen);
            const started = performance.now(), result = searcher.search(pos, { depth });
            ms += performance.now() - started; nodes += result.nodes;
            const matched = result.moveLo === sample.humanLo && result.moveHi === sample.humanHi;
            add(buckets.all, matched, sample.legalMoves);
            add(buckets[sample.legalMoves === 1 ? 'forced' : 'choice'], matched, sample.legalMoves);
            add(buckets[sample.capture ? 'capture' : 'quiet'], matched, sample.legalMoves);
            add(buckets[stage(sample)], matched, sample.legalMoves);
            if (!matched && disagreements.length < 20) disagreements.push({ index, fen: sample.fen,
                human: sample.humanMove, engine: move64ToString(result.moveLo, result.moveHi),
                legalMoves: sample.legalMoves, score: result.score, event: sample.event, date: sample.date });
        }
        reports[depth] = { depth, nodes, ms, nps: Math.round(nodes * 1000 / ms),
            buckets: Object.fromEntries(Object.entries(buckets).map(([name, value]) => [name, finish(value)])), disagreements };
    }
    return { format: 'js-russian-draughts-human-agreement-v1', options: { ...options,
        pdn: path.basename(options.pdn), evalFile: options.evalFile ? path.basename(options.evalFile) : null },
        corpusGames: sampled.games, eligibleGames: sampled.eligibleGames, sampledPositions: sampled.positions.length,
        sample: sampled.positions, depths: reports };
}

async function main() {
    const depths = [...new Set((process.argv[2] || '4,6,8').split(',').map(Number).filter(n => n > 0))].sort((a, b) => a - b);
    const options = { depths, samples: Number(process.argv[3]) || 1000, minPly: Number(process.argv[4]) || 8,
        pdn: path.resolve(process.argv[5] || 'data/pdn/russian2012.pdn'), validationModulo: 10, validationFold: 0,
        validationSubModulo: Number(process.argv[10]) || 1, validationSubFold: Number(process.argv[11]) || 0,
        seed: 20260903, hashMb: 32, evalFile: process.argv[7] ? path.resolve(process.argv[7]) : null };
    if (process.argv[8] && process.argv[8] !== '-') {
        const profiles = JSON.parse(fs.readFileSync(path.resolve(process.argv[8]), 'utf8'));
        options.searchProfile = process.argv[9] || 'analysis';
        options.searchOptions = profiles.profiles[options.searchProfile] || {};
    }
    const report = await benchmark(options), output = path.resolve(process.argv[6] || 'reports/human-agreement.json');
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, output);
    const summary = {};
    for (const [depth, value] of Object.entries(report.depths)) summary[depth] = {
        all: value.buckets.all, choice: value.buckets.choice, forced: value.buckets.forced,
        capture: value.buckets.capture, quiet: value.buckets.quiet, nps: value.nps };
    console.log(JSON.stringify({ corpusGames: report.corpusGames, eligibleGames: report.eligibleGames,
        sampledPositions: report.sampledPositions, summary, output }, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { makeRng, wilson, samplePositions, benchmark };
