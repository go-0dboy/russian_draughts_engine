'use strict';

const { VALUE_MATE, VALUE_INFINITE } = require('./types.js');
const { popcount } = require('./bitboard.js');
const { MoveList, generateAllMoves, hasCapture } = require('./movegen.js');
const { evaluate } = require('./evaluate.js');
const { SearchPosition, TablebaseSearchPosition } = require('./position.js');
const { REVERSIBLE_PLY_LIMIT, VALUE_TABLEBASE } = require('./tablebase.js');
const { TranspositionTable, TT_EXACT, TT_LOWER, TT_UPPER } = require('./tt.js');
const { resolveSearchParameters } = require('./search-params.js');
const SEARCH_CONFIG = Object.freeze(require('./config/search-config.json'));

const MAX_PLY = 128;
const CAPTURE_FLAG = 1 << 10;
const PROMO_FLAG = 1 << 11;
const MATE_BOUND = VALUE_MATE - MAX_PLY;
const DISTANCE_SCORE_BOUND = VALUE_TABLEBASE - MAX_PLY - REVERSIBLE_PLY_LIMIT;
const TABLEBASE_CLOCK_MASK = 15;
const LONG_DIAGONAL = 0x11224488, LONG_CORNERS = 0x10000008;

// Board keys intentionally ignore the draw clock for repetition detection.
// Search bounds, however, depend on the number of reversible plies left.
function ttHigh(position, salt) {
    let high = position.keyHi ^ salt ^ Math.imul(position.reversiblePly, 0x9e3779b1);
    // Bounds can depend on which boards have already occurred, even at
    // identical draw clocks. Include only known history since the last reset.
    if (position.reversiblePly) {
        const n = position._historyPly;
        for (let i = Math.max(0, n - position.reversiblePly); i < n; i++) {
            high = Math.imul(high ^ position._histKey[i], 0x85ebca6b);
            high = Math.imul(high ^ position._histKeyHi[i], 0xc2b2ae35);
        }
    }
    return high >>> 0;
}

class Searcher {
    constructor(ttMb = 32, evaluator = evaluate, options = {}) {
        this.profile = options.profile === undefined ? 'auto' : options.profile;
        if (!['auto', 'fixed', 'timed'].includes(this.profile))
            throw new RangeError('Search profile must be auto, fixed or timed');
        this.evaluateFn = evaluator;
        this.tablebase = options.tablebase || null;
        this.tablebaseMaxPieces = this.tablebase ? this.tablebase.maxPieces : 0;
        this.policy = options.policy || null;
        // The built-in evaluator can use the lighter board-snapshot position.
        // Custom evaluators (notably NNUE) keep their own position subclass.
        this.incrementalPieceSquare = evaluator.incrementalPieceSquare || null;
        this.useSearchPosition = (evaluator === evaluate || this.incrementalPieceSquare)
            && options.useSearchPosition !== false;
        this.cacheMoveScores = options.cacheMoveScores !== false;
        this.rootTtMove = options.rootTtMove === true;
        this.rootPvFirst = options.rootPvFirst !== false && !this.tablebase;
        this.searchParameters = resolveSearchParameters({ ...SEARCH_CONFIG, ...options });
        Object.assign(this, this.searchParameters);
        this.quietOffer = options.quietOffer === true;
        this.selective = options.selectiveV1 === true;
        this.verifySwing = this.selective || options.verifySwing === true;
        this.protectPromotion = this.selective || options.protectPromotion === true;
        this.protectOffer = this.selective || options.protectOffer === true;
        this.extendCapture = this.selective || options.extendCapture === true;
        this.extendPromotion = this.selective || options.extendPromotion === true;
        this.activeMaxExtensions = this.maxExtensions;
        this.activeLmrMinDepth = this.lmrMinDepth;
        this.activeLmrMoveIndex = this.lmrMoveIndex;
        this.tt = new TranspositionTable(ttMb);
        this.freshBounds = options.freshBounds === true;
        if (this.freshBounds && this.tt.shared) throw Error('freshBounds requires a private TT');
        // Diagnostic ablation only; not a tunable playing-strength parameter.
        if (options.useTT === false) {
            this.tt.probe = () => -1;
            this.tt.probeEntry = () => null;
            this.tt.store = () => {};
        }
        this.lists = Array.from({ length: MAX_PLY }, () => new MoveList());
        this.moveScores = Array.from({ length: MAX_PLY }, () => new Int32Array(256));
        this.history = new Int32Array(1024);
        this.counterLo = new Int32Array(1024);
        this.counterHi = new Int32Array(1024);
        this.correction = new Int16Array(this.correctionHistorySize);
        this.killerLo = new Int32Array(MAX_PLY * 2);
        this.killerHi = new Int32Array(MAX_PLY * 2);
        this.pvLo = new Int32Array(MAX_PLY * MAX_PLY);
        this.pvHi = new Int32Array(MAX_PLY * MAX_PLY);
        this.pvLength = new Uint8Array(MAX_PLY);
        this.offersSearched = 0;
        this.lmrReductions = this.lmrResearches = 0;
        this.nodes = this.qnodes = this.ttHits = this.tbHits = this.cutoffs = 0;
        this.tbProbes = 0;
        this.stop = false;
        this.rootOffset = options.rootOffset | 0;
        this.ttSalt = 0;
        this.deadline = Infinity;
        this.stopSignal = null;
    }

