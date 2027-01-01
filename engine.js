'use strict';

const path = require('node:path');
const { WHITE } = require('./types.js');
const { Position } = require('./position.js');
const { MoveList, generateAllMoves, move64ToString } = require('./movegen.js');
const { parsePosition, formatPosition, findLegalMove, playMoves } = require('./notation.js');
const { Searcher } = require('./search.js');
const { evaluate } = require('./evaluate.js');
const { createClassicalEvaluator } = require('./evaluator-loader.js');
const { ParallelSearcher } = require('./parallel.js');
const { OpeningBook } = require('./book.js');
const { NnueEvaluator, NnuePosition } = require('./nnue.js');
const { TablebaseSet, isUrl } = require('./tablebase-set.js');
const { loadReleaseGates, loadRuntimeGates } = require('./release-gates.js');

const TABLEBASE_CACHE = new Map();
const BOOK_CACHE = new Map();
function loadCachedBook(filename) {
    let book = BOOK_CACHE.get(filename);
    if (!book) { book = OpeningBook.load(filename); BOOK_CACHE.set(filename, book); }
    return book;
}

function configuredBook(options) {
    if (options.book === false) return { book: null, file: null };
    if (options.book && typeof options.book.probe === 'function')
        return { book: options.book, file: null };
    let filename = options.bookFile || null;
    if (!filename) {
        const gate = loadReleaseGates().book;
        if (gate?.enabled && gate.file) filename = gate.file;
    }
    if (!filename) return { book: null, file: null };
    const resolved = path.isAbsolute(filename) ? filename : path.join(__dirname, filename);
    return { book: loadCachedBook(resolved), file: resolved };
}

function loadCachedTablebase(filename, options = {}) {
    const cacheKey = `${filename}|${options.mode || 'auto'}|${options.memoryMb ?? 64}|${options.cacheMb ?? 64}`;
    let tablebase = TABLEBASE_CACHE.get(cacheKey);
    if (!tablebase) {
        tablebase = TablebaseSet.load(filename, options);
        TABLEBASE_CACHE.set(cacheKey, tablebase);
    }
    return tablebase;
}

function configuredTablebase(options) {
    if (options.tablebase === false) return { tablebase: null, file: null };
    if (options.tablebase && typeof options.tablebase.lookup === 'function')
        return { tablebase: options.tablebase, file: options.tablebase.source || null };
    let filename = options.tablebaseFile || null;
    if (!filename) {
        const gate = loadRuntimeGates().tablebase;
        if (gate?.enabled && gate.file) filename = gate.file;
    }
    if (!filename) return { tablebase: null, file: null };
    if (isUrl(filename)) throw new Error('Remote tablebase requires await engine.loadTablebaseAsync(url)');
    const resolved = path.isAbsolute(filename) ? filename : path.join(__dirname, filename);
    return { tablebase: loadCachedTablebase(resolved, options.tablebaseOptions), file: resolved };
}

// Local adjudication only. Recover clocks from the game stack without
// adding state to the search hot path or changing archived match rules.
function localDraw(position) {
    const [wm, wk, bm, bk] = position.b;
    if (!wk || !bk) return null;
    const [white, black] = position.pieceCount;
    const total = white + black;
    if (total > 7) return null;
    const diagonal = 0x11224488;
    const lone = white === 1 ? wk : black === 1 ? bk : 0;
    const other = white === 1 ? bm | bk : wm | wk;
    const diagonalEnding = total === 4 && (lone & diagonal) && !(other & diagonal);
    let shortEnding = lone && (total <= 3 || diagonalEnding);
    const limit = total <= 5 ? 60 : 120;
    let unchanged = 0;
    for (let i = position.historyPly() - 1; i >= 0; i--) {
        if (position._histCapturedCount[i] || position._histPromo[i]) break;
        unchanged++;
        if (shortEnding && diagonalEnding) {
            // Reconstruct the condition before this move. The lone king
            // must stay on the diagonal and all opponents must stay off it.
            const mover = position.sideToMove ^ (unchanged & 1);
            const isLone = (mover === WHITE ? white : black) === 1;
            const fromDiagonal = Boolean((1 << position._histFrom[i]) & diagonal);
            if (isLone !== fromDiagonal) shortEnding = false;
        }
        if (shortEnding && unchanged === 10) return '5 moves in a reduced king ending';
        if (total >= 4 && unchanged === limit) return limit === 60
            ? '30 moves without capture or promotion' : '60 moves without capture or promotion';
    }
    return null;
}

