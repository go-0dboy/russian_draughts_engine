'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { Searcher } = require('../search.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { popcount } = require('../bitboard.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { RULES_REVISION } = require('../tablebase.js');

function parseArgs(argv) {
    const options = { pdn: 'data/pdn/russian2012.pdn', evalFiles: [], depth: 1,
        output: 'reports/corpus-agreement.json', checkpointGames: 500, startGame: 0,
        maxGames: Infinity, hashMb: 16, resume: false };
    for (let index = 0; index < argv.length; index++) {
        const key = argv[index];
        if (key === '--pdn') options.pdn = argv[++index];
        else if (key === '--eval') options.evalFiles.push(...argv[++index].split(',').filter(Boolean));
        else if (key === '--depth') options.depth = Number(argv[++index]);
        else if (key === '--output') options.output = argv[++index];
        else if (key === '--checkpoint-games') options.checkpointGames = Number(argv[++index]);
        else if (key === '--start-game') options.startGame = Number(argv[++index]);
        else if (key === '--max-games') options.maxGames = Number(argv[++index]);
        else if (key === '--hash-mb') options.hashMb = Number(argv[++index]);
        else if (key === '--resume') options.resume = true;
        else throw new Error(`Unknown argument: ${key}`);
    }
    if (!Number.isInteger(options.depth) || options.depth < 1) throw new Error('--depth must be >= 1');
    if (!options.evalFiles.length) throw new Error('At least one --eval file is required');
    return options;
}

function bucket() { return { positions: 0, matches: 0, randomExpected: 0 }; }
function buckets() {
    return Object.fromEntries(['all', 'choice', 'forced', 'capture', 'quiet',
        'opening', 'middlegame', 'endgame'].map(name => [name, bucket()]));
}
function record(target, matched, legalMoves) {
    target.positions++;
    if (matched) target.matches++;
    target.randomExpected += 1 / legalMoves;
}
function stage(pieces) { return pieces >= 20 ? 'opening' : pieces >= 9 ? 'middlegame' : 'endgame'; }
function finishBucket(value) {
    return { ...value, agreement: value.positions ? value.matches / value.positions : null,
        randomBaseline: value.positions ? value.randomExpected / value.positions : null };
}
function atomicWrite(filename, data) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const temporary = `${filename}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n');
    fs.renameSync(temporary, filename);
}

function createRun(filename, hashMb) {
    const absolute = path.resolve(filename);
    const params = JSON.parse(fs.readFileSync(absolute, 'utf8'));
    return { file: path.basename(absolute), searcher: new Searcher(hashMb, createClassicalEvaluator(params)),
        nodes: 0, ms: 0, searches: 0, buckets: buckets() };
}

function restoreState(options) {
    if (!options.resume || !fs.existsSync(options.output)) return null;
    const saved = JSON.parse(fs.readFileSync(options.output, 'utf8'));
    const files = options.evalFiles.map(file => path.basename(file));
    if (saved.format !== 'js-russian-draughts-corpus-agreement-v1'
        || saved.rulesRevision !== RULES_REVISION || saved.depth !== options.depth
        || saved.pdn !== path.basename(options.pdn)
        || JSON.stringify(saved.engines?.map(engine => engine.evalFile)) !== JSON.stringify(files))
        throw new Error('Checkpoint does not match PDN, depth, rules or EvalFiles');
    const runs = options.evalFiles.map((file, index) => {
        const run = createRun(file, options.hashMb), prior = saved.engines[index];
        run.nodes = prior.nodes; run.ms = prior.ms; run.searches = prior.searches;
        for (const [name, value] of Object.entries(prior.buckets)) run.buckets[name] = {
            positions: value.positions, matches: value.matches, randomExpected: value.randomExpected };
        return run;
    });
    return { nextGame: saved.nextGame, gamesSeen: saved.gamesSeen, gamesAccepted: saved.gamesAccepted,
        invalidGames: saved.invalidGames, plies: saved.plies, choicePlies: saved.choicePlies, runs };
}

function snapshotRuns(runs) {
    return runs.map(run => ({ nodes: run.nodes, ms: run.ms, searches: run.searches,
        buckets: Object.fromEntries(Object.entries(run.buckets)
            .map(([name, value]) => [name, { ...value }])) }));
}
function restoreRuns(runs, snapshot) {
    for (let index = 0; index < runs.length; index++) {
        runs[index].nodes = snapshot[index].nodes;
        runs[index].ms = snapshot[index].ms;
        runs[index].searches = snapshot[index].searches;
        runs[index].buckets = snapshot[index].buckets;
    }
}

function report(options, state, complete) {
    return { format: 'js-russian-draughts-corpus-agreement-v1', rulesRevision: RULES_REVISION,
        complete, book: false, forcedMovesSearched: false, pdn: path.basename(options.pdn),
        depth: options.depth, startGame: options.startGame, nextGame: state.nextGame,
        gamesSeen: state.gamesSeen, gamesAccepted: state.gamesAccepted,
        invalidGames: state.invalidGames, plies: state.plies, choicePlies: state.choicePlies,
        engines: state.runs.map(run => ({ evalFile: run.file, searches: run.searches,
            nodes: run.nodes, ms: run.ms, nps: run.ms ? Math.round(run.nodes * 1000 / run.ms) : 0,
            buckets: Object.fromEntries(Object.entries(run.buckets)
                .map(([name, value]) => [name, finishBucket(value)])) })) };
}

async function benchmark(options) {
    options = { ...options, pdn: path.resolve(options.pdn), output: path.resolve(options.output) };
    const restored = restoreState(options);
    if (restored) options.startGame = restored.nextGame;
    const state = restored || { nextGame: options.startGame, gamesSeen: 0, gamesAccepted: 0,
        invalidGames: 0, plies: 0, choicePlies: 0,
        runs: options.evalFiles.map(file => createRun(file, options.hashMb)) };
    let gameIndex = 0, processed = 0, hitLimit = false;
    for await (const game of readGames(options.pdn)) {
        if (gameIndex++ < options.startGame) continue;
        if (processed >= options.maxGames) { hitLimit = true; break; }
        const gameNumber = gameIndex - 1;
        const before = snapshotRuns(state.runs);
        let gamePlies = 0, gameChoices = 0;
        const replay = replayGame(game, (position, human, ply) => {
            const list = new MoveList();
            generateAllMoves(position, position.sideToMove, list);
            if (!list.count) return;
            const forced = list.count === 1;
            const capture = (human.lo & (1 << 10)) !== 0;
            const pieces = popcount(position.b[0] | position.b[1] | position.b[2] | position.b[3]);
            gamePlies++;
            if (!forced) gameChoices++;
            for (const run of state.runs) {
                let matched = true;
                if (!forced) {
                    const started = performance.now();
                    const result = run.searcher.search(position, { depth: options.depth });
                    run.ms += performance.now() - started;
                    run.nodes += result.nodes;
                    run.searches++;
                    matched = result.moveLo === human.lo && result.moveHi === human.hi;
                }
                record(run.buckets.all, matched, list.count);
                record(run.buckets[forced ? 'forced' : 'choice'], matched, list.count);
                record(run.buckets[capture ? 'capture' : 'quiet'], matched, list.count);
                record(run.buckets[stage(pieces)], matched, list.count);
            }
        });
        state.gamesSeen++;
        state.nextGame = gameNumber + 1;
        if (replay.ok) {
            state.gamesAccepted++;
            state.plies += gamePlies;
            state.choicePlies += gameChoices;
        } else { restoreRuns(state.runs, before); state.invalidGames++; }
        processed++;
        if (options.checkpointGames > 0 && processed % options.checkpointGames === 0) {
            atomicWrite(options.output, report(options, state, false));
            const choices = state.runs.map(run => {
                const value = run.buckets.choice;
                return `${run.file}=${(100 * value.matches / Math.max(1, value.positions)).toFixed(2)}%`;
            }).join(', ');
            console.error(`games=${processed}, plies=${state.plies}, choice: ${choices}`);
        }
    }
    const result = report(options, state, !hitLimit);
    atomicWrite(options.output, result);
    return result;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const result = await benchmark(options);
    console.log(JSON.stringify(result, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { parseArgs, benchmark, bucket, record, finishBucket, restoreState };
