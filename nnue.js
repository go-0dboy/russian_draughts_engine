'use strict';

const fs = require('node:fs');
const { lsb } = require('./bitboard.js');
const { Position, MAX_HISTORY, MAX_CAP_PER_MOVE } = require('./position.js');
const { WHITE_KING, BLACK_KING } = require('./types.js');
const { RULES_REVISION } = require('./tablebase.js');

const FEATURE_ABSOLUTE = 'absolute-v1';
const FEATURE_SIDE_RELATIVE = 'side-relative-factorized-v2';
const INPUTS = 129;
const SIDE_RELATIVE_INPUTS = 132;

function inputsForFeatureSet(featureSet) {
    return featureSet === FEATURE_SIDE_RELATIVE ? SIDE_RELATIVE_INPUTS : INPUTS;
}

function featureSetForModel(model) {
    return model.featureSet || (model.format.endsWith('v2') || model.format.endsWith('q2')
        ? FEATURE_SIDE_RELATIVE : FEATURE_ABSOLUTE);
}

function relativePieceFeatures(piece, square, perspective, out) {
    const color = piece >= 3 ? 1 : 0, king = piece === WHITE_KING || piece === BLACK_KING;
    const role = (color === perspective ? 0 : 2) + (king ? 1 : 0);
    const orientedSquare = perspective === 0 ? square : 31 - square;
    out.push(role * 32 + orientedSquare, 128 + role);
}

function activeFeatures(pos, out = [], featureSet = FEATURE_ABSOLUTE, perspective = pos.sideToMove) {
    out.length = 0;
    for (let piece = 0; piece < 4; piece++) {
        let bb = pos.b[piece] >>> 0;
        while (bb) {
            const square = lsb(bb);
            if (featureSet === FEATURE_SIDE_RELATIVE)
                relativePieceFeatures(piece + 1, square, perspective, out);
            else out.push(piece * 32 + square);
            bb &= bb - 1;
        }
    }
    if (featureSet === FEATURE_ABSOLUTE && pos.sideToMove === 1) out.push(128);
    return out;
}

// Combine the square and role features once, with both perspectives
// contiguous. Two signed 16-bit weights need a wider sum.
function foldedWeights(e) {
    const h = e.hidden, weights = new Int32Array(128 * 2 * h);
    for (let i = 0; i < 128; i++) {
        for (let side = 0; side < 2; side++) {
            const role = (i >>> 5) ^ (side * 2);
            const square = (i & 31) ^ (side * 31);
            const src = (role * 32 + square) * h, bias = (128 + role) * h;
            const dst = (2 * i + side) * h;
            for (let j = 0; j < h; j++)
                weights[dst + j] = e.inputWeights[src + j] + e.inputWeights[bias + j];
        }
    }
    return weights;
}

class NnueEvaluator {
    constructor(model) {
        const formats = ['js-russian-draughts-nnue-v1', 'js-russian-draughts-nnue-q1',
            'js-russian-draughts-nnue-v2', 'js-russian-draughts-nnue-q2'];
        if (!model || !formats.includes(model.format))
            throw new Error('Unsupported NNUE model');
        if (model.rulesRevision !== RULES_REVISION)
            throw new Error(`NNUE rules revision ${model.rulesRevision ?? 'missing'}; expected ${RULES_REVISION}`);
        this.data = model;
        this.featureSet = featureSetForModel(model);
        this.inputs = inputsForFeatureSet(this.featureSet);
        if (model.inputs !== this.inputs) throw new Error(`NNUE inputs mismatch for ${this.featureSet}`);
        this.sideRelative = this.featureSet === FEATURE_SIDE_RELATIVE;
        this.perspectives = this.sideRelative ? 2 : 1;
        this.quantized = model.format === 'js-russian-draughts-nnue-q1' || model.format === 'js-russian-draughts-nnue-q2';
        this.hidden = model.hidden | 0;
        this.inputWeights = this.quantized ? Int16Array.from(model.inputWeights) : Float32Array.from(model.inputWeights);
        this.hiddenBias = this.quantized ? Int32Array.from(model.hiddenBias) : Float32Array.from(model.hiddenBias);
        this.outputWeights = this.quantized ? Int16Array.from(model.outputWeights) : Float32Array.from(model.outputWeights);
        this.outputBias = Number(model.outputBias) || 0;
        this.inputScale = model.inputScale || 1; this.outputScale = model.outputScale || 1;
        this.accumulator = this.quantized ? new Int32Array(this.hidden * this.perspectives)
            : new Float32Array(this.hidden * this.perspectives);
        this.features = [];
        this.folded = this.quantized && this.sideRelative && this.hidden <= 32
            ? foldedWeights(this) : null;
    }
    static load(filename) { return new NnueEvaluator(JSON.parse(fs.readFileSync(filename, 'utf8'))); }
    evaluate(pos) {
        const h = this.hidden;
        let acc = pos.nnueEvaluator === this ? pos.nnueAccumulator : null;
        if (!acc) {
            acc = this.accumulator;
            for (let perspective = 0; perspective < this.perspectives; perspective++) {
                const offset = perspective * h;
                acc.set(this.hiddenBias, offset);
                activeFeatures(pos, this.features, this.featureSet, perspective);
                for (const feature of this.features) {
                    const base = feature * h;
                    for (let j = 0; j < h; j++) acc[offset + j] += this.inputWeights[base + j];
                }
            }
        }
        const offset = this.sideRelative ? pos.sideToMove * h : 0;
        let value = this.outputBias;
        if (this.quantized) {
            for (let j = 0; j < h; j++) value += Math.max(0, Math.min(this.inputScale, acc[offset + j])) * this.outputWeights[j];
            value /= this.inputScale * this.outputScale;
        } else {
            for (let j = 0; j < h; j++) value += Math.max(0, Math.min(1, acc[offset + j])) * this.outputWeights[j];
        }
        const score = Math.round(Math.tanh(value) * 1200);
        return this.sideRelative ? score : pos.sideToMove === 0 ? score : -score;
    }