    _newTTSearch(generation) {
        // A byte generation wraps. Retain occupied slots as old move hints.
        if (this.freshBounds && this.tt.generation === 254) {
            const age = this.tt.age;
            for (let i = 0; i < age.length; i++) if (age[i]) age[i] = 255;
            this.tt.generation = 255; // reserve age 255 for stale entries
        }
        this.tt.newSearch(generation);
    }

    clear(clearTable = true) {
        if (clearTable) this.tt.clear();
        this.history.fill(0); this.killerLo.fill(0); this.killerHi.fill(0);
        this.counterLo.fill(0); this.counterHi.fill(0); this.correction.fill(0);
    }
    requestStop() { this.stop = true; }
    _preparePosition(position) {
        if (!this.useSearchPosition) return position;
        const pieceSquare = this.incrementalPieceSquare || undefined;
        return this.tablebase ? TablebaseSearchPosition.from(position, pieceSquare) : SearchPosition.from(position, pieceSquare);
    }
    _configureForTime(timeMs) {
        const timed = this.profile === 'timed' || (this.profile === 'auto'
            && Number.isFinite(timeMs) && this.adaptiveTimeManagement);
        this.activeProfile = timed ? 'timed' : 'fixed';
        this.selectiveExtensions = this.extendCapture || this.extendPromotion;
        this.activeMaxExtensions = timed && !this.selectiveExtensions ? 0 : this.maxExtensions;
        this.activeLmrMinDepth = timed ? this.timedLmrMinDepth : this.lmrMinDepth;
        this.activeLmrMoveIndex = timed ? this.timedLmrMoveIndex : this.lmrMoveIndex;
    }

    // Exact full-window score for one root move. Used by root-split workers;
    // keeping the regular recursive search here prevents the worker path from
    // silently acquiring different pruning semantics.
    searchRootMove(position, lo, hi, depth, timeMs = Infinity, ttSalt = 0) {
        return this.searchRootMoveWindow(position, lo, hi, depth, undefined, timeMs, ttSalt);
    }

    // PVS probe for a root sibling after the first move established alpha.
    // A fail-low score is only a bound and cannot become the best move; a
    // fail-high is re-searched with a full window to obtain an exact score.
    searchRootMoveWindow(position, lo, hi, depth, alpha, timeMs = Infinity, ttSalt = 0) {
        const start = performance.now();
        position = this._preparePosition(position);
        this._configureForTime(timeMs);
        this.deadline = Number.isFinite(timeMs) ? start + Math.max(1, timeMs) : Infinity;
        this.offersSearched = 0;
        this.lmrReductions = this.lmrResearches = 0;
        this.nodes = this.qnodes = this.ttHits = this.tbHits = this.cutoffs = 0;
        this.tbProbes = 0;
        this.stop = Boolean(this.stopSignal && Atomics.load(this.stopSignal, 0));
        this.ttSalt = ttSalt | 0; this._newTTSearch();
        position.doMove64(lo, hi);
        let score, exact = !Number.isFinite(alpha);
        try {
            // Use the same PVS node types and selective settings as ordinary root search.
            score = exact
                ? -this._negamax(position, depth - 1, -VALUE_INFINITE, VALUE_INFINITE, 1, true, 0)
                : -this._negamax(position, depth - 1, -alpha - 1, -alpha, 1, false, 0);
            if (!this.stop && !exact && score > alpha) {
                if (this.deadline !== Infinity && performance.now() >= this.deadline) this.stop = true;
                else {
                    score = -this._negamax(position, depth - 1, -VALUE_INFINITE, VALUE_INFINITE, 1, true, 0);
                    exact = true;
                }
            }
        } finally { position.undoMove(); }
        const elapsed = performance.now() - start;
        return { score: score === 0 ? 0 : score, exact: exact && !this.stop, completed: !this.stop,
            depth: this.stop ? 0 : depth, pv: this.stop ? [] : [{ lo, hi }, ...this._getPv(1)],
            nodes: this.nodes, qnodes: this.qnodes, tbHits: this.tbHits, timeMs: elapsed,
            nps: elapsed ? Math.round(this.nodes * 1000 / elapsed) : 0 };
    }

