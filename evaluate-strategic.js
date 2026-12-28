'use strict';

const { WHITE, BLACK, IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING,
    NORTH_WEST, NORTH_EAST, SOUTH_WEST, SOUTH_EAST, squareRow, squareCol } = require('./types.js');
const { SQUARE_BB, NEIGHBORS, KING_RAYS, popcount, lsb } = require('./bitboard.js');
const { createPsqtEvaluator, validateParams: validatePsqt } = require('./evaluate-psqt.js');

const FORMAT = 'js-russian-draughts-strategic-v1';
const PHASE_FORMAT = 'js-russian-draughts-strategic-phase-v1';
const PHASES = ['ending', 'middle', 'opening'];
function phaseMix(count) {
    const t = Math.max(0, Math.min(2, (count - 6) / 8));
    return [Math.max(0, 1 - t), 1 - Math.abs(t - 1), Math.max(0, t - 1)];
}

const FEATURE_NAMES = Object.freeze(['manMobility', 'kingMobility', 'connected', 'isolated',
    'centerMen', 'centerControl', 'passedProgress', 'promotionThreat', 'blocked',
    'blockade', 'flankBalance', 'largestGroup', 'backRank']);
const CENTER = new Uint8Array(32);
// Geometry is invariant: do not rebuild the same four neighbours per piece
// at every evaluated leaf. These masks leave feature values/order unchanged.
const ADJACENT = new Uint32Array(32);
let CENTER_MASK = 0;
const MAN_STEPS = new Uint32Array(64), FORWARD_CONE = new Uint32Array(64);

for (let square = 0; square < 32; square++) {
    const row = squareRow(square), col = squareCol(square);
    CENTER[square] = row >= 2 && row <= 5 && col >= 2 && col <= 5 ? 1 : 0;
    if (CENTER[square]) CENTER_MASK |= SQUARE_BB[square];
    for (let direction = 0; direction < 4; direction++) {
        const to = NEIGHBORS[square * 4 + direction];
        if (to >= 0) ADJACENT[square] |= SQUARE_BB[to];
    }
}
for (let color = 0; color < 2; color++) for (let square = 0; square < 32; square++) {
    const directions = color === WHITE ? [NORTH_WEST, NORTH_EAST] : [SOUTH_WEST, SOUTH_EAST];
    let steps = 0, cone = 0, frontier = SQUARE_BB[square];
    for (const direction of directions) {
        const to = NEIGHBORS[square * 4 + direction]; if (to >= 0) steps |= SQUARE_BB[to];
    }
    for (let distance = 0; distance < 7; distance++) {
        let next = 0, bb = frontier;
        while (bb) {
            const from = lsb(bb); bb &= bb - 1;
            for (const direction of directions) {
                const to = NEIGHBORS[from * 4 + direction]; if (to >= 0) next |= SQUARE_BB[to];
            }
        }
        cone |= next; frontier = next;
    }
    MAN_STEPS[color * 32 + square] = steps >>> 0;
    FORWARD_CONE[color * 32 + square] = cone >>> 0;
}

function largestGroup(pieces) {
    let remaining = pieces >>> 0, largest = 0;
    while (remaining) {
        let frontier = SQUARE_BB[lsb(remaining)], size = 0;
        remaining &= ~frontier;
        while (frontier) {
            const square = lsb(frontier); frontier &= frontier - 1; size++;
            const adjacent = ADJACENT[square] & remaining;
            remaining &= ~adjacent; frontier |= adjacent;
        }
        if (size > largest) largest = size;
    }
    return largest;
}

