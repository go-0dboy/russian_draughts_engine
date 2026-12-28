'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { MoveList, generateAllMoves } = require('./movegen.js');
const { TranspositionTable } = require('./tt.js');
const { Searcher, MAX_PLY } = require('./search.js');
const { VALUE_MATE } = require('./types.js');
const { NnueEvaluator } = require('./nnue.js');
const { createClassicalEvaluator } = require('./evaluator-loader.js');
const { TablebaseSet } = require('./tablebase-set.js');
const { snapshotPosition, restorePosition, runRootQueue, now } = require('./parallel-state.js');

function integer(value, fallback, min, max, name) {
    value ??= fallback;
    if (!Number.isInteger(value) || value < min || value > max)
        throw new RangeError(name + ' must be an integer in [' + min + ', ' + max + ']');
    return value;
}

class ParallelSearcher {
    constructor(options = {}) {
        this.threads = integer(options.threads, 2, 2, 32, 'threads');
        this.hashMb = options.hashMb || 32;
        this.shared = options.shared !== false;
        this.evalFile = options.evalFile || null;
        this.tablebaseFile = options.tablebaseFile || null;
        this.tablebaseOptions = options.tablebaseOptions || {};
        this.searchOptions = options.searchOptions || {};
        this.sharedTT = this.shared ? TranspositionTable.createShared(this.hashMb) : null;
        const evalData = this.evalFile ? JSON.parse(fs.readFileSync(this.evalFile, 'utf8')) : null;
        this.mainNnue = evalData && String(evalData.format).startsWith('js-russian-draughts-nnue-')
            ? NnueEvaluator.load(this.evalFile) : null;
        this.mainEvaluator = this.mainNnue ? position => this.mainNnue.evaluate(position)
            : evalData ? createClassicalEvaluator(evalData) : undefined;
        this.mainTablebase = this.tablebaseFile ? TablebaseSet.load(this.tablebaseFile, this.tablebaseOptions) : null;
        this.mainSearcher = new Searcher(this.sharedTT || Math.max(1, Math.floor(this.hashMb / this.threads)),
            this.mainEvaluator, { ...this.searchOptions, tablebase: this.mainTablebase });
        this.workers = [];
        this.job = null;
        this.closed = false;
        this.failure = null;
        this.sequence = 0;
        this.pending = new Map();
        const ready = [];
        for (let i = 0; i < this.threads - 1; i++) {
            const worker = new Worker(path.join(__dirname, 'parallel-worker.js'), { workerData: {
                hashMb: Math.max(1, Math.floor(this.hashMb / this.threads)), sharedTT: this.sharedTT,
                evalFile: this.evalFile, tablebaseFile: this.tablebaseFile,
                tablebaseOptions: this.tablebaseOptions, searchOptions: this.searchOptions,
            }});
            ready.push(new Promise((resolve, reject) => {
                const onFailure = error => { reject(error); this._fail(error); };
                worker.on('message', message => {
                    if (message.ready) { resolve(); return; }
                    const pending = this.pending.get(message.id);
                    if (!pending || pending.worker !== worker) return;
                    this.pending.delete(message.id);
                    if (message.error) { pending.reject(new Error(message.error)); this._fail(new Error(message.error)); }
                    else pending.resolve(message.result);
                });
                worker.on('error', onFailure);
                worker.on('exit', code => {
                    const error = new Error('Parallel worker exited: ' + code);
                    if (!this.closed) onFailure(error);
                    else reject(new Error('ParallelSearcher is closed'));
                });
            }));
            this.workers.push(worker);
        }
        this.ready = Promise.all(ready);
        // A constructor failure may arrive before the caller starts its first search.
        this.ready.catch(() => {});
    }

    _rpc(worker, task) {
        return new Promise((resolve, reject) => {
            if (this.closed || this.failure) { reject(this.failure || new Error('ParallelSearcher is closed')); return; }
            const id = ++this.sequence;
            this.pending.set(id, { worker, resolve, reject });
            try { worker.postMessage({ ...task, id }); }
            catch (error) { this.pending.delete(id); reject(error); this._fail(error); }
        });
    }

    requestStop() {
        if (this.job) Atomics.store(this.job.control, 0, 1);
        this.mainSearcher.requestStop();
    }