    search(position, options, legacyTimeMs = Infinity) {
        if (typeof options === 'number') options = { depth: options, timeMs: legacyTimeMs };
        options ||= {};
        const start = performance.now();
        position = this._preparePosition(position);
        // Persistent workers reuse the same Searcher. Reset the per-search
        // diversification so a previous Lazy-SMP task cannot leak into the
        // next request.
        this.rootOffset = options.rootOffset | 0;
        this.ttSalt = 0;
        const maxDepth = Math.min(MAX_PLY - 2, Math.max(1, options.depth || 64));
        const timeMs = options.timeMs ?? Infinity;
        this._configureForTime(timeMs);
        const rootPvFirst = this.rootPvFirst && this.activeProfile === 'timed';
        this.deadline = Number.isFinite(timeMs) ? start + Math.max(1, timeMs) : Infinity;
        const unstableTimeMs = Number.isFinite(timeMs) && Number.isFinite(options.unstableTimeMs)
            && options.unstableTimeMs > Math.max(1, timeMs) ? options.unstableTimeMs : 0;
        let timeExtended = false;
        this.offersSearched = 0;
        this.lmrReductions = this.lmrResearches = 0;
        this.nodes = this.qnodes = this.ttHits = this.tbHits = this.cutoffs = 0;
        this.tbProbes = 0;
        this.stop = Boolean(this.stopSignal && Atomics.load(this.stopSignal, 0));
        this._newTTSearch(options.ttGeneration);
        let result = { moveLo: 0, moveHi: 0, score: 0, depth: 0, nodes: 0, pv: [] };
        let previousScore = 0, verified = false;
        for (let depth = 1; depth <= maxDepth; depth++) {
            const previousLo = rootPvFirst ? result.moveLo : 0;
            const previousHi = rootPvFirst ? result.moveHi : 0;
            const useAspiration = this.aspirationEnabled && depth >= this.aspirationMinDepth;
            let delta = useAspiration ? this.aspirationInitialWindow : VALUE_INFINITE;
            let alpha = Math.max(-VALUE_INFINITE, previousScore - delta);
            let beta = Math.min(VALUE_INFINITE, previousScore + delta);
            let iteration, retries = 0;
            while (true) {
                iteration = this._root(position, depth, alpha, beta, previousLo, previousHi);
                if (this.stop) break;
                if (iteration.score <= alpha || iteration.score >= beta) {
                    if (this.deadline !== Infinity && performance.now() >= this.deadline) {
                        this.stop = true;
                        break;
                    }
                    // A newly found forced outcome lies far outside a heuristic window.
                    const forcedOutcome = iteration.score >= DISTANCE_SCORE_BOUND && beta < DISTANCE_SCORE_BOUND
                        || iteration.score <= -DISTANCE_SCORE_BOUND && alpha > -DISTANCE_SCORE_BOUND;
                    if (++retries > this.aspirationMaxRetries || forcedOutcome) {
                        alpha = -VALUE_INFINITE; beta = VALUE_INFINITE;
                    } else {
                        if (iteration.score <= alpha) alpha = Math.max(-VALUE_INFINITE, alpha - delta);
                        else beta = Math.min(VALUE_INFINITE, beta + delta);
                        delta = Math.max(delta + 1, Math.ceil(delta * this.aspirationGrowth));
                    }
                    continue;
                }
                break;
            }
            if (this.stop) break;
            let completedPv;
            // Verify a large swing once per search, within the original clock.
            // A separate TT namespace keeps reduced bounds out of the verification.
            if (this.verifySwing && !verified && depth >= 6 && Math.abs(iteration.score - previousScore) >= 100
                && Math.abs(iteration.score) < MATE_BOUND && this.lmr) {
                completedPv = this._getPv(0);
                verified = true;
                const salt = this.ttSalt;
                this.ttSalt ^= 0x51ec71;
                this.lmr = false;
                try {
                    const check = this._root(position, depth, -VALUE_INFINITE, VALUE_INFINITE, previousLo, previousHi);
                    if (!this.stop) iteration = check;
                } finally {
                    this.lmr = true;
                    this.ttSalt = salt;
                }
            }
            previousScore = iteration.score;
            const elapsed = performance.now() - start;
            if (unstableTimeMs && !timeExtended && !this.stop && depth >= 5 && depth < maxDepth
                && elapsed >= timeMs * 0.5 && elapsed < timeMs && Math.abs(iteration.score) < MATE_BOUND
                && (iteration.moveLo !== result.moveLo || iteration.moveHi !== result.moveHi)) {
                this.deadline = start + unstableTimeMs;
                timeExtended = true;
            }
            result = { ...iteration, depth, nodes: this.nodes, qnodes: this.qnodes,
                ttHits: this.ttHits, tbHits: this.tbHits, cutoffs: this.cutoffs, timeMs: elapsed,
                nps: elapsed > 0 ? Math.round(this.nodes * 1000 / elapsed) : 0,
                hashfull: this.tt.hashfull(), pv: this.stop && completedPv ? completedPv : this._getPv(0),
                ...(timeExtended ? { timeExtended: true } : {}) };
            if (options.onInfo) options.onInfo(result);
            // If every depth-1 child was resolved by the tablebase, the root
            // result is already exact and deeper iterative searches are redundant.
            if (depth === 1 && this.nodes > 0 && this.tbHits === this.nodes) break;
            if (this.stop || Math.abs(result.score) >= MATE_BOUND || performance.now() >= this.deadline) break;
        }
        if (result.depth) {
            const elapsed = performance.now() - start;
            return { ...result, nodes: this.nodes, qnodes: this.qnodes, ttHits: this.ttHits,
                tbHits: this.tbHits, cutoffs: this.cutoffs, timeMs: elapsed,
                nps: elapsed > 0 ? Math.round(this.nodes * 1000 / elapsed) : 0 };
        }
        const list = this.lists[0];
        generateAllMoves(position, position.sideToMove, list);
        const lo = list.count ? list.lo[0] : 0, hi = list.count ? list.hi[0] : 0;
        const elapsed = performance.now() - start;
        return { moveLo: lo, moveHi: hi, score: list.count ? 0 : -VALUE_MATE,
            depth: 0, pv: list.count ? [{ lo, hi }] : [], timeMs: elapsed,
            nodes: this.nodes, qnodes: this.qnodes, ttHits: this.ttHits, tbHits: this.tbHits,
            cutoffs: this.cutoffs, nps: elapsed > 0 ? Math.round(this.nodes * 1000 / elapsed) : 0,
            hashfull: this.tt.hashfull() };
    }

