'use strict';

const { formatPosition, parsePosition } = require('./notation.js');
const { NnuePosition } = require('./nnue.js');

// FEN alone loses both repetition history and the reversible-move clock.
function snapshotPosition(position) {
    const ply = position._historyPly;
    return { fen: formatPosition(position), reversiblePly: position.reversiblePly,
        keys: position._histKey.slice(0, ply), keysHi: position._histKeyHi.slice(0, ply),
        reversible: position._histReversible.slice(0, ply) };
}

function restorePosition(snapshot, nnue = null) {
    const parsed = parsePosition(snapshot.fen);
    const position = nnue ? NnuePosition.from(parsed, nnue) : parsed;
    position.reversiblePly = snapshot.reversiblePly;
    position._historyPly = snapshot.keys.length;
    position._histKey.set(snapshot.keys);
    position._histKeyHi.set(snapshot.keysHi);
    position._histReversible.set(snapshot.reversible);
    return position;
}

const now = () => performance.timeOrigin + performance.now();

// Control layout: stop flag, next move index, shared alpha. Claiming batches
// needs no message round trip and keeps working while the main JS thread searches.
function runRootQueue(searcher, position, task, mainThread = false) {
    const control = new Int32Array(task.control), results = [];
    searcher.stopSignal = control;
    while (!Atomics.load(control, 0) && now() < task.deadline) {
        const start = Atomics.add(control, 1, task.batchSize);
        if (start >= task.moves.length) break;
        for (let i = start; i < Math.min(task.moves.length, start + task.batchSize); i++) {
            if (Atomics.load(control, 0) || now() >= task.deadline) break;
            const move = task.moves[i], alpha = Atomics.load(control, 2);
            const result = searcher.searchRootMoveWindow(position, move.lo, move.hi,
                task.depth, alpha, task.deadline - now());
            results.push({ ...move, ...result, mainThread });
            if (!result.completed) break;
            if (result.exact) {
                let previous = Atomics.load(control, 2);
                while (result.score > previous) {
                    const observed = Atomics.compareExchange(control, 2, previous, result.score);
                    if (observed === previous) break;
                    previous = observed;
                }
            }
        }
    }
    return results;
}

module.exports = { snapshotPosition, restorePosition, runRootQueue, now };