class Engine {
    constructor(options = {}) {
        this.hashMb = options.hashMb || 32;
        this.searchOptions = options.searchOptions || {};
        this.position = new Position();
        this.position.initializePosition();
        this.moveList = new MoveList();
        const configuredOpeningBook = configuredBook(options);
        this.book = configuredOpeningBook.book;
        this.bookFile = configuredOpeningBook.file;
        this.nnue = null;
        this.nnueFile = null;
        this.classicalEvaluator = null;
        this.evalFile = null;
        this.parallelSearcher = null;
        this.threads = 1;
        this.tablebaseOptions = options.tablebaseOptions || {};
        const configured = configuredTablebase(options);
        this.tablebase = configured.tablebase;
        this.tablebaseFile = configured.file;
        this.tablebaseOwned = false;
        this.searcher = this._createSearcher();
        if (options.evalFile !== false) {
            let evalFile = typeof options.evalFile === 'string' ? options.evalFile : null;
            if (!evalFile) { const gate = loadReleaseGates().eval; if (gate?.enabled) evalFile = gate.file; }
            if (evalFile) this.loadEval(path.isAbsolute(evalFile) ? evalFile : path.join(__dirname, evalFile));
        }
    }

    _createSearcher() {
        const evaluator = this.nnue ? position => this.nnue.evaluate(position) : this.classicalEvaluator || evaluate;
        return new Searcher(this.hashMb, evaluator, { ...this.searchOptions, tablebase: this.tablebase });
    }

    _replaceSearcher() {
        if (this.parallelSearcher) { void this.parallelSearcher.close(); this.parallelSearcher = null; }
        this.searcher = this._createSearcher();
    }

    newGame() {
        if (this.parallelSearcher) { void this.parallelSearcher.close(); this.parallelSearcher = null; }
        this.position = this.nnue ? new NnuePosition(this.nnue) : new Position();
        this.position.initializePosition();
        this.searcher.clear();
    }

    setHashSize(sizeMb) {
        this.hashMb = Math.max(1, Math.min(1024, sizeMb | 0));
        this._replaceSearcher();
    }

    loadBook(filename) {
        const resolved = path.isAbsolute(filename) ? filename : path.resolve(filename);
        this.book = loadCachedBook(resolved);
        this.bookFile = resolved;
    }
    clearBook() { this.book = null; this.bookFile = null; }
    loadNnue(filename) {
        this.nnue = NnueEvaluator.load(filename);
        this.nnueFile = filename;
        this.classicalEvaluator = null;
        this.evalFile = filename;
        this.position = NnuePosition.from(this.position, this.nnue);
        this._replaceSearcher();
    }
    clearNnue() {
        this.position = this.position.copy();
        this.nnue = null;
        this.nnueFile = null;
        this.evalFile = null;
        this._replaceSearcher();
    }
    loadEval(filename) {
        const resolved = path.isAbsolute(filename) ? filename : path.resolve(filename);
        const params = require('node:fs').readFileSync(resolved, 'utf8');
        const data = JSON.parse(params);
        if (String(data.format).startsWith('js-russian-draughts-nnue-')) return this.loadNnue(resolved);
        this.position = this.position.copy();
        this.nnue = null; this.nnueFile = null;
        this.classicalEvaluator = createClassicalEvaluator(data);
        this.evalFile = resolved;
        this._replaceSearcher();
    }
    clearEval() {
        if (this.nnue) return this.clearNnue();
        this.classicalEvaluator = null; this.evalFile = null; this._replaceSearcher();
    }