    _root(position, depth, alpha, beta, previousLo, previousHi) {
        const alphaOrig = alpha;
        const list = this.lists[0];
        generateAllMoves(position, position.sideToMove, list);
        this.pvLength[0] = 0;
        if (list.count === 0) return { moveLo: 0, moveHi: 0, score: -VALUE_MATE };
        const ttKeyHi = ttHigh(position, this.ttSalt);
        const rootEntry = this.tt.shared ? this.tt.probeEntry(position.key, ttKeyHi) : null;
        const hit = this.tt.shared ? (rootEntry ? 0 : -1) : this.tt.probe(position.key, ttKeyHi);
        const ttLo = hit >= 0 ? (rootEntry ? rootEntry.moveLo : this.tt.shared ? 0 : this.tt.moveLo[hit]) : 0;
        const ttHi = hit >= 0 ? (rootEntry ? rootEntry.moveHi : this.tt.shared ? 0 : this.tt.moveHi[hit]) : 0;
        const policy = this.policy?.probe(position) || null;
        this._order(list, previousLo || ttLo, previousLo ? previousHi : ttHi, 0, policy?.lo || 0, policy?.hi || 0, -1);
        if (this.rootOffset && list.count > 1) {
            const selected = (this.rootOffset * 3 + depth) % list.count;
            let value = list.lo[0]; list.lo[0] = list.lo[selected]; list.lo[selected] = value;
            value = list.hi[0]; list.hi[0] = list.hi[selected]; list.hi[selected] = value;
        }
        let best = -VALUE_INFINITE, bestLo = list.lo[0], bestHi = list.hi[0];
        for (let i = 0; i < list.count; i++) {
            const lo = list.lo[i], hi = list.hi[i];
            position.doMove64(lo, hi);
            let score = i === 0
                ? -this._negamax(position, depth - 1, -beta, -alpha, 1, true, 0)
                : -this._negamax(position, depth - 1, -alpha - 1, -alpha, 1, false, 0);
            if (!this.stop && i !== 0 && score > alpha && score < beta) {
                if (this.deadline !== Infinity && performance.now() >= this.deadline) this.stop = true;
                else score = -this._negamax(position, depth - 1, -beta, -alpha, 1, true, 0);
            }
            position.undoMove();
            if (this.stop) break;
            if (score > best) { best = score; bestLo = lo; bestHi = hi; }
            if (score > alpha) { alpha = score; this._updatePv(0, lo, hi); }
            if (alpha >= beta) break;
        }
        if (!this.stop && this.rootTtMove) {
            const flag = best <= alphaOrig ? TT_UPPER : best >= beta ? TT_LOWER : TT_EXACT;
            this.tt.store(position.key, ttKeyHi, depth, toTT(best, 0), flag, bestLo, bestHi);
        }
        return { moveLo: bestLo, moveHi: bestHi, score: best === 0 ? 0 : best };
    }

