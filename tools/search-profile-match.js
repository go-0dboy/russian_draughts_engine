'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Searcher } = require('../search.js');
const { evaluate } = require('../evaluate.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');
const { collectOpenings, playGame, interval } = require('./depth-match.js');

// Frozen pre-v2 settings. Keeping the reference explicit prevents an engine
// default change from silently turning an A/B match into candidate-vs-itself.
const LEGACY_SEARCH_OPTIONS = Object.freeze({
    threatQuiescence: false,
    forcedExtensions: false,
    promotionExtensions: false,
    maxExtensions: 0,
    lmr: true,
    lmrMinDepth: 3,
    lmrMoveIndex: 3
});

function loadProfile(file, name) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data.format !== 'js-russian-draughts-search-profiles-v1' || !data.profiles[name])
        throw new Error(`Unknown search profile: ${name}`);
    return data.profiles[name];
}
function loadEvaluator(file) {
    if (!file) return evaluate;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return createClassicalEvaluator(data);
}

async function run(options) {
    const profile = loadProfile(options.profiles, options.profile);
    const openings = options.openingsData || await collectOpenings(options.pdn, options.openings, 8, 20260903,
        options.openingSplit || null);
    const totals = new Map([['baseline', { searches: 0, nodes: 0, ms: 0 }],
        ['candidate', { searches: 0, nodes: 0, ms: 0 }]]);
    const baseline = { depth: options.depth, statKey: 'baseline',
        searcher: new Searcher(32, evaluate, LEGACY_SEARCH_OPTIONS) };
    const candidate = { depth: options.depth, statKey: 'candidate',
        searcher: new Searcher(32, loadEvaluator(options.evalFile), profile) };
    let points = 0, squares = 0, wins = 0, draws = 0, losses = 0;
    const games = [];
    for (let i = 0; i < openings.length; i++) for (let reverse = 0; reverse < 2; reverse++) {
        const game = playGame(openings[i], reverse ? baseline : candidate, reverse ? candidate : baseline,
            { maxPly: 160, timeMs: options.timeMs }, totals);
        const score = reverse ? 1 - game.result : game.result;
        points += score; squares += score * score;
        if (score === 1) wins++; else if (score === 0) losses++; else draws++;
        games.push({ opening: i + 1, openingSourceGame: openings[i].sourceGame,
            candidateColor: reverse ? 'black' : 'white', score,
            reason: game.reason, plies: game.plies });
        if (!options.quiet) process.stderr.write(`${options.label || options.profile}: ${games.length}/${openings.length * 2}\r`);
    }
    if (!options.quiet) process.stderr.write('\n');
    const speed = Object.fromEntries([...totals].map(([key, value]) => [key, { ...value,
        nps: value.ms ? Math.round(value.nodes * 1000 / value.ms) : 0 }])) ;
    const score = points / games.length;
    return { format: 'js-russian-draughts-search-profile-match-v1', profile: options.profile,
        searchOptions: profile, baselineSearchOptions: LEGACY_SEARCH_OPTIONS,
        evalFile: options.evalFile ? path.basename(options.evalFile) : null,
        depth: options.depth, timeMs: options.timeMs ?? null, openings: options.openings,
        openingSplit: options.openingSplit || null, wins, draws, losses, points, score,
        elo: Math.round(400 * Math.log10(Math.max(0.001, score) / Math.max(0.001, 1 - score))),
        confidence95: interval(points, squares, games.length), speed, games };
}

async function main() {
    const options = { profile: process.argv[2] || 'analysis', depth: Number(process.argv[3]) || 6,
        openings: Number(process.argv[4]) || 20, pdn: path.resolve(process.argv[5] || 'data/pdn/russian2012.pdn'),
        output: path.resolve(process.argv[6] || `reports/profile-${process.argv[2] || 'analysis'}.json`),
        evalFile: process.argv[7] && process.argv[7] !== '-' ? path.resolve(process.argv[7]) : null,
        timeMs: process.argv[8] ? Number(process.argv[8]) : undefined,
        profiles: path.resolve(process.argv[9] || 'config/search-profiles.json') };
    const report = await run(options), temp = options.output + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, options.output);
    console.log(JSON.stringify({ ...report, games: report.games.length, output: options.output }, null, 2));
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { LEGACY_SEARCH_OPTIONS, loadProfile, loadEvaluator, run };
