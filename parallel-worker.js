'use strict';

const { parentPort, workerData } = require('node:worker_threads');
const { Searcher } = require('./search.js');
const { NnueEvaluator } = require('./nnue.js');
const { createClassicalEvaluator } = require('./evaluator-loader.js');
const fs = require('node:fs');
const { TablebaseSet } = require('./tablebase-set.js');
const { restorePosition, runRootQueue, now } = require('./parallel-state.js');

const evalData = workerData.evalFile ? JSON.parse(fs.readFileSync(workerData.evalFile, 'utf8')) : null;
const nnue = evalData && String(evalData.format).startsWith('js-russian-draughts-nnue-')
    ? NnueEvaluator.load(workerData.evalFile) : null;
const evaluator = nnue ? position => nnue.evaluate(position)
    : evalData ? createClassicalEvaluator(evalData) : undefined;
const tablebase = workerData.tablebaseFile
    ? TablebaseSet.load(workerData.tablebaseFile, workerData.tablebaseOptions || {}) : null;
const searcher = new Searcher(workerData.sharedTT || workerData.hashMb,
    evaluator, { ...workerData.searchOptions, tablebase });
let position;
parentPort.on('message', task => {
    try {
        let result;
        if (task.mode === 'clear') {
            searcher.clear(!searcher.tt.shared);
            result = true;
        } else if (task.mode === 'prepare') {
            position = restorePosition(task.position, nnue);
            result = { key: position.key, keyHi: position.keyHi,
                reversiblePly: position.reversiblePly, historyPly: position.historyPly(),
                repetitions: position.repetitionCount() };
        } else if (task.mode === 'lazy') {
            searcher.stopSignal = new Int32Array(task.control);
            result = searcher.search(position, { depth: task.depth,
                timeMs: task.deadline - now(), rootOffset: task.offset, ttGeneration: task.ttGeneration });
            result.ttGeneration = searcher.tt.generation;
            result.nodes = searcher.nodes;
            result.qnodes = searcher.qnodes;
            result.tbHits = searcher.tbHits;
        } else if (task.mode === 'root') {
            result = runRootQueue(searcher, position, task);
        } else throw new Error('Unknown parallel task: ' + task.mode);
        parentPort.postMessage({ id: task.id, result });
    } catch (error) {
        if (task.control) Atomics.store(new Int32Array(task.control), 0, 1);
        parentPort.postMessage({ id: task.id, error: error.stack || String(error) });
    }
});
parentPort.postMessage({ ready: true });
