'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Engine } = require('./engine.js');
const { formatPdnMove } = require('./notation.js');
const { MoveList, generateAllMoves, decodeMove64 } = require('./movegen.js');

const engine = new Engine(workerData.engine || {});

parentPort.on('message', async message => {
    if (message.type === 'close') {
        await engine.close();
        process.exit(0);
    }
    if (message.type !== 'search') return;
    try {
        engine.setPosition(message.fen);
        const legal = new MoveList();
        generateAllMoves(engine.position, engine.position.sideToMove, legal);
        let captureMoves = 0;
        for (let index = 0; index < legal.count; index++)
            if (decodeMove64(legal.lo[index], legal.hi[index]).capture) captureMoves++;
        const options = { depth: message.depth, timeMs: message.timeMs,
            useBook: message.useBook !== false };
        const result = message.threads > 1
            ? await engine.searchParallel({ ...options, threads: message.threads })
            : engine.search(options);
        const move = result.moveLo || result.moveHi
            ? formatPdnMove(engine.position, result.moveLo, result.moveHi) : null;
        parentPort.postMessage({ id: message.id, ok: true, move,
            info: { score: result.score, depth: result.depth, nodes: result.nodes,
                qnodes: result.qnodes, timeMs: result.timeMs, nps: result.nps,
                tbHits: result.tbHits, legalMoves: legal.count, captureMoves,
                book: Boolean(result.book), forced: Boolean(result.forced) } });
    } catch (error) {
        parentPort.postMessage({ id: message.id, ok: false, error: error.stack || error.message });
    }
});
