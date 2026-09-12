'use strict';

const { WHITE, IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING, squareCol } = require('./types.js');
const { popcount, lsb } = require('./bitboard.js');
const EVAL_PARAMS = Object.freeze(require('./config/eval-params.json'));

const MAN_VALUE = EVAL_PARAMS.manValue;
const KING_VALUE = EVAL_PARAMS.kingValue;
const MAN_PSQT_WHITE = new Int16Array(32);
const MAN_PSQT_BLACK = new Int16Array(32);
const KING_PSQT = new Int16Array(32);
for (let s = 0; s < 32; s++) {
    const row = s >> 2, col = squareCol(s);
    const center = 7 - Math.abs(3.5 - col) - Math.abs(3.5 - row);
    MAN_PSQT_WHITE[s] = Math.round((7 - row) * EVAL_PARAMS.advancement + center * EVAL_PARAMS.manCenter);
    MAN_PSQT_BLACK[s] = Math.round(row * EVAL_PARAMS.advancement + center * EVAL_PARAMS.manCenter);
    KING_PSQT[s] = Math.round(center * EVAL_PARAMS.kingCenter);
}
const WHITE_HOME = 0xF0000000 >>> 0;
const BLACK_HOME = 0x0000000F;
const PIECE_SQUARE = new Int16Array(5 * 32);
for (let s = 0; s < 32; s++) {
    PIECE_SQUARE[32 + s] = MAN_VALUE + MAN_PSQT_WHITE[s] + ((WHITE_HOME & (1 << s)) ? EVAL_PARAMS.homeGuard : 0);
    PIECE_SQUARE[64 + s] = KING_VALUE + KING_PSQT[s];
    PIECE_SQUARE[96 + s] = -(MAN_VALUE + MAN_PSQT_BLACK[s] + ((BLACK_HOME & (1 << s)) ? EVAL_PARAMS.homeGuard : 0));
    PIECE_SQUARE[128 + s] = -(KING_VALUE + KING_PSQT[s]);
}

function evaluateWhite(position) {
    let score = 0;
    for (let piece = 1; piece <= 4; piece++) {
        let bb = position.b[piece - 1] >>> 0;
        while (bb !== 0) {
            const s = lsb(bb);
            bb &= bb - 1;
            score += PIECE_SQUARE[piece * 32 + s];
        }
    }
    return score;
}

const FEATURE_NAMES = ['manValue', 'kingValue', 'advancement', 'manCenter', 'kingCenter', 'homeGuard', 'tempo'];

function extractEvalFeatures(position, out = new Float64Array(FEATURE_NAMES.length)) {
    out.fill(0);
    const b = position.b;
    out[0] = popcount(b[IDX_WHITE_MAN]) - popcount(b[IDX_BLACK_MAN]);
    out[1] = popcount(b[IDX_WHITE_KING]) - popcount(b[IDX_BLACK_KING]);
    let bb = b[IDX_WHITE_MAN] >>> 0;
    while (bb) {
        const s = lsb(bb); bb &= bb - 1;
        const row = s >> 2, col = squareCol(s);
        out[2] += 7 - row;
        out[3] += 7 - Math.abs(3.5 - col) - Math.abs(3.5 - row);
    }
    bb = b[IDX_BLACK_MAN] >>> 0;
    while (bb) {
        const s = lsb(bb); bb &= bb - 1;
        const row = s >> 2, col = squareCol(s);
        out[2] -= row;
        out[3] -= 7 - Math.abs(3.5 - col) - Math.abs(3.5 - row);
    }
    bb = b[IDX_WHITE_KING] >>> 0;
    while (bb) { const s = lsb(bb); bb &= bb - 1; const row = s >> 2, col = squareCol(s); out[4] += 7 - Math.abs(3.5 - col) - Math.abs(3.5 - row); }
    bb = b[IDX_BLACK_KING] >>> 0;
    while (bb) { const s = lsb(bb); bb &= bb - 1; const row = s >> 2, col = squareCol(s); out[4] -= 7 - Math.abs(3.5 - col) - Math.abs(3.5 - row); }
    out[5] = popcount(b[IDX_WHITE_MAN] & WHITE_HOME) - popcount(b[IDX_BLACK_MAN] & BLACK_HOME);
    out[6] = position.sideToMove === WHITE ? 1 : -1;
    return out;
}