    predictWhite(pos) {
        const cp = this.evaluate(pos);
        return (pos.sideToMove === 0 ? cp : -cp) / 1200;
    }
}

class NnuePosition extends Position {
    constructor(evaluator) {
        super();
        this.nnueEvaluator = evaluator;
        const Accumulator = evaluator.quantized ? Int32Array : Float32Array;
        this.nnueAccumulator = new Accumulator(evaluator.hidden * evaluator.perspectives);
        if (evaluator.folded) {
            this._frames = new Array(MAX_HISTORY + 1);
            this._frames[0] = this.nnueAccumulator;
        } else {
            this._nnueDeltaFeature = new Uint16Array(MAX_HISTORY * 64);
            this._nnueDeltaPerspective = new Uint8Array(MAX_HISTORY * 64);
            this._nnueDeltaSign = new Int8Array(MAX_HISTORY * 64);
            this._nnueDeltaCount = new Uint8Array(MAX_HISTORY);
        }
        this._nnueFeatures = [];
        this.refreshAccumulator();
    }
    static from(position, evaluator) {
        const result = new NnuePosition(evaluator);
        position._copyInto(result);
        result.refreshAccumulator();
        return result;
    }
    refreshAccumulator() {
        const evaluator = this.nnueEvaluator;
        if (!evaluator || !this.nnueAccumulator) return;
        if (this._frames) {
            // Earlier moves may belong to a different evaluator.
            this._firstFrame = this._historyPly;
            this.nnueAccumulator = this._frames[this._historyPly] ??=
                new Int32Array(evaluator.hidden * 2);
        }
        for (let perspective = 0; perspective < evaluator.perspectives; perspective++) {
            this.nnueAccumulator.set(evaluator.hiddenBias, perspective * evaluator.hidden);
            const features = activeFeatures(this, this._nnueFeatures, evaluator.featureSet, perspective);
            for (const feature of features) this._addFeature(feature, 1, perspective);
        }
    }
    _addFeature(feature, sign, perspective = 0) {
        const e = this.nnueEvaluator, h = e.hidden, base = feature * h;
        const acc = this.nnueAccumulator, weights = e.inputWeights, offset = perspective * h;
        let j = 0;
        if (sign > 0) {
            for (; j + 3 < h; j += 4) {
                acc[offset + j] += weights[base + j]; acc[offset + j + 1] += weights[base + j + 1];
                acc[offset + j + 2] += weights[base + j + 2]; acc[offset + j + 3] += weights[base + j + 3];
            }
            for (; j < h; j++) acc[offset + j] += weights[base + j];
        } else {
            for (; j + 3 < h; j += 4) {
                acc[offset + j] -= weights[base + j]; acc[offset + j + 1] -= weights[base + j + 1];
                acc[offset + j + 2] -= weights[base + j + 2]; acc[offset + j + 3] -= weights[base + j + 3];
            }
            for (; j < h; j++) acc[offset + j] -= weights[base + j];
        }
    }
    _recordFeature(ply, index, feature, sign, perspective = 0) {
        const offset = ply * 64 + index;
        this._nnueDeltaFeature[offset] = feature;
        this._nnueDeltaPerspective[offset] = perspective;
        this._nnueDeltaSign[offset] = sign;
        this._addFeature(feature, sign, perspective);
    }
    _recordPiece(ply, index, piece, square, sign) {
        const e = this.nnueEvaluator;
        if (!e.sideRelative) {
            this._recordFeature(ply, index++, (piece - 1) * 32 + square, sign);
            return index;
        }
        const color = piece >= 3 ? 1 : 0;
        const king = piece === WHITE_KING || piece === BLACK_KING ? 1 : 0;
        for (let perspective = 0; perspective < 2; perspective++) {
            const role = (color === perspective ? 0 : 2) + king;
            const orientedSquare = perspective === 0 ? square : 31 - square;
            this._recordFeature(ply, index++, role * 32 + orientedSquare, sign, perspective);
            this._recordFeature(ply, index++, 128 + role, sign, perspective);
        }
        return index;
    }
    initializePosition() { super.initializePosition(); this.refreshAccumulator(); }
    clear() { super.clear(); this.refreshAccumulator(); }
    setPiece(square, piece) {
        if (this.getPiece(square) === piece) return;
        super.setPiece(square, piece);
        this.refreshAccumulator();
    }
    setSideToMove(color) {
        if (color === this.sideToMove) return;
        super.setSideToMove(color);
        this.refreshAccumulator();
    }
    doMove(from, to, capturedSq, capturedCount, promo) {
        const ply = this._historyPly;
        if (this._frames) {
            super.doMove(from, to, capturedSq, capturedCount, promo);
            const prev = this.nnueAccumulator, n = prev.length;
            const next = this._frames[ply + 1] ??= new Int32Array(n);
            const w = this.nnueEvaluator.folded;
            const src = ((this._histMovingPiece[ply] - 1) * 32 + from) * n;
            const dst = ((this.getPiece(to) - 1) * 32 + to) * n;
            for (let j = 0; j < n; j++) next[j] = prev[j] + w[dst + j] - w[src + j];
            for (let i = 0; i < capturedCount; i++) {
                const k = ply * MAX_CAP_PER_MOVE + i;
                const offset = ((this._histCapturedPiece[k] - 1) * 32 + this._histCapturedSq[k]) * n;
                for (let j = 0; j < n; j++) next[j] -= w[offset + j];
            }
            this.nnueAccumulator = next;
            return;
        }
        let delta = 0;
        const moving = this.getPiece(from);
        delta = this._recordPiece(ply, delta, moving, from, -1);
        for (let i = 0; i < capturedCount; i++) {
            const piece = this.getPiece(capturedSq[i]);
            delta = this._recordPiece(ply, delta, piece, capturedSq[i], -1);
        }
        const finalPiece = promo ? (this.sideToMove === 0 ? WHITE_KING : BLACK_KING) : moving;
        delta = this._recordPiece(ply, delta, finalPiece, to, 1);
        if (!this.nnueEvaluator.sideRelative)
            this._recordFeature(ply, delta++, 128, this.sideToMove === 0 ? 1 : -1);
        this._nnueDeltaCount[ply] = delta;
        super.doMove(from, to, capturedSq, capturedCount, promo);
    }
    undoMove() {
        super.undoMove();
        if (this._frames) {
            if (this._historyPly < this._firstFrame) return this.refreshAccumulator();
            this.nnueAccumulator = this._frames[this._historyPly];
            return;
        }
        const ply = this._historyPly, offset = ply * 64, count = this._nnueDeltaCount[ply];
        // Moves inherited from a different evaluator have no deltas for this network.
        if (!count) return this.refreshAccumulator();
        for (let i = count - 1; i >= 0; i--)
            this._addFeature(this._nnueDeltaFeature[offset + i], -this._nnueDeltaSign[offset + i],
                this._nnueDeltaPerspective[offset + i]);
    }
}

module.exports = { INPUTS, SIDE_RELATIVE_INPUTS, FEATURE_ABSOLUTE, FEATURE_SIDE_RELATIVE,
    inputsForFeatureSet, activeFeatures, NnueEvaluator, NnuePosition };
