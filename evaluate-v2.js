'use strict';

const { WHITE, IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING,
    NORTH_WEST, NORTH_EAST, SOUTH_WEST, SOUTH_EAST, squareRow, squareCol } = require('./types.js');
const { SQUARE_BB, NEIGHBORS, KING_RAYS, popcount, lsb } = require('./bitboard.js');
const { evaluateWhite } = require('./evaluate.js');
const DEFAULT_PARAMS = Object.freeze(require('./config/eval-v2-params.json'));

const MAN_STEPS = new Uint32Array(64);
const FORWARD_CONE = new Uint32Array(64);
for (let color = 0; color < 2; color++) for (let s = 0; s < 32; s++) {
    const dirs = color === WHITE ? [NORTH_WEST, NORTH_EAST] : [SOUTH_WEST, SOUTH_EAST];
    let steps = 0, cone = 0, frontier = SQUARE_BB[s];
    for (const d of dirs) { const to = NEIGHBORS[s * 4 + d]; if (to >= 0) steps |= SQUARE_BB[to]; }
    for (let distance = 0; distance < 7; distance++) {
        let next = 0, bb = frontier;
        while (bb) {
            const from = lsb(bb); bb &= bb - 1;
            for (const d of dirs) { const to = NEIGHBORS[from * 4 + d]; if (to >= 0) next |= SQUARE_BB[to]; }
        }
        cone |= next; frontier = next;
    }
    MAN_STEPS[color * 32 + s] = steps >>> 0;
    FORWARD_CONE[color * 32 + s] = cone >>> 0;
}

function manTerms(men, enemy, empty, color) {
    let mobility = 0, connected = 0, passed = 0, left = 0, right = 0, bb = men >>> 0;
    while (bb) {
        const s = lsb(bb); bb &= bb - 1;
        mobility += popcount(MAN_STEPS[color * 32 + s] & empty);
        const col = squareCol(s); if (col < 4) left++; else right++;
        for (let d = 0; d < 4; d++) {
            const to = NEIGHBORS[s * 4 + d];
            if (to > s && (men & SQUARE_BB[to])) connected++;
        }
        if ((FORWARD_CONE[color * 32 + s] & enemy) === 0) {
            const progress = color === WHITE ? 7 - squareRow(s) : squareRow(s);
            passed += progress;
        }
    }
    return { mobility, connected, passed, imbalance: Math.abs(left - right) };
}

function kingMobility(kings, occupied) {
    let mobility = 0, trapped = 0, bb = kings >>> 0;
    while (bb) {
        const s = lsb(bb); bb &= bb - 1;
        let moves = 0;
        for (let d = 0; d < 4; d++) for (const to of KING_RAYS[s][d]) {
            if (occupied & SQUARE_BB[to]) break;
            moves++;
        }
        mobility += moves; if (!moves) trapped++;
    }
    return { mobility, trapped };
}

function createEvaluatorV2(params = DEFAULT_PARAMS) {
    return function evaluateV2(position) {
        const b = position.b, occupied = position.allPieces(), empty = ~occupied >>> 0;
        const whitePieces = (b[IDX_WHITE_MAN] | b[IDX_WHITE_KING]) >>> 0;
        const blackPieces = (b[IDX_BLACK_MAN] | b[IDX_BLACK_KING]) >>> 0;
        const wm = manTerms(b[IDX_WHITE_MAN], blackPieces, empty, WHITE);
        const bm = manTerms(b[IDX_BLACK_MAN], whitePieces, empty, WHITE ^ 1);
        const wk = kingMobility(b[IDX_WHITE_KING], occupied), bk = kingMobility(b[IDX_BLACK_KING], occupied);
        const whiteKings = popcount(b[IDX_WHITE_KING]), blackKings = popcount(b[IDX_BLACK_KING]);
        const menTotal = popcount(b[IDX_WHITE_MAN]) + popcount(b[IDX_BLACK_MAN]);
        const openingWeight = Math.min(24, menTotal);
        let score = position.evalScore === undefined ? evaluateWhite(position) : position.evalScore;
        score += (wm.mobility - bm.mobility) * params.manMobility;
        score += (wk.mobility - bk.mobility) * params.kingMobility;
        score += (wm.connected - bm.connected) * params.connectedMen * openingWeight / 24;
        score += (bm.imbalance - wm.imbalance) * params.flankBalance * openingWeight / 24;
        score += (wm.passed - bm.passed) * params.passedMan;
        score += ((whiteKings > 0) - (blackKings > 0)) * params.firstKingBonus;
        score += (bk.trapped - wk.trapped) * params.trappedKing;
        score += position.sideToMove === WHITE ? params.tempo : -params.tempo;
        if (params.drawishScale) {
            const whiteCount = popcount(whitePieces), blackCount = popcount(blackPieces);
            if (score > 0 && blackKings) {
                if (whiteCount <= 3) score *= 0.5;
                else if (whiteKings === blackKings && Math.abs(whiteCount - blackCount) <= 1) score *= 0.75;
            } else if (score < 0 && whiteKings) {
                if (blackCount <= 3) score *= 0.5;
                else if (whiteKings === blackKings && Math.abs(whiteCount - blackCount) <= 1) score *= 0.75;
            }
        }
        const rounded = Math.round(score);
        return position.sideToMove === WHITE ? rounded : -rounded;
    };
}

const evaluateV2 = createEvaluatorV2();
module.exports = { evaluateV2, createEvaluatorV2, DEFAULT_PARAMS, MAN_STEPS, FORWARD_CONE };