function evaluateWithParams(position, params, features = null) {
    const f = extractEvalFeatures(position, features || undefined);
    let white = 0;
    for (let i = 0; i < FEATURE_NAMES.length; i++) white += f[i] * params[FEATURE_NAMES[i]];
    return position.sideToMove === WHITE ? Math.round(white) : -Math.round(white);
}

function createEvaluator(params) {
    const manWhite = new Int16Array(32), manBlack = new Int16Array(32), king = new Int16Array(32);
    for (let s = 0; s < 32; s++) {
        const row = s >> 2, col = squareCol(s);
        const center = 7 - Math.abs(3.5 - col) - Math.abs(3.5 - row);
        manWhite[s] = Math.round((7 - row) * params.advancement + center * params.manCenter);
        manBlack[s] = Math.round(row * params.advancement + center * params.manCenter);
        king[s] = Math.round(center * params.kingCenter);
    }
    return function configuredEvaluate(position) {
        const b = position.b;
        let score = (popcount(b[IDX_WHITE_MAN]) - popcount(b[IDX_BLACK_MAN])) * params.manValue
            + (popcount(b[IDX_WHITE_KING]) - popcount(b[IDX_BLACK_KING])) * params.kingValue;
        let bb = b[IDX_WHITE_MAN] >>> 0;
        while (bb) { const s = lsb(bb); bb &= bb - 1; score += manWhite[s]; }
        bb = b[IDX_BLACK_MAN] >>> 0;
        while (bb) { const s = lsb(bb); bb &= bb - 1; score -= manBlack[s]; }
        bb = b[IDX_WHITE_KING] >>> 0;
        while (bb) { const s = lsb(bb); bb &= bb - 1; score += king[s]; }
        bb = b[IDX_BLACK_KING] >>> 0;
        while (bb) { const s = lsb(bb); bb &= bb - 1; score -= king[s]; }
        score += (popcount(b[IDX_WHITE_MAN] & WHITE_HOME) - popcount(b[IDX_BLACK_MAN] & BLACK_HOME)) * params.homeGuard;
        score += position.sideToMove === WHITE ? params.tempo : -params.tempo;
        const rounded = Math.round(score);
        return position.sideToMove === WHITE ? rounded : -rounded;
    };
}

// Оценка всегда возвращается с точки зрения стороны, которая ходит.
function evaluate(position) {
    let score;
    if (position.evalScore !== undefined) score = position.evalScore;
    else {
        const b = position.b;
        score = (popcount(b[IDX_WHITE_MAN]) - popcount(b[IDX_BLACK_MAN])) * MAN_VALUE
            + (popcount(b[IDX_WHITE_KING]) - popcount(b[IDX_BLACK_KING])) * KING_VALUE;
        let men = b[IDX_WHITE_MAN] >>> 0;
        while (men !== 0) { const s = lsb(men); men &= men - 1; score += MAN_PSQT_WHITE[s]; }
        men = b[IDX_BLACK_MAN] >>> 0;
        while (men !== 0) { const s = lsb(men); men &= men - 1; score -= MAN_PSQT_BLACK[s]; }
        let kings = b[IDX_WHITE_KING] >>> 0;
        while (kings !== 0) { const s = lsb(kings); kings &= kings - 1; score += KING_PSQT[s]; }
        kings = b[IDX_BLACK_KING] >>> 0;
        while (kings !== 0) { const s = lsb(kings); kings &= kings - 1; score -= KING_PSQT[s]; }
        score += popcount(b[IDX_WHITE_MAN] & WHITE_HOME) * EVAL_PARAMS.homeGuard;
        score -= popcount(b[IDX_BLACK_MAN] & BLACK_HOME) * EVAL_PARAMS.homeGuard;
    }
    score += position.sideToMove === WHITE ? EVAL_PARAMS.tempo : -EVAL_PARAMS.tempo;

    return position.sideToMove === WHITE ? score : -score;
}

module.exports = { evaluate, evaluateWhite, evaluateWithParams, createEvaluator, extractEvalFeatures, FEATURE_NAMES,
    EVAL_PARAMS, PIECE_SQUARE, MAN_VALUE, KING_VALUE, MAN_PSQT_WHITE, MAN_PSQT_BLACK, KING_PSQT };