    _negamax(position, depth, alpha, beta, ply, pvNode, extensions, previousMoveIndex = -1) {
        this.nodes++;
        this.pvLength[ply] = 0;
        if ((this.nodes & 1023) === 0 && (performance.now() >= this.deadline
            || this.stopSignal && Atomics.load(this.stopSignal, 0))) this.stop = true;
        if (this.stop) return 0;
        if (position.reversiblePly >= 8 && position.isRepetition(3)) return 0;
        if (position.reversiblePly >= REVERSIBLE_PLY_LIMIT) {
            const list = this.lists[ply];
            generateAllMoves(position, position.sideToMove, list);
            return list.count === 0 ? -VALUE_MATE + ply : 0;
        }
        if (this.tablebase) {
            const pieceTotal = position.pieceTotal !== undefined ? position.pieceTotal
                : position.pieceCount ? position.pieceCount[0] + position.pieceCount[1]
                : popcount(position.allPieces());
            if (pieceTotal <= this.tablebaseMaxPieces) {
                // A compressed probe can cost much more than a normal node.
                if (this.deadline !== Infinity && (++this.tbProbes & TABLEBASE_CLOCK_MASK) === 0
                    && performance.now() >= this.deadline) {
                    this.stop = true;
                    return 0;
                }
                if (this.tablebase.probeScore) {
                    const probe = this.tablebase.probeScore(position, ply);
                    if (probe) { this.tbHits++; return probe.score; }
                } else {
                    const index = this.tablebase.lookup(position);
                    if (index >= 0) {
                        const score = this.tablebase.scoreAt(index, position, ply);
                        if (score !== null) { this.tbHits++; return score; }
                    }
                }
            }
        }
        if (ply >= MAX_PLY - 1) return this._staticEval(position);
        const alphaOrig = alpha;
        // A capture after an offer must not reuse a bound that permits another offer.
        const ttKeyHi = ttHigh(position, this.quietOffer && depth < 0 ? this.ttSalt ^ 0x37e4a521 : this.ttSalt);
        const entry = this.tt.shared ? this.tt.probeEntry(position.key, ttKeyHi) : null;
        const hit = this.tt.shared ? (entry ? 0 : -1) : this.tt.probe(position.key, ttKeyHi);
        let ttLo = 0, ttHi = 0;
        if (hit >= 0) {
            if (!this.tt.shared || entry) {
                this.ttHits++; ttLo = entry ? entry.moveLo : this.tt.moveLo[hit]; ttHi = entry ? entry.moveHi : this.tt.moveHi[hit];
                const ttDepth = entry ? entry.depth : this.tt.depth[hit];
                if (!pvNode && ttDepth >= depth &&
                    (!this.freshBounds || this.tt.age[hit] === this.tt.generation)) {
                    const value = fromTT(entry ? entry.value : this.tt.value[hit], ply), flag = entry ? entry.flag : this.tt.flag[hit];
                    if (flag === TT_EXACT || flag === TT_LOWER && value >= beta || flag === TT_UPPER && value <= alpha) return value;
                }
            }
        }
        const list = this.lists[ply];
        generateAllMoves(position, position.sideToMove, list);
        if (list.count === 0) return -VALUE_MATE + ply;
        const captures = (list.lo[0] & CAPTURE_FLAG) !== 0;
        const threatNode = depth === 0 && !captures && this.threatQuiescence
            && hasCapture(position, position.sideToMove ^ 1);
        if (depth <= 0 && !captures && !threatNode) {
            const stand = this._staticEval(position);
            if (!this.quietOffer || depth < 0 || stand >= beta || ply >= MAX_PLY - 2) return stand;
            return this._quietOffers(position, list, ply, alpha, beta, stand);
        }
        if (depth <= 0) this.qnodes++;
        let staticEval = null;
        if (!captures && depth > 0 && !pvNode && Math.abs(alpha) < MATE_BOUND && Math.abs(beta) < MATE_BOUND) {
            if (this.razoring && depth <= this.razorMaxDepth) {
                staticEval = this._staticEval(position);
                const margin = this.razorMarginBase + this.razorMarginPerDepth * depth;
                if (staticEval + margin <= alpha) {
                    const qscore = this._negamax(position, 0, alpha, beta, ply, false, extensions, previousMoveIndex);
                    if (qscore <= alpha) return qscore;
                }
            }
            if (this.reverseFutilityPruning && depth <= this.reverseFutilityMaxDepth) {
                staticEval ??= this._staticEval(position);
                const margin = this.reverseFutilityMarginBase + this.reverseFutilityMarginPerDepth * depth;
                if (staticEval - margin >= beta) return staticEval;
            }
        }
        this._order(list, ttLo, ttHi, ply, 0, 0, previousMoveIndex);
        let best = -VALUE_INFINITE, bestLo = 0, bestHi = 0;
        const canExtend = depth > 0 && extensions < this.activeMaxExtensions;
        const forcedNode = canExtend && this.forcedExtensions && list.count === 1
            && (!this.selectiveExtensions || this.extendCapture && captures && pvNode);
        const baseNextDepth = depth > 0 ? depth - 1 : threatNode ? -1 : depth;
        for (let i = 0; i < list.count; i++) {
            const lo = list.lo[i], hi = list.hi[i], quiet = (lo & CAPTURE_FLAG) === 0;
            const moveIndex = this._moveIndex(lo);
            if (quiet && i > 0 && depth > 0 && !pvNode && (lo & PROMO_FLAG) === 0) {
                if (this.lateMovePruning && depth <= this.lateMovePruningMaxDepth
                    && i >= this.lateMovePruningBaseMoves + depth * this.lateMovePruningDepthFactor) continue;
                if (this.historyPruning && depth <= this.historyPruningMaxDepth
                    && i >= this.historyPruningMoveIndex && this.history[moveIndex] <= this.historyPruningThreshold) continue;
                if (this.futilityPruning && depth <= this.futilityMaxDepth) {
                    staticEval ??= this._staticEval(position);
                    const margin = this.futilityMarginBase + this.futilityMarginPerDepth * depth;
                    if (staticEval + margin <= alpha) continue;
                }
            }
            const extension = forcedNode || canExtend && this.promotionExtensions && (!this.selectiveExtensions || this.extendPromotion && pvNode) && (lo & PROMO_FLAG) !== 0 ? 1 : 0;
            const nextDepth = baseNextDepth + extension, nextExtensions = extensions + extension;
            position.doMove64(lo, hi);
            let score;
            if (i === 0) score = -this._negamax(position, nextDepth, -beta, -alpha, ply + 1, pvNode, nextExtensions, moveIndex);
            else {
                let reduction = this.lmr && !pvNode && quiet && depth >= this.activeLmrMinDepth && i >= this.activeLmrMoveIndex
                    ? Math.min(this.lmrMaxReduction, depth >= this.lmrDeepDepth && i >= this.lmrDeepMoveIndex
                        ? this.lmrDeepReduction : this.lmrBaseReduction) : 0;
                if (reduction && (this.protectPromotion || this.protectOffer)) {
                    if (this.protectPromotion && (lo & PROMO_FLAG)) reduction = 0;
                    else if (this.protectOffer && depth <= 4 && reduction > 1 && hasCapture(position, position.sideToMove)) reduction = 1;
                }
                if (reduction) this.lmrReductions++;
                score = -this._negamax(position, nextDepth - reduction, -alpha - 1, -alpha, ply + 1, false, nextExtensions, moveIndex);
                if (score > alpha && reduction) {
                    this.lmrResearches++;
                    score = -this._negamax(position, nextDepth, -alpha - 1, -alpha, ply + 1, false, nextExtensions, moveIndex);
                }
                if (score > alpha && score < beta) score = -this._negamax(position, nextDepth, -beta, -alpha, ply + 1, true, nextExtensions, moveIndex);
            }
            position.undoMove();
            if (this.stop) return 0;
            if (score > best) { best = score; bestLo = lo; bestHi = hi; }
            if (score > alpha) { alpha = score; this._updatePv(ply, lo, hi); }
            if (alpha >= beta) {
                this.cutoffs++;
                if (quiet) {
                    this._rewardQuiet(lo, hi, depth, ply, previousMoveIndex);
                    if (this.historyPenaltyBase || this.historyPenaltyDepthFactor)
                        for (let j = 0; j < i; j++) if ((list.lo[j] & CAPTURE_FLAG) === 0)
                            this._penalizeQuiet(list.lo[j], depth);
                }
                break;
            }
        }
        if (this.correctionHistory && !captures && depth > 0 && !this.stop && best > -VALUE_INFINITE) {
            staticEval ??= this._staticEval(position, false);
            this._updateCorrection(position, best - staticEval, depth);
        }
        const flag = best <= alphaOrig ? TT_UPPER : best >= beta ? TT_LOWER : TT_EXACT;
        this.tt.store(position.key, ttKeyHi, depth, toTT(best, ply), flag, bestLo, bestHi);
        return best;
    }

