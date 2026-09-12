'use strict';

const { WHITE, IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING,
} = require('./types.js');
const { lsb, popcount } = require('./bitboard.js');

const FORMAT = 'js-russian-draughts-psqt-v1';
const BUCKETS = 16;
const SQUARE_BUCKET = new Uint8Array(32);
const canonicalSquares = new Uint8Array(32);

for (let square = 0; square < 32; square++) {
    // Mirror the four playable squares inside every rank. A literal file
    // reflection maps a dark square to a light one on an 8x8 board.
    const reflected = square ^ 3;
    canonicalSquares[square] = Math.min(square, reflected);
}

const UNIQUE_BUCKETS = [...new Set(canonicalSquares)].sort((a, b) => a - b);
if (UNIQUE_BUCKETS.length !== BUCKETS) throw new Error(`Expected ${BUCKETS} PSQT symmetry classes`);
const BUCKET_INDEX = new Int8Array(32).fill(-1);
for (let index = 0; index < UNIQUE_BUCKETS.length; index++) BUCKET_INDEX[UNIQUE_BUCKETS[index]] = index;
for (let square = 0; square < 32; square++) SQUARE_BUCKET[square] = BUCKET_INDEX[canonicalSquares[square]];

function validateParams(params) {
    if (!params || params.format !== FORMAT) throw new Error(`Expected ${FORMAT}`);
    if (!Array.isArray(params.man) || params.man.length !== BUCKETS
        || !Array.isArray(params.king) || params.king.length !== BUCKETS)
        throw new Error(`PSQT must contain ${BUCKETS} man and king values`);
    if (!Number.isFinite(params.tempo)) throw new Error('PSQT tempo must be finite');
    return params;
}

function createPsqtEvaluator(params) {
    validateParams(params);
    const man = Int16Array.from(params.man, Math.round), king = Int16Array.from(params.king, Math.round);
    const pieceSquare = new Int16Array(5 * 32);
    for (let square = 0; square < 32; square++) {
        pieceSquare[32 + square] = man[SQUARE_BUCKET[square]];
        pieceSquare[64 + square] = king[SQUARE_BUCKET[square]];
        pieceSquare[96 + square] = -man[SQUARE_BUCKET[31 - square]];
        pieceSquare[128 + square] = -king[SQUARE_BUCKET[31 - square]];
    }
    const scaleDrawishKings = (position, white) => {
        const whiteKings = popcount(position.b[IDX_WHITE_KING]);
        const blackKings = popcount(position.b[IDX_BLACK_KING]);
        if ((position.b[IDX_WHITE_MAN] | position.b[IDX_BLACK_MAN]) === 0
            && whiteKings === blackKings && whiteKings + blackKings <= 4)
            return Math.round(white * (params.equalKingsScale ?? 1));
        return white;
    };
    const evaluator = function evaluatePsqt(position) {
        if (position.evalScore !== undefined && position.pieceSquare === pieceSquare) {
            const white = scaleDrawishKings(position, position.evalScore
                + (position.sideToMove === WHITE ? Math.round(params.tempo) : -Math.round(params.tempo)));
            return position.sideToMove === WHITE ? white : -white;
        }
        const b = position.b;
        let white = 0, bb = b[IDX_WHITE_MAN] >>> 0;
        while (bb) { const square = lsb(bb); bb &= bb - 1; white += man[SQUARE_BUCKET[square]]; }
        bb = b[IDX_BLACK_MAN] >>> 0;
        while (bb) { const square = lsb(bb); bb &= bb - 1; white -= man[SQUARE_BUCKET[31 - square]]; }
        bb = b[IDX_WHITE_KING] >>> 0;
        while (bb) { const square = lsb(bb); bb &= bb - 1; white += king[SQUARE_BUCKET[square]]; }
        bb = b[IDX_BLACK_KING] >>> 0;
        while (bb) { const square = lsb(bb); bb &= bb - 1; white -= king[SQUARE_BUCKET[31 - square]]; }
        white += position.sideToMove === WHITE ? Math.round(params.tempo) : -Math.round(params.tempo);
        white = scaleDrawishKings(position, white);
        return position.sideToMove === WHITE ? white : -white;
    };
    evaluator.incrementalPieceSquare = pieceSquare;
    return evaluator;
}

function extractPsqtFeatures(position, out = new Float64Array(BUCKETS * 2 + 1)) {
    out.fill(0);
    const b = position.b;
    let bb = b[IDX_WHITE_MAN] >>> 0;
    while (bb) { const square = lsb(bb); bb &= bb - 1; out[SQUARE_BUCKET[square]]++; }
    bb = b[IDX_BLACK_MAN] >>> 0;
    while (bb) { const square = lsb(bb); bb &= bb - 1; out[SQUARE_BUCKET[31 - square]]--; }
    bb = b[IDX_WHITE_KING] >>> 0;
    while (bb) { const square = lsb(bb); bb &= bb - 1; out[BUCKETS + SQUARE_BUCKET[square]]++; }
    bb = b[IDX_BLACK_KING] >>> 0;
    while (bb) { const square = lsb(bb); bb &= bb - 1; out[BUCKETS + SQUARE_BUCKET[31 - square]]--; }
    out[BUCKETS * 2] = position.sideToMove === WHITE ? 1 : -1;
    return out;
}

module.exports = { FORMAT, BUCKETS, SQUARE_BUCKET, UNIQUE_BUCKETS, validateParams,
    createPsqtEvaluator, extractPsqtFeatures };
