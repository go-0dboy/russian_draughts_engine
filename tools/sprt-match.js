'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Searcher } = require('../search.js');
const { evaluate } = require('../evaluate.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { NnueEvaluator, NnuePosition } = require('../nnue.js');
const { OpeningBook } = require('../book.js');
const { ProfessionalPolicy } = require('../policy.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { parsePosition } = require('../notation.js');
const { WHITE } = require('../types.js');
const { collectOpenings } = require('./depth-match.js');
const { Sprt } = require('../sprt.js');
const { RULES_REVISION } = require('../tablebase.js');

function sha256(filename) {
    return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}

function makePlayer(kind, file, depth, statKey, evalFile = null, timeMs = null, skipForcedSearch = false) {
    let nnue = null, evaluator = evaluate;
    if (kind === 'eval' || kind === 'search' && evalFile) {
        const modelFile = kind === 'eval' ? file : evalFile;
        const params = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
        if (String(params.format).startsWith('js-russian-draughts-nnue-')) {
            nnue = NnueEvaluator.load(modelFile); evaluator = position => nnue.evaluate(position);
        } else evaluator = createClassicalEvaluator(params);
    }
    const policy = kind === 'policy' ? ProfessionalPolicy.load(file) : null;
    const searchOptions = kind === 'search' ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    return { kind, depth, timeMs, statKey, nnue, policy, skipForcedSearch,
        book: kind === 'book' ? OpeningBook.load(file) : null,
        searcher: new Searcher(32, evaluator, { ...searchOptions, policy }) };
}

function play(opening, white, black, maxPly, totals) {
    const parsed = parsePosition(opening.fen), nnue = white.nnue || black.nnue;
    const pos = nnue ? NnuePosition.from(parsed, nnue) : parsed, list = new MoveList(), moves = [];
    let forcedMoves = 0;
    white.searcher.clear(); black.searcher.clear();
    for (let ply = 0; ply <= maxPly; ply++) {
        generateAllMoves(pos, pos.sideToMove, list);
        if (!list.count) return { result: pos.sideToMove === WHITE ? 0 : 1,
            reason: 'no-legal-moves', plies: ply, moves, forcedMoves };
        if (pos.repetitionCount() >= 3 || pos.reversiblePly >= 30)
            return { result: 0.5, reason: 'rule-draw', plies: ply, moves, forcedMoves };
        if (ply === maxPly) break;
        const player = pos.sideToMove === WHITE ? white : black;
        let selected = player.book && player.book.probe(pos, 0), found;
        if (list.count === 1 && player.skipForcedSearch) {
            found = { moveLo: list.lo[0], moveHi: list.hi[0], nodes: 0 };
            forcedMoves++;
        } else if (selected) found = { moveLo: selected.lo, moveHi: selected.hi, nodes: 0 };
        else {
            const started = performance.now();
            found = player.searcher.search(pos, { depth: player.depth,
                timeMs: player.timeMs == null ? Infinity : player.timeMs });
            const stat = totals[player.statKey]; stat.searches++; stat.nodes += found.nodes;
            stat.ms += performance.now() - started;
        }
        moves.push(move64ToString(found.moveLo, found.moveHi));
        pos.doMove64(found.moveLo, found.moveHi);
    }
    return { result: 0.5, reason: 'max-ply', plies: maxPly, moves, forcedMoves };
}

function makePlayers(options) {
    const baseline = options.baselineFile
        ? makePlayer(options.kind, options.baselineFile, options.depth, 'baseline', options.evalFile,
            options.timeMs, options.skipForcedSearch)
        : makePlayer('baseline', null, options.depth, 'baseline', null, options.timeMs, options.skipForcedSearch);
    const candidate = makePlayer(options.kind, options.candidate, options.depth, 'candidate', options.evalFile,
        options.timeMs, options.skipForcedSearch);
    return { baseline, candidate };
}

async function run(options, players = null) {
    const totals = { baseline: { searches: 0, nodes: 0, ms: 0 }, candidate: { searches: 0, nodes: 0, ms: 0 } };
    const sprt = new Sprt(options), games = [];
    let wins = 0, draws = 0, losses = 0;
    const previous = options.resumeReport;
    if (previous) {
        if (previous.rulesRevision !== RULES_REVISION
            || previous.candidate !== path.basename(options.candidate) || previous.kind !== options.kind
            || previous.candidateSha256 !== options.candidateSha256
            || (previous.baseline || '') !== (options.baselineFile ? path.basename(options.baselineFile) : '')
            || (previous.baselineSha256 || '') !== (options.baselineSha256 || '')
            || (previous.evalSha256 || '') !== (options.evalSha256 || '')
            || previous.depth !== options.depth || (previous.timeMs ?? null) !== (options.timeMs ?? null)
            || previous.maxPly !== options.maxPly || previous.openingPly !== options.openingPly
            || previous.seed !== options.seed
            || (previous.skipForcedSearch === true) !== (options.skipForcedSearch === true)
            || previous.openingSplit?.mode !== options.openingSplit?.mode
            || previous.openingSplit?.validationModulo !== options.openingSplit?.validationModulo
            || previous.openingSplit?.validationFold !== options.openingSplit?.validationFold
            || Boolean(previous.openingSplit?.uniquePositions) !== Boolean(options.openingSplit?.uniquePositions)
            || ['elo0', 'elo1', 'alpha', 'beta'].some(key => previous.sprt?.[key] !== sprt[key]))
            throw new Error('Resume report is incompatible with this campaign');
        for (const game of previous.games || []) {
            sprt.add(game.points); games.push(game);
            if (game.points === 1) wins++; else if (game.points === 0) losses++; else draws++;
        }
        for (const key of ['baseline', 'candidate']) if (previous.speed?.[key])
            Object.assign(totals[key], previous.speed[key], { nps: undefined });
    }
    if (games.length >= options.maxGames
        || (options.stopOnDecision !== false && games.length % 2 === 0 && sprt.status() !== 'continue'))
        return makeReport(options, wins, draws, losses, sprt, totals, games);
    const openingCount = Math.ceil(options.maxGames / 2);
    const openings = options.openingsData || await collectOpenings(options.pdn, openingCount,
        options.openingPly, options.seed, options.openingSplit);
    const { baseline, candidate } = players || makePlayers(options);
    let gameIndex = 0, resumedGames = games.length;
    outer: for (let i = 0; i < openings.length; i++) {
        for (let reverse = 0; reverse < 2; reverse++) {
            if (gameIndex < resumedGames) {
                const old = games[gameIndex];
                if (old.openingSourceGame != null && old.openingSourceGame !== openings[i].sourceGame)
                    throw new Error(`Resume opening mismatch at game ${gameIndex + 1}`);
                gameIndex++; continue;
            }
            gameIndex++;
            const white = reverse ? baseline : candidate, black = reverse ? candidate : baseline;
            const game = play(openings[i], white, black, options.maxPly, totals);
            const points = reverse ? 1 - game.result : game.result;
            if (points === 1) wins++; else if (points === 0) losses++; else draws++;
            const status = sprt.add(points);
            games.push({ opening: i + 1, openingSourceGame: openings[i].sourceGame,
                candidateColor: reverse ? 'black' : 'white', points,
                result: game.result === 1 ? '1-0' : game.result === 0 ? '0-1' : '1/2-1/2',
                reason: game.reason, plies: game.plies, forcedMoves: game.forcedMoves || 0 });
            options.onProgress?.({ games: games.length, maxGames: options.maxGames,
                wins, draws, losses, status, llr: sprt.llr });
            if (!options.quiet)
                process.stderr.write(`SPRT ${games.length}/${options.maxGames}: ${status}, llr=${sprt.llr.toFixed(3)}\r`);
            if (reverse && games.length % (options.checkpointGames || 20) === 0 && options.onCheckpoint)
                options.onCheckpoint(makeReport(options, wins, draws, losses, sprt, totals, games));
            // Always finish the color-reversed pair before making a decision.
            if (options.stopOnDecision !== false && reverse && status !== 'continue') break outer;
            if (games.length >= options.maxGames) break outer;
        }
    }
    if (!options.quiet) process.stderr.write('\n');
    return makeReport(options, wins, draws, losses, sprt, totals, games);
}

function makeReport(options, wins, draws, losses, sprt, totals, games) {
    const speed = Object.fromEntries(Object.entries(totals).map(([key, stat]) => [key,
        { ...stat, nps: stat.ms ? Math.round(stat.nodes * 1000 / stat.ms) : 0 }]));
    return { format: 'js-russian-draughts-sprt-v2', rulesRevision: RULES_REVISION, kind: options.kind,
        candidate: path.basename(options.candidate), candidateSha256: options.candidateSha256,
        baseline: options.baselineFile ? path.basename(options.baselineFile) : '',
        baselineSha256: options.baselineSha256 || '',
        evalFile: options.evalFile ? path.basename(options.evalFile) : '', evalSha256: options.evalSha256 || '',
        depth: options.depth, timeMs: options.timeMs ?? null, maxGames: options.maxGames,
        skipForcedSearch: options.skipForcedSearch === true,
        openingPly: options.openingPly, openingSplit: options.openingSplit, seed: options.seed,
        maxPly: options.maxPly, wins, draws, losses,
        sprt: sprt.report(), speed, games };
}

async function main() {
    const kind = (process.argv[2] || 'eval').toLowerCase();
    if (!['eval', 'book', 'policy', 'search'].includes(kind)) throw new Error('kind must be eval, book, policy, or search');
    const options = { kind, candidate: path.resolve(process.argv[3]
        || (kind === 'book' ? 'books/book.json' : 'models/nnue/candidate-v2.q.json')),
        depth: Number(process.argv[4]) || 6, maxGames: Number(process.argv[5]) || 200,
        pdn: path.resolve(process.argv[6] || 'data/pdn/russian2012.pdn'),
        output: path.resolve(process.argv[7] || `reports/sprt-${kind}.json`), openingPly: 8, maxPly: 160,
        seed: 20260904, elo0: Number(process.argv[8] ?? -5), elo1: Number(process.argv[9] ?? 20),
        alpha: 0.05, beta: 0.05,
        openingSplit: { mode: process.argv[10] || 'validation', validationModulo: 10, validationFold: 0 } };
    options.candidateSha256 = sha256(options.candidate);
    const resume = process.argv[11] === 'resume';
    const baselineArgument = resume ? process.argv[12] : process.argv[11];
    if (baselineArgument && baselineArgument !== '-' && (kind === 'book' || kind === 'eval' || kind === 'search')) {
        options.baselineFile = path.resolve(baselineArgument);
        options.baselineSha256 = sha256(options.baselineFile);
    }
    const evalArgument = resume ? process.argv[13] : process.argv[12];
    if (kind === 'search') {
        if (!options.baselineFile || !evalArgument) throw new Error('search SPRT requires baseline search file and EvalFile');
        options.evalFile = path.resolve(evalArgument); options.evalSha256 = sha256(options.evalFile);
    }
    // Keep the existing positional time control for search campaigns.
    const tail = process.argv.slice(kind === 'search' ? (resume ? 14 : 13) : (resume ? 13 : 12));
    if (kind === 'search' && tail.length && !tail[0].startsWith('--')) {
        options.timeMs = Number(tail.shift());
        if (!(options.timeMs > 0) || !Number.isFinite(options.timeMs))
            throw new RangeError('search SPRT timeMs must be finite and positive');
    }
    for (let i = 0; i < tail.length; i++) {
        const flag = tail[i];
        if (flag === 'skip-forced' || flag === '--skip-forced') options.skipForcedSearch = true;
        else if (flag === '--unique-openings') options.openingSplit.uniquePositions = true;
        else if (flag === '--time-ms') {
            options.timeMs = Number(tail[++i]);
            if (!(options.timeMs > 0) || !Number.isFinite(options.timeMs))
                throw new RangeError('--time-ms must be finite and positive');
        } else throw new Error('Unknown SPRT option: ' + flag);
    }
    if (resume && fs.existsSync(options.output))
        options.resumeReport = JSON.parse(fs.readFileSync(options.output, 'utf8'));
    options.onCheckpoint = report => {
        const checkpoint = options.output + '.tmp';
        fs.writeFileSync(checkpoint, JSON.stringify(report, null, 2) + '\n');
        fs.renameSync(checkpoint, options.output);
    };
    const report = await run(options), temp = options.output + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, options.output);
    console.log(JSON.stringify({ ...report, games: report.games.length, output: options.output }, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { sha256, makePlayer, makePlayers, play, run, makeReport };
