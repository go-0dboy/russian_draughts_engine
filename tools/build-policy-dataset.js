'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { positionKey, whiteResult } = require('../book.js');
const { formatPosition, formatPdnMove } = require('../notation.js');
const { RULES_REVISION } = require('../tablebase.js');

const NAG_WEIGHT = new Map([[1, 1.5], [2, 0], [3, 2], [4, 0], [5, 0.75], [6, 0.25]]);

function annotationWeight(annotation) {
    let weight = 1;
    for (const nag of annotation?.nags || []) if (NAG_WEIGHT.has(nag)) weight *= NAG_WEIGHT.get(nag);
    if (annotation?.symbolic?.startsWith('??') || annotation?.symbolic === '?') return 0;
    if (annotation?.symbolic?.startsWith('!!')) weight *= 2;
    else if (annotation?.symbolic === '!') weight *= 1.5;
    else if (annotation?.symbolic === '?!') weight *= 0.25;
    else if (annotation?.symbolic === '!?') weight *= 0.75;
    return weight;
}

function addSample(table, pos, move, ply, outcome, annotation, stats) {
    const weight = annotationWeight(annotation);
    stats.samples++;
    if (weight === 0) { stats.rejectedMistakes++; return; }
    if (weight !== 1) stats.weightedAnnotations++;
    const key = positionKey(pos);
    let entry = table.get(key);
    if (!entry) table.set(key, entry = { key, fen: formatPosition(pos), firstPly: ply,
        lastPly: ply, visits: 0, weight: 0, moves: new Map() });
    entry.firstPly = Math.min(entry.firstPly, ply); entry.lastPly = Math.max(entry.lastPly, ply);
    entry.visits++; entry.weight += weight;
    const moveKey = `${move.lo >>> 0}:${move.hi >>> 0}`;
    let stat = entry.moves.get(moveKey);
    if (!stat) entry.moves.set(moveKey, stat = { lo: move.lo | 0, hi: move.hi | 0,
        move: formatPdnMove(pos, move.lo, move.hi), visits: 0, weight: 0,
        wins: 0, draws: 0, losses: 0 });
    stat.visits++; stat.weight += weight;
    const perspective = pos.sideToMove === 0 ? outcome : -outcome;
    if (perspective > 0) stat.wins += weight;
    else if (perspective < 0) stat.losses += weight;
    else stat.draws += weight;
}

function serializable(entry) {
    const moves = [...entry.moves.values()].sort((a, b) => b.weight - a.weight
        || b.visits - a.visits || (a.lo >>> 0) - (b.lo >>> 0));
    const total = moves.reduce((sum, move) => sum + move.weight, 0) || 1;
    return { key: entry.key, fen: entry.fen, firstPly: entry.firstPly,
        lastPly: entry.lastPly, visits: entry.visits, weight: entry.weight,
        moves: moves.map(move => ({ ...move, policy: move.weight / total })) };
}

function writeJsonl(filename, table, minWeight) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.tmp`, fd = fs.openSync(temporary, 'w');
    let positions = 0, moves = 0;
    try {
        for (const key of [...table.keys()].sort()) {
            const entry = table.get(key);
            if (entry.weight < minWeight) continue;
            const data = serializable(entry);
            fs.writeSync(fd, JSON.stringify(data) + '\n'); positions++; moves += data.moves.length;
        }
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, filename);
    return { file: path.basename(filename), positions, moves, minWeight };
}

function validatePolicy(train, validation, minWeight) {
    let positions = 0, visits = 0, matched = 0, probability = 0;
    for (const [key, heldout] of validation) {
        const learned = train.get(key);
        if (!learned || learned.weight < minWeight) continue;
        const policy = serializable(learned), probabilities = new Map(policy.moves.map(move =>
            [`${move.lo >>> 0}:${move.hi >>> 0}`, move.policy]));
        positions++;
        const best = `${policy.moves[0].lo >>> 0}:${policy.moves[0].hi >>> 0}`;
        for (const [moveKey, move] of heldout.moves) {
            visits += move.visits;
            if (moveKey === best) matched += move.visits;
            probability += move.visits * (probabilities.get(moveKey) || 0);
        }
    }
    return { coveredPositions: positions, heldoutVisits: visits,
        top1Agreement: visits ? matched / visits : 0,
        meanPlayedMoveProbability: visits ? probability / visits : 0 };
}

async function build(input, prefix, options = {}) {
    const maxPly = options.maxPly || 48, minWeight = options.minWeight || 3;
    const validationModulo = options.validationModulo || 10, validationFold = options.validationFold || 0;
    const train = new Map(), validation = new Map();
    const stats = { games: 0, accepted: 0, setup: 0, unknownResult: 0,
        samples: 0, rejectedMistakes: 0, weightedAnnotations: 0 };
    for await (const game of readGames(input)) {
        const gameIndex = stats.games++, outcome = whiteResult(game.result);
        if (game.headers.FEN) { stats.setup++; continue; }
        if (outcome == null) { stats.unknownResult++; continue; }
        const table = gameIndex % validationModulo === validationFold ? validation : train;
        const replay = replayGame(game, (pos, move, ply) => {
            if (ply < maxPly) addSample(table, pos, move, ply, outcome, game.annotations?.[ply], stats);
        });
        if (replay.ok) stats.accepted++;
    }
    const trainInfo = writeJsonl(`${prefix}.train.jsonl`, train, minWeight);
    const validationInfo = writeJsonl(`${prefix}.validation.jsonl`, validation, 1);
    const report = { format: 'js-russian-draughts-policy-dataset-v1', rulesRevision: RULES_REVISION,
        source: path.basename(input), maxPly, minWeight,
        split: { validationModulo, validationFold }, stats,
        train: trainInfo, validation: validationInfo,
        holdout: validatePolicy(train, validation, minWeight) };
    fs.writeFileSync(`${prefix}.meta.json`, JSON.stringify(report, null, 2) + '\n');
    return report;
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const prefix = path.resolve(process.argv[3] || 'data/policy/professional-v1');
    const maxPly = Number(process.argv[4]) || 48, minWeight = Number(process.argv[5]) || 3;
    console.log(JSON.stringify(await build(input, prefix, { maxPly, minWeight }), null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { NAG_WEIGHT, annotationWeight, addSample, serializable, validatePolicy, build };