    _quietOffers(position, list, ply, alpha, beta, best) {
        const replies = this.lists[ply + 1];
        alpha = Math.max(alpha, best);
        for (let i = 0; i < list.count; i++) {
            const lo = list.lo[i], hi = list.hi[i];
            position.doMove64(lo, hi);
            let score;
            try {
                if (!hasCapture(position, position.sideToMove)) continue;
                generateAllMoves(position, position.sideToMove, replies);
                const offered = 1 << ((lo >>> 5) & 31);
                if (replies.count !== 1 || !(replies.hi[0] & offered)) continue;
                this.offersSearched++;
                score = -this._negamax(position, -1, -beta, -alpha, ply + 1, true, 0);
            } finally {
                position.undoMove();
            }
            if (this.stop) return 0;
            if (score > best) best = score;
            if (score > alpha) {
                this._updatePv(ply, lo, hi);
                alpha = score;
                if (alpha >= beta) break;
            }
        }
        return best;
    }

    _moveIndex(lo) { return (lo & 31) * 32 + ((lo >>> 5) & 31); }

    _updateHistory(index, bonus) {
        const bounded = Math.max(-this.historyGravity, Math.min(this.historyGravity, bonus));
        this.history[index] += bounded - Math.trunc(this.history[index] * Math.abs(bounded) / this.historyGravity);
    }