    _fail(error) {
        this.failure ||= error;
        this.requestStop();
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
    }

    search(position, options = {}) { return this._search(position, options, false); }
    searchLazy(position, options = {}) { return this._search(position, options, true); }

    async clear() {
        if (this.closed || this.failure) throw this.failure || new Error('ParallelSearcher is closed');
        if (this.job) throw new Error('Cannot clear a busy parallel pool');
        const job = this.job = { control: new Int32Array(new SharedArrayBuffer(4)) };
        try {
            await this.ready;
            // Workers are idle. Clear the shared table exactly once, then reset
            // each worker's private histories without racing shared TT.clear().
            this.mainSearcher.clear();
            await Promise.all(this.workers.map(worker => this._rpc(worker, { mode: 'clear' })));
        } catch (error) { this._fail(error); await this.close(); throw error; }
        finally { if (this.job === job) this.job = null; }
    }

    async _search(position, options, lazy) {
        if (options.lazySharedGeneration !== undefined && typeof options.lazySharedGeneration !== 'boolean')
            throw new TypeError('lazySharedGeneration must be boolean');
        if (options.lazySharedGeneration && (!lazy || !this.shared))
            throw new Error('lazySharedGeneration requires Lazy SMP with shared TT');
        if (this.closed || this.failure) throw this.failure || new Error('ParallelSearcher is closed');
        if (this.job) throw new Error('ParallelSearcher is already searching');
        const depth = integer(options.depth, 64, 1, MAX_PLY - 2, 'depth');
        const batchSize = integer(options.batchSize, 1, 1, 256, 'batchSize');
        const budget = options.timeMs ?? Infinity;
        if (!(budget > 0)) throw new RangeError('timeMs must be positive');
        const started = now(), control = new Int32Array(new SharedArrayBuffer(12));
        const job = this.job = { control, started, deadline: started + budget, mainThreadMs: 0,
            nodes: 0, qnodes: 0, tbHits: 0 };
        try {
            const snapshot = snapshotPosition(position);
            const pos = restorePosition(snapshot, this.mainNnue);
            const list = new MoveList(); generateAllMoves(pos, pos.sideToMove, list);
            const moves = Array.from({ length: list.count }, (_, id) => ({ id, lo: list.lo[id], hi: list.hi[id] }));
            let result = { moveLo: list.lo[0] || 0, moveHi: list.hi[0] || 0, score: moves.length
                ? this.mainSearcher.evaluateFn(pos) : -VALUE_MATE, depth: 0,
                pv: moves.length ? [{ lo: list.lo[0], hi: list.hi[0] }] : [], rootResults: [] };
            if (!moves.length) return this._result(result, job, lazy);
            await this.ready;
            await Promise.all(this.workers.map(worker => this._rpc(worker, { mode: 'prepare', position: snapshot })));
            this.mainSearcher.stopSignal = control;
            if (!Atomics.load(control, 0) && now() < job.deadline) {
                result = lazy ? await this._lazy(pos, depth, result, options, job)
                    : await this._root(pos, depth, batchSize, moves, result, options, job);
            }
            return this._result(result, job, lazy);
        } catch (error) {
            this._fail(error);
            // A failed pool is poisoned: never accept late results as a new job.
            await this.close();
            throw error;
        } finally {
            this.mainSearcher.stopSignal = null;
            if (this.job === job) this.job = null;
        }
    }

    _add(job, result) {
        for (const field of ['nodes', 'qnodes', 'tbHits']) job[field] += result[field] || 0;
    }

