'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { formatPosition, parsePosition } = require('../notation.js');
const { Searcher } = require('../search.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { WHITE } = require('../types.js');

function openingPriority(index, seed) {
    let value = (index ^ seed) >>> 0;
    value = Math.imul(value ^ value >>> 16, 0x7feb352d);
    value = Math.imul(value ^ value >>> 15, 0x846ca68b);
    return (value ^ value >>> 16) >>> 0;
}

function compareOpenings(a, b) { return a.priority - b.priority || a.gameIndex - b.gameIndex; }

// Bounded max-heap: retain exactly the same lowest (priority, gameIndex)
// candidates as the former linear scan, in O(log reserve) per replacement.
function retainOpening(heap, candidate, limit) {
    if (heap.length < limit) {
        let index = heap.length;
        heap.push(candidate);
        while (index > 0) {
            const parent = (index - 1) >>> 1;
            if (compareOpenings(heap[parent], candidate) >= 0) break;
            heap[index] = heap[parent]; index = parent;
        }
        heap[index] = candidate;
        return;
    }
    if (compareOpenings(candidate, heap[0]) >= 0) return;
    let index = 0;
    while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1;
        if (child + 1 < heap.length && compareOpenings(heap[child + 1], heap[child]) > 0) child++;
        if (compareOpenings(candidate, heap[child]) >= 0) break;
        heap[index] = heap[child]; index = child;
    }
    heap[index] = candidate;
}

async function collectOpenings(filename, count, openingPly, seed = 0, split = null) {
    const openings = [], stride = 997, offset = Math.abs(seed | 0) % stride;
    if (split) {
        const reserve = count + 32, candidates = [];
        let current = 0;
        for await (const game of readGames(filename)) {
            const gameIndex = current++;
            if (game.headers.FEN || game.moves.length <= openingPly) continue;
            const validation = gameIndex % split.validationModulo === split.validationFold;
            if (split.mode === 'validation' ? !validation : validation) continue;
            const candidate = { game, gameIndex, priority: openingPriority(gameIndex, seed) };
            if (split.uniquePositions) candidates.push(candidate);
            else retainOpening(candidates, candidate, reserve);
        }
        candidates.sort((a, b) => a.priority - b.priority || a.gameIndex - b.gameIndex);
        const seen = new Set(split.excludedFens);
        for (const candidate of candidates) {
            let fen = null;
            const replay = replayGame(candidate.game, pos => {
                if (pos.historyPly() === openingPly) fen = formatPosition(pos);
            });
            if (replay.ok && fen && (!split.uniquePositions || !seen.has(fen))) {
                if (split.uniquePositions) seen.add(fen);
                openings.push({ fen, sourceGame: candidate.gameIndex + 1, event: candidate.game.headers.Event || '' });
            }
            if (openings.length >= count) break;
        }
        if (openings.length < count) throw new Error(`Only ${openings.length}/${count} openings collected`);
        return openings;
    }
    let index = 0;
    for await (const game of readGames(filename)) {
        const current = index++;
        if (game.headers.FEN || game.moves.length <= openingPly) continue;
        if (current % stride !== offset) continue;
        let fen = null;
        const replay = replayGame(game, pos => {
            if (pos.historyPly() === openingPly) fen = formatPosition(pos);
        });
        if (replay.ok && fen) {
            const opening = { fen, sourceGame: current + 1, event: game.headers.Event || '' };
            openings.push(opening);
        }
        if (!split && openings.length >= count) break;
    }
    if (openings.length < count) throw new Error(`Only ${openings.length}/${count} openings collected`);
    return openings;
}

function playGame(opening, whitePlayer, blackPlayer, options, totals) {
    const position = parsePosition(opening.fen), list = new MoveList();
    whitePlayer.searcher.clear(); blackPlayer.searcher.clear();
    const moves = [];
    for (let ply = 0; ply <= options.maxPly; ply++) {
        generateAllMoves(position, position.sideToMove, list);
        if (!list.count) return { result: position.sideToMove === WHITE ? 0 : 1,
            reason: 'no-legal-moves', plies: ply, moves };
        if (position.repetitionCount() >= 3 || position.reversiblePly >= 30)
            return { result: 0.5, reason: 'rule-draw', plies: ply, moves };
        if (ply === options.maxPly) break;
        const player = position.sideToMove === WHITE ? whitePlayer : blackPlayer;
        const started = performance.now();
        const found = player.searcher.search(position, { depth: player.depth, timeMs: options.timeMs ?? Infinity });
        const elapsed = performance.now() - started;
        const stat = totals.get(player.statKey ?? player.depth);
        stat.searches++; stat.nodes += found.nodes; stat.ms += elapsed;
        stat.depthSum = (stat.depthSum || 0) + found.depth;
        moves.push(move64ToString(found.moveLo, found.moveHi));
        position.doMove64(found.moveLo, found.moveHi);
    }
    return { result: 0.5, reason: 'max-ply', plies: options.maxPly, moves };
}