    _rewardQuiet(lo, hi, depth, ply, previousMoveIndex) {
        const index = this._moveIndex(lo);
        const bonus = Math.min(this.historyMaxBonus,
            depth * depth * this.historyBonusDepthFactor + this.historyBonusBase);
        this._updateHistory(index, bonus);
        if (previousMoveIndex >= 0) {
            this.counterLo[previousMoveIndex] = lo;
            this.counterHi[previousMoveIndex] = hi;
        }
        const k = ply << 1;
        if (this.killerLo[k] !== lo || this.killerHi[k] !== hi) {
            this.killerLo[k + 1] = this.killerLo[k]; this.killerHi[k + 1] = this.killerHi[k];
            this.killerLo[k] = lo; this.killerHi[k] = hi;
        }
    }

    _penalizeQuiet(lo, depth) {
        const penalty = Math.min(this.historyMaxPenalty,
            depth * depth * this.historyPenaltyDepthFactor + this.historyPenaltyBase);
        if (penalty) this._updateHistory(this._moveIndex(lo), -penalty);
    }

    _correctionIndex(position) { return (position.key >>> 0) % this.correction.length; }

    _staticEval(position, corrected = true) {
        // In a quiet lone-king ending only a corner on the long diagonal
        // can trap a king. Leave these exceptions and captures to search.
        const b = position.b;
        if (!(b[0] | b[2]) && b[1] && b[3] && !(b[1] & (b[1] - 1)) && !(b[3] & (b[3] - 1))
            && (!((b[1] | b[3]) & LONG_CORNERS) || !((b[1] & LONG_DIAGONAL) && (b[3] & LONG_DIAGONAL)))
            && !hasCapture(position, position.sideToMove)) return 0;
        const value = this.evaluateFn(position);
        if (!corrected || !this.correctionHistory) return value;
        return value + Math.trunc(this.correction[this._correctionIndex(position)] / this.correctionHistoryScale);
    }

    _updateCorrection(position, error, depth) {
        const index = this._correctionIndex(position), current = this.correction[index];
        const weight = Math.min(256, Math.max(1, depth * this.correctionHistoryUpdateScale));
        const target = Math.max(-this.correctionHistoryMax, Math.min(this.correctionHistoryMax,
            error * this.correctionHistoryScale));
        this.correction[index] = Math.max(-32768, Math.min(32767,
            current + Math.trunc((target - current) * weight / 256)));
    }