    loadTablebase(filename, options = {}) {
        if (isUrl(filename)) throw new Error('Use await loadTablebaseAsync() for a remote catalog');
        const resolved = path.isAbsolute(filename) ? filename : path.resolve(filename);
        if (this.tablebaseOwned) this.tablebase.close?.();
        this.tablebaseOptions = options;
        this.tablebase = loadCachedTablebase(resolved, this.tablebaseOptions);
        this.tablebaseFile = resolved;
        this.tablebaseOwned = false;
        this._replaceSearcher();
    }
    async loadTablebaseAsync(source, options = {}) {
        const loaded = await TablebaseSet.open(source, options);
        if (this.tablebaseOwned) this.tablebase.close?.();
        this.tablebaseOptions = options;
        this.tablebase = loaded;
        this.tablebaseFile = this.tablebase.source;
        this.tablebaseOwned = true;
        this._replaceSearcher();
    }
    clearTablebase() {
        if (this.tablebaseOwned) this.tablebase.close?.();
        this.tablebase = null;
        this.tablebaseFile = null;
        this.tablebaseOwned = false;
        this.tablebaseOptions = {};
        this._replaceSearcher();
    }

    setPosition(value, moves = []) {
        if (value === 'startpos') {
            this.position = this.nnue ? new NnuePosition(this.nnue) : new Position();
            this.position.initializePosition();
        } else {
            this.position = parsePosition(value);
            if (this.nnue) this.position = NnuePosition.from(this.position, this.nnue);
        }
        playMoves(this.position, moves);
        return this.position;
    }

    makeMove(text) {
        const move = findLegalMove(this.position, text, this.moveList);
        if (!move) return false;
        this.position.doMove64(move.lo, move.hi);
        return true;
    }

    legalMoves() {
        generateAllMoves(this.position, this.position.sideToMove, this.moveList);
        const moves = new Array(this.moveList.count);
        for (let i = 0; i < this.moveList.count; i++)
            moves[i] = move64ToString(this.moveList.lo[i], this.moveList.hi[i]);
        return moves;
    }

    status(profile = 'classic') {
        if (profile !== 'classic' && profile !== 'local') throw new RangeError('Unknown draw profile');
        generateAllMoves(this.position, this.position.sideToMove, this.moveList);
        if (this.moveList.count === 0) {
            return { over: true, result: this.position.sideToMove === WHITE ? '0-1' : '1-0', reason: 'no legal moves' };
        }
        if (this.position.repetitionCount() >= 3) return { over: true, result: '1/2-1/2', reason: 'threefold repetition' };
        if (this.position.reversiblePly >= 30)
            return { over: true, result: '1/2-1/2', reason: '15 moves by kings without capture or man move' };
        if (profile === 'local') {
            const reason = localDraw(this.position);
            if (reason) return { over: true, result: '1/2-1/2', reason };
        }
        return { over: false, result: '*', reason: '' };
    }

    evaluate() { return this.nnue ? this.nnue.evaluate(this.position)
        : (this.classicalEvaluator || evaluate)(this.position); }
    fen() { return formatPosition(this.position); }

    _forcedMove(options = {}) {
        if (options.searchForced === true) return null;
        generateAllMoves(this.position, this.position.sideToMove, this.moveList);
        if (this.moveList.count !== 1) return null;
        const moveLo = this.moveList.lo[0], moveHi = this.moveList.hi[0];
        const tablebase = this.tablebase?.probeScore?.(this.position, 0) || null;
        const text = move64ToString(moveLo, moveHi);
        return { moveLo, moveHi, score: tablebase?.score ?? this.evaluate(), depth: 0,
            nodes: 0, qnodes: 0, ttHits: 0, tbHits: tablebase ? 1 : 0, cutoffs: 0,
            timeMs: 0, nps: 0, hashfull: 0, pv: [{ lo: moveLo, hi: moveHi }],
            bestMove: text, pvText: [text], forced: true };
    }