function sideFeatures(position, color, out) {
    const b = position.b, men = b[color === WHITE ? IDX_WHITE_MAN : IDX_BLACK_MAN] >>> 0;
    const kings = b[color === WHITE ? IDX_WHITE_KING : IDX_BLACK_KING] >>> 0;
    const own = (men | kings) >>> 0;
    const enemy = (b[color === WHITE ? IDX_BLACK_MAN : IDX_WHITE_MAN]
        | b[color === WHITE ? IDX_BLACK_KING : IDX_WHITE_KING]) >>> 0;
    const occupied = (own | enemy) >>> 0, empty = ~occupied >>> 0;
    let bb = men, left = 0, right = 0;
    while (bb) {
        const square = lsb(bb); bb &= bb - 1;
        const steps = MAN_STEPS[color * 32 + square], free = steps & empty;
        const row = squareRow(square), col = squareCol(square);
        out[0] += popcount(free); out[4] += CENTER[square];
        out[5] += popcount(free & CENTER_MASK);
        if (!free) {
            out[8]++;
            if ((steps & enemy) !== 0) out[9]++;
        }
        const neighbors = popcount(ADJACENT[square] & own);
        if (neighbors) out[2] += neighbors * 0.5; else out[3]++;
        const progress = color === WHITE ? 7 - row : row;
        if ((FORWARD_CONE[color * 32 + square] & enemy) === 0) out[6] += 1 + progress * progress / 7;
        const distance = 7 - progress;
        if (distance <= 2 && free) out[7] += 3 - distance;
        if (col < 4) left++; else right++;
        if ((color === WHITE ? row === 7 : row === 0)) out[12]++;
    }
    bb = kings;
    while (bb) {
        const square = lsb(bb); bb &= bb - 1;
        for (let direction = 0; direction < 4; direction++) for (const to of KING_RAYS[square][direction]) {
            if (occupied & SQUARE_BB[to]) break;
            out[1]++; if (CENTER[to]) out[5] += 0.25;
        }
    }
    out[10] = Math.abs(left - right);
    out[11] = largestGroup(own);
    return out;
}

function extractStrategicFeatures(position, out = new Float64Array(FEATURE_NAMES.length),
    white = new Float64Array(FEATURE_NAMES.length), black = new Float64Array(FEATURE_NAMES.length)) {
    white.fill(0); black.fill(0);
    sideFeatures(position, WHITE, white); sideFeatures(position, BLACK, black);
    for (let index = 0; index < out.length; index++) out[index] = white[index] - black[index];
    return out;
}

function validateParams(params) {
    if (!params || params.format !== FORMAT) throw new Error(`Expected ${FORMAT}`);
    validatePsqt(params.psqt);
    for (const name of FEATURE_NAMES) if (!Number.isFinite(params.weights?.[name]))
        throw new Error(`Missing strategic weight: ${name}`);
    return params;
}

function createStrategicEvaluator(params) {
    if (params?.format === PHASE_FORMAT) {
        validatePsqt(params.psqt);
        for (const phase of PHASES) for (const name of FEATURE_NAMES)
            if (!Number.isFinite(params.phases?.[phase]?.[name]))
                throw Error('Missing strategic weight: ' + phase + '.' + name);
    } else validateParams(params);
    const base = createPsqtEvaluator(params.psqt);
    const phased = params.format === PHASE_FORMAT;
    const fixed = phased ? null : Float64Array.from(FEATURE_NAMES, name => params.weights[name]);
    const table = phased && Array.from({ length: 33 }, (_, count) => {
        const mix = phaseMix(count);
        return Float64Array.from(FEATURE_NAMES, name =>
            PHASES.reduce((sum, phase, i) => sum + mix[i] * params.phases[phase][name], 0));
    });
    const features = new Float64Array(FEATURE_NAMES.length), white = new Float64Array(FEATURE_NAMES.length);
    const black = new Float64Array(FEATURE_NAMES.length);
    const evaluator = position => {
        const baseStm = base(position), sign = position.sideToMove === WHITE ? 1 : -1;
        extractStrategicFeatures(position, features, white, black);
        const weights = fixed || table[popcount(position.b[0] | position.b[1] | position.b[2] | position.b[3])];
        let whiteExtra = 0;
        for (let index = 0; index < weights.length; index++) whiteExtra += features[index] * weights[index];
        const whiteKings = popcount(position.b[IDX_WHITE_KING]);
        const blackKings = popcount(position.b[IDX_BLACK_KING]);
        if ((position.b[IDX_WHITE_MAN] | position.b[IDX_BLACK_MAN]) === 0
            && whiteKings === blackKings && whiteKings + blackKings <= 4)
            whiteExtra *= params.psqt.equalKingsScale ?? 1;
        return Math.round(baseStm + sign * whiteExtra);
    };
    evaluator.incrementalPieceSquare = base.incrementalPieceSquare;
    return evaluator;
}

module.exports = { FORMAT, PHASE_FORMAT, PHASES, phaseMix, FEATURE_NAMES, CENTER, MAN_STEPS, FORWARD_CONE,
    largestGroup, extractStrategicFeatures, validateParams, createStrategicEvaluator };