    _order(list, ttLo, ttHi, ply, policyLo = 0, policyHi = 0, previousMoveIndex = -1) {
        if (list.count < 2) return;
        if (!this.cacheMoveScores || list.count < 4)
            return this._orderLegacy(list, ttLo, ttHi, ply, policyLo, policyHi, previousMoveIndex);
        const k = ply << 1;
        const scores = this.moveScores[ply];
        for (let i = 0; i < list.count; i++) {
            const lo = list.lo[i], hi = list.hi[i];
            scores[i] = lo === ttLo && hi === ttHi ? this.ttMoveScore
                : lo === policyLo && hi === policyHi ? this.policyMoveScore
                : lo & CAPTURE_FLAG ? this.captureMoveScore + popcount(hi) * this.capturePieceBonus
                    + ((lo & PROMO_FLAG) ? this.capturePromotionBonus : 0)
                : lo === this.killerLo[k] && hi === this.killerHi[k] ? this.killerMoveScore
                : lo === this.killerLo[k + 1] && hi === this.killerHi[k + 1] ? this.secondKillerMoveScore
                : this.counterMoveScore > 0 && previousMoveIndex >= 0
                    && lo === this.counterLo[previousMoveIndex] && hi === this.counterHi[previousMoveIndex]
                    ? this.counterMoveScore
                    : this.history[this._moveIndex(lo)] + ((lo & PROMO_FLAG) ? this.promotionOrderBonus : 0);
        }
        for (let i = 0; i < list.count - 1; i++) {
            let best = i, bestScore = scores[i];
            for (let j = i + 1; j < list.count; j++) if (scores[j] > bestScore) {
                bestScore = scores[j]; best = j;
            }
            if (best !== i) {
                let x = list.lo[i]; list.lo[i] = list.lo[best]; list.lo[best] = x;
                x = list.hi[i]; list.hi[i] = list.hi[best]; list.hi[best] = x;
                x = scores[i]; scores[i] = scores[best]; scores[best] = x;
            }
        }
    }

    _orderLegacy(list, ttLo, ttHi, ply, policyLo = 0, policyHi = 0, previousMoveIndex = -1) {
        const k = ply << 1;
        for (let i = 0; i < list.count; i++) {
            let best = i, bestScore = -VALUE_INFINITE;
            for (let j = i; j < list.count; j++) {
                const lo = list.lo[j], hi = list.hi[j];
                const score = lo === ttLo && hi === ttHi ? this.ttMoveScore
                    : lo === policyLo && hi === policyHi ? this.policyMoveScore
                    : lo & CAPTURE_FLAG ? this.captureMoveScore + popcount(hi) * this.capturePieceBonus
                        + ((lo & PROMO_FLAG) ? this.capturePromotionBonus : 0)
                    : lo === this.killerLo[k] && hi === this.killerHi[k] ? this.killerMoveScore
                    : lo === this.killerLo[k + 1] && hi === this.killerHi[k + 1] ? this.secondKillerMoveScore
                    : this.counterMoveScore > 0 && previousMoveIndex >= 0
                        && lo === this.counterLo[previousMoveIndex] && hi === this.counterHi[previousMoveIndex]
                        ? this.counterMoveScore
                        : this.history[this._moveIndex(lo)] + ((lo & PROMO_FLAG) ? this.promotionOrderBonus : 0);
                if (score > bestScore) { bestScore = score; best = j; }
            }
            if (best !== i) {
                let x = list.lo[i]; list.lo[i] = list.lo[best]; list.lo[best] = x;
                x = list.hi[i]; list.hi[i] = list.hi[best]; list.hi[best] = x;
            }
        }
    }

    _updatePv(ply, lo, hi) {
        const base = ply * MAX_PLY, child = base + MAX_PLY, length = this.pvLength[ply + 1];
        this.pvLo[base] = lo; this.pvHi[base] = hi;
        for (let i = 0; i < length; i++) { this.pvLo[base + 1 + i] = this.pvLo[child + i]; this.pvHi[base + 1 + i] = this.pvHi[child + i]; }
        this.pvLength[ply] = length + 1;
    }

    _getPv(ply) {
        const result = [], base = ply * MAX_PLY;
        for (let i = 0; i < this.pvLength[ply]; i++) result.push({ lo: this.pvLo[base + i], hi: this.pvHi[base + i] });
        return result;
    }
}

// Convert distances from the root to distances from the stored node.
function toTT(value, ply) {
    return value >= DISTANCE_SCORE_BOUND ? value + ply : value <= -DISTANCE_SCORE_BOUND ? value - ply : value;
}
function fromTT(value, ply) {
    return value >= DISTANCE_SCORE_BOUND ? value - ply : value <= -DISTANCE_SCORE_BOUND ? value + ply : value;
}

module.exports = { Searcher, MAX_PLY, toTT, fromTT, SEARCH_CONFIG };