    search(options = {}) {
        const forced = this._forcedMove(options);
        if (forced) { options.onInfo?.(forced); return forced; }
        const book = this._bookMove(options);
        if (book) return book;
        const result = this.searcher.search(this.position, options);
        return {
            ...result,
            bestMove: result.moveLo || result.moveHi ? move64ToString(result.moveLo, result.moveHi) : '(none)',
            pvText: result.pv.map(move => move64ToString(move.lo, move.hi)),
        };
    }

    _bookMove(options) {
        if (this.book && options.useBook !== false) {
            const move = this.book.probe(this.position, options.bookRandomness || 0);
            if (move) return { moveLo: move.lo, moveHi: move.hi, score: 0, depth: 0,
                nodes: 0, qnodes: 0, ttHits: 0, cutoffs: 0, timeMs: 0, nps: 0,
                hashfull: 0, pv: [{ lo: move.lo, hi: move.hi }], bestMove: move64ToString(move.lo, move.hi),
                pvText: [move64ToString(move.lo, move.hi)], book: true, bookGames: move.games };
        }
        return null;
    }

    async searchParallel(options = {}) {
        if (options.threads === 1) return this.search(options);
        const forced = this._forcedMove(options);
        if (forced) { options.onInfo?.(forced); return forced; }
        const book = this._bookMove(options);
        if (book) return book;
        const pool = await this._getParallelPool(options);
        const result = options.mode === 'lazy'
            ? await pool.searchLazy(this.position, options)
            : await pool.search(this.position, options);
        return { ...result, bestMove: result.moveLo || result.moveHi
            ? move64ToString(result.moveLo, result.moveHi) : '(none)',
        pvText: result.pv.map(move => move64ToString(move.lo, move.hi)) };
    }

    async prepareParallel(options = {}) {
        if (options.threads === 1) return;
        const pool = await this._getParallelPool(options);
        await pool.ready;
    }

    async _getParallelPool(options) {
        if (this.tablebase && !this.tablebaseFile)
            throw new Error('Parallel search requires a tablebaseFile; an in-memory-only tablebase cannot be sent to workers');
        const threads = options.threads ?? (this.threads > 1 ? this.threads : 2);
        if (!Number.isInteger(threads) || threads < 2 || threads > 32)
            throw new RangeError('threads must be an integer in [2, 32]');
        if (options.mode !== undefined && !['root', 'lazy'].includes(options.mode))
            throw new RangeError('mode must be root or lazy');
        if (!this.parallelSearcher || this.parallelSearcher.threads !== threads
            || this.parallelSearcher.shared !== (options.shared !== false)
            || this.parallelSearcher.evalFile !== this.evalFile
            || this.parallelSearcher.tablebaseFile !== this.tablebaseFile) {
            if (this.parallelSearcher) await this.parallelSearcher.close();
            this.parallelSearcher = new ParallelSearcher({ threads, hashMb: this.hashMb,
                shared: options.shared !== false, evalFile: this.evalFile,
                tablebaseFile: this.tablebaseFile,
                tablebaseOptions: this.tablebaseOptions,
                searchOptions: this.searchOptions });
        }
        this.threads = threads;
        return this.parallelSearcher;
    }

    requestStop() {
        this.searcher.requestStop();
        this.parallelSearcher?.requestStop();
    }

    async close() {
        if (this.parallelSearcher) await this.parallelSearcher.close();
        this.parallelSearcher = null;
        if (this.tablebaseOwned) this.tablebase.close?.();
        this.tablebaseOwned = false;
    }

    allocateTime(remainingMs, incrementMs = 0) {
        if (!Number.isFinite(remainingMs)) return Infinity;
        return Math.max(10, Math.min(remainingMs * 0.2, remainingMs / 30 + incrementMs * 0.8));
    }
}

module.exports = { Engine };
