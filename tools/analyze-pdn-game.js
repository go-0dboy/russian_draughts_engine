'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, initialPosition } = require('../pdn.js');
const { Engine } = require('../engine.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { findLegalMove, formatPdnMove, formatPosition } = require('../notation.js');
const { WHITE } = require('../types.js');
const { RULES_REVISION, positionPieceCount } = require('../tablebase.js');

async function loadGame(filename, requested = 'last') {
    const games = [];
    for await (const game of readGames(filename)) games.push(game);
    if (!games.length) throw new Error(`No games in ${filename}`);
    const index = requested === 'last' ? games.length - 1 : Number(requested) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= games.length)
        throw new Error(`Game must be 1..${games.length} or last`);
    return { game: games[index], index, total: games.length };
}

function sameMove(a, b) { return a.moveLo === b.lo && a.moveHi === b.hi; }

async function analyze(filename, requested, depth, output) {
    const loaded = await loadGame(filename, requested);
    const engine = new Engine({ book: false, hashMb: 128 });
    engine.position = initialPosition(loaded.game);
    engine.searcher.clear();
    const list = new MoveList(), records = [];
    try {
        for (let ply = 0; ply < loaded.game.moves.length; ply++) {
            const text = loaded.game.moves[ply], side = engine.position.sideToMove;
            const played = findLegalMove(engine.position, text, list);
            if (!played) throw new Error(`Illegal move ${ply + 1}: ${text}`);
            generateAllMoves(engine.position, side, list);
            const legalMoves = list.count, fen = formatPosition(engine.position);
            const tablebase = engine.tablebase?.probe(engine.position) || null;
            const best = engine.search({ depth, useBook: false });
            const bestPdn = best.moveLo || best.moveHi
                ? formatPdnMove(engine.position, best.moveLo, best.moveHi) : '(none)';
            const playedResult = sameMove(best, played) ? best
                : engine.searcher.searchRootMove(engine.position, played.lo, played.hi, depth);
            const loss = Math.max(0, best.score - playedResult.score);
            records.push({ ply: ply + 1, moveNumber: (ply >> 1) + 1,
                side: side === WHITE ? 'white' : 'black', move: text, bestMove: bestPdn,
                matchedBest: sameMove(best, played), scoreStm: playedResult.score,
                evalWhite: side === WHITE ? playedResult.score : -playedResult.score,
                bestScoreStm: best.score, loss, depth,
                nodes: playedResult.nodes || 0, qnodes: playedResult.qnodes || 0,
                timeMs: playedResult.timeMs || 0, nps: playedResult.nps || 0,
                legalMoves, pieces: positionPieceCount(engine.position),
                reversiblePly: engine.position.reversiblePly, tablebase, fen,
                pv: best.pvText || [] });
            engine.position.doMove64(played.lo, played.hi);
        }
    } finally { await engine.close(); }
    const report = { format: 'js-russian-draughts-pdn-analysis-v1', rulesRevision: RULES_REVISION,
        source: path.basename(filename), game: loaded.index + 1, games: loaded.total, depth,
        headers: loaded.game.headers, records,
        blackMistakes: records.filter(record => record.side === 'black' && record.loss > 0)
            .sort((a, b) => b.loss - a.loss).slice(0, 20).map(record => ({ ply: record.ply,
                moveNumber: record.moveNumber, move: record.move, bestMove: record.bestMove,
                loss: record.loss, scoreStm: record.scoreStm, bestScoreStm: record.bestScoreStm,
                evalWhite: record.evalWhite, pieces: record.pieces, fen: record.fen })) };
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const temporary = `${output}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(report, null, 2) + '\n');
    fs.renameSync(temporary, output);
    return report;
}

async function main() {
    const filename = path.resolve(process.argv[2] || 'data/pdn/console-games.pdn');
    const requested = process.argv[3] || 'last';
    const depth = Math.max(1, Math.min(30, Number(process.argv[4]) || 10));
    const output = path.resolve(process.argv[5] || 'reports/console-game-analysis.json');
    const report = await analyze(filename, requested, depth, output);
    console.log(JSON.stringify({ output, game: report.game, depth,
        blackMistakes: report.blackMistakes.slice(0, 10) }, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { loadGame, analyze };