    async _root(position, maxDepth, batchSize, moves, result, options, job) {
        for (let depth = 1; depth <= maxDepth; depth++) {
            if (Atomics.load(job.control, 0) || now() >= job.deadline) break;
            const firstMove = moves[0], started = now();
            const first = { ...firstMove, ...this.mainSearcher.searchRootMove(position,
                firstMove.lo, firstMove.hi, depth, job.deadline - now()), mainThread: true };
            job.mainThreadMs += now() - started;
            this._add(job, first);
            if (!first.completed) break;
            Atomics.store(job.control, 1, 1);
            Atomics.store(job.control, 2, first.score);
            const task = { mode: 'root', depth, batchSize, moves,
                deadline: job.deadline, control: job.control.buffer };
            // Shallow iterations are cheaper locally than waking workers.
            const promises = depth >= 4 && moves.length > 1
                ? this.workers.map(worker => this._rpc(worker, task)) : [];
            const joined = Promise.all(promises);
            let local;
            const localStarted = now();
            try { local = runRootQueue(this.mainSearcher, position, task, true); }
            catch (error) { Atomics.store(job.control, 0, 1); await joined.catch(() => {}); throw error; }
            job.mainThreadMs += now() - localStarted;
            const remote = await joined;
            const siblings = [...local, ...remote.flat()];
            for (const item of siblings) this._add(job, item);
            if (siblings.length + 1 !== moves.length || siblings.some(item => !item.completed)) break;
            // Stable original-id tie break; an upper bound is never a best candidate.
            const results = [first, ...siblings].sort((a, b) => a.id - b.id);
            let best = first;
            for (const item of results) if (item.exact && (item.score > best.score
                || item.score === best.score && item.id < best.id)) best = item;
            result = { moveLo: best.lo, moveHi: best.hi, score: best.score, depth,
                pv: best.pv, rootResults: results };
            options.onInfo?.(this._result(result, job, false));
            // Use the completed PV move first in the next iteration.
            const bestIndex = moves.findIndex(move => move.id === best.id);
            if (bestIndex > 0) moves.unshift(...moves.splice(bestIndex, 1));
            if (Math.abs(best.score) >= VALUE_MATE - MAX_PLY
                || depth === 1 && results.every(item => item.nodes > 0 && item.tbHits === item.nodes)) break;
            // Allow close/requestStop from the owning event loop between iterations.
            await new Promise(resolve => setImmediate(resolve));
        }
        return result;
    }

    async _lazy(position, depth, fallback, options, job) {
        // One logical search must have one age across all participating writers.
        // Keep the legacy policy selectable until fixed-time strength testing.
        let ttGeneration;
        if (options.lazySharedGeneration) {
            this.mainSearcher.tt.newSearch();
            ttGeneration = this.mainSearcher.tt.generation;
        }
        const joined = Promise.all(this.workers.map((worker, index) => this._rpc(worker,
            { mode: 'lazy', depth, deadline: job.deadline, control: job.control.buffer, offset: index + 1, ttGeneration })));
        let primary;
        const started = now();
        try {
            primary = this.mainSearcher.search(position, { depth, timeMs: job.deadline - now(),
                rootOffset: 0, onInfo: options.onInfo, ttGeneration });
        } catch (error) {
            Atomics.store(job.control, 0, 1);
            await joined.catch(() => {});
            throw error;
        } finally { Atomics.store(job.control, 0, 1); }
        job.mainThreadMs += now() - started;
        this._add(job, this.mainSearcher);
        const helpers = await joined;
        for (const helper of helpers) this._add(job, helper);
        // Helpers diversify the shared TT, but the primary owns the completed PV.
        return { ...(primary.depth ? primary : fallback), lazySharedGeneration: Boolean(options.lazySharedGeneration), rootResults: [
            { ...primary, ttGeneration: this.mainSearcher.tt.generation, mainThread: true },
            ...helpers.map(item => ({ ...item, mainThread: false }))] };
    }

    _result(result, job, lazy) {
        const timeMs = now() - job.started;
        return { ...result, nodes: job.nodes, qnodes: job.qnodes, tbHits: job.tbHits,
            timeMs, nps: timeMs ? Math.round(job.nodes * 1000 / timeMs) : 0,
            hashfull: this.mainSearcher.tt.hashfull(), threads: this.threads, workers: this.threads - 1,
            sharedTT: this.shared, mode: lazy ? 'lazy-smp' : 'root-work-stealing',
            mainThreadMs: job.mainThreadMs };
    }

    async close() {
        if (this.closing) return this.closing;
        this.closed = true;
        this._fail(new Error('ParallelSearcher is closed'));
        const workers = this.workers.splice(0);
        this.closing = Promise.all(workers.map(worker => worker.terminate())).then(() => {
            this.mainTablebase?.close();
            this.mainTablebase = null;
        });
        return this.closing;
    }
}

async function parallelSearch(position, options = {}) {
    const pool = new ParallelSearcher(options);
    try { return await pool.search(position, options); }
    finally { await pool.close(); }
}

module.exports = { ParallelSearcher, parallelSearch };