function estimateRatings(depths, pairings) {
    const ratings = new Map(depths.map(depth => [depth, 0]));
    for (let iteration = 0; iteration < 2000; iteration++) {
        const gradients = new Map(depths.map(depth => [depth, 0]));
        for (const match of pairings) {
            const ra = ratings.get(match.a), rb = ratings.get(match.b);
            const expected = 1 / (1 + 10 ** ((rb - ra) / 400));
            const actual = match.pointsA / match.games;
            gradients.set(match.a, gradients.get(match.a) + actual - expected);
            gradients.set(match.b, gradients.get(match.b) + expected - actual);
        }
        for (const depth of depths) ratings.set(depth, ratings.get(depth) + gradients.get(depth) * 0.5);
    }
    const mean = depths.reduce((sum, depth) => sum + ratings.get(depth), 0) / depths.length;
    return Object.fromEntries(depths.map(depth => [depth, Math.round(ratings.get(depth) - mean)]));
}

function interval(points, squares, games) {
    if (games < 2) return { scoreLow: 0, scoreHigh: 1, eloLow: null, eloHigh: null };
    const score = points / games;
    const variance = Math.max(0, (squares - games * score * score) / (games - 1));
    const radius = 1.96 * Math.sqrt(variance / games);
    const low = Math.max(0.001, score - radius), high = Math.min(0.999, score + radius);
    const elo = value => 400 * Math.log10(value / (1 - value));
    return { scoreLow: low, scoreHigh: high, eloLow: Math.round(elo(low)), eloHigh: Math.round(elo(high)) };
}

async function run(options) {
    const openings = await collectOpenings(options.pdn, options.openings, options.openingPly, options.seed);
    const totals = new Map(options.depths.map(depth => [depth, { games: 0, points: 0, wins: 0,
        draws: 0, losses: 0, pointSquares: 0, searches: 0, nodes: 0, ms: 0 }]));
    const pairings = [], games = [];
    for (let ai = 0; ai < options.depths.length; ai++) for (let bi = ai + 1; bi < options.depths.length; bi++) {
        const a = options.depths[ai], b = options.depths[bi];
        const pairing = { a, b, games: 0, pointsA: 0, pointSquaresA: 0, winsA: 0, draws: 0, winsB: 0 };
        const playerA = { depth: a, searcher: new Searcher(options.hashMb) };
        const playerB = { depth: b, searcher: new Searcher(options.hashMb) };
        for (let openingIndex = 0; openingIndex < openings.length; openingIndex++) {
            for (let reverse = 0; reverse < 2; reverse++) {
                const white = reverse ? playerB : playerA, black = reverse ? playerA : playerB;
                const game = playGame(openings[openingIndex], white, black, options, totals);
                const pointsA = reverse ? 1 - game.result : game.result;
                pairing.games++; pairing.pointsA += pointsA; pairing.pointSquaresA += pointsA * pointsA;
                if (pointsA === 1) pairing.winsA++; else if (pointsA === 0) pairing.winsB++; else pairing.draws++;
                for (const [depth, points] of [[a, pointsA], [b, 1 - pointsA]]) {
                    const stat = totals.get(depth); stat.games++; stat.points += points; stat.pointSquares += points * points;
                    if (points === 1) stat.wins++; else if (points === 0) stat.losses++; else stat.draws++;
                }
                games.push({ opening: openingIndex + 1, whiteDepth: white.depth, blackDepth: black.depth,
                    result: game.result === 1 ? '1-0' : game.result === 0 ? '0-1' : '1/2-1/2',
                    reason: game.reason, plies: game.plies });
                process.stderr.write(`depth ${a} vs ${b}: game ${pairing.games}/${openings.length * 2}\r`);
            }
        }
        process.stderr.write('\n');
        pairing.scoreA = pairing.pointsA / pairing.games;
        pairing.confidence95 = interval(pairing.pointsA, pairing.pointSquaresA, pairing.games);
        pairings.push(pairing);
    }
    const ratings = estimateRatings(options.depths, pairings), standings = {};
    for (const depth of options.depths) {
        const stat = totals.get(depth);
        standings[depth] = { ...stat, score: stat.points / stat.games, elo: ratings[depth],
            confidence95: interval(stat.points, stat.pointSquares, stat.games),
            nps: stat.ms ? Math.round(stat.nodes * 1000 / stat.ms) : 0 };
    }
    return { format: 'js-russian-draughts-depth-match-v1', options: { ...options, pdn: path.basename(options.pdn) },
        openings, standings, pairings, games };
}

async function main() {
    const depths = (process.argv[2] || '4,6,8').split(',').map(Number).filter(n => n > 0);
    if (new Set(depths).size < 2) throw new Error('Specify at least two distinct depths, e.g. 4,6,8');
    const options = { depths: [...new Set(depths)].sort((a, b) => a - b), openings: Number(process.argv[3]) || 6,
        openingPly: Number(process.argv[4]) || 8, maxPly: Number(process.argv[5]) || 160,
        pdn: path.resolve(process.argv[6] || 'data/pdn/russian2012.pdn'), hashMb: 16, seed: 20260903 };
    const report = await run(options), output = process.argv[7] && path.resolve(process.argv[7]);
    const json = JSON.stringify(report, null, 2);
    if (output) { const temp = output + '.tmp'; fs.writeFileSync(temp, json + '\n'); fs.renameSync(temp, output); }
    console.log(JSON.stringify({ standings: report.standings, pairings: report.pairings,
        games: report.games.length, output: output || null }, null, 2));
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { openingPriority, retainOpening, collectOpenings, playGame, estimateRatings, interval, run };
