'use strict';

const {
    WHITE, BLACK, WHITE_MAN, WHITE_KING, BLACK_MAN, BLACK_KING,
    SQUARE_NAMES, squareToCoords, coordsToSquare, ALL_DIRS,
    oppositeColor, isKingPiece, isPromotionSquare,
} = require('./types.js');
const { SQUARE_BB, KING_RAYS, neighbor } = require('./bitboard.js');
const { Position } = require('./position.js');
const { MoveList, generateAllMoves, decodeMove64, move64ToString } = require('./movegen.js');

const NAME_TO_SQUARE = new Map(SQUARE_NAMES.map((name, square) => [name, square]));

// Portable 32-square format. Both coordinate and PDN numeric squares are
// accepted: W:Wc3,Kd4:Bb6,Ka7 and W:W22,K18:B9,K4.
function parsePosition(text) {
    const match = /^\s*([WB])\s*:\s*W([^:]*)\s*:\s*B([^:]*)\s*$/i.exec(text);
    if (!match) throw new SyntaxError('Position format: W:Wc3,Kd4:Bb6,Ka7');
    const pos = new Position();
    pos.clear();
    addPieces(pos, match[2], WHITE_MAN, WHITE_KING);
    addPieces(pos, match[3], BLACK_MAN, BLACK_KING);
    pos.setSideToMove(match[1].toUpperCase() === 'W' ? WHITE : BLACK);
    return pos;
}

function addPieces(pos, field, man, king) {
    const value = field.trim();
    if (!value) return;
    for (const raw of value.split(',')) {
        const token = raw.trim().toLowerCase();
        const isKing = token.startsWith('k');
        const name = isKing ? token.slice(1) : token;
        const number = /^\d+$/.test(name) ? Number(name) : 0;
        const square = number >= 1 && number <= 32 ? number - 1 : NAME_TO_SQUARE.get(name);
        if (square === undefined) throw new SyntaxError(`Unknown square: ${raw.trim()}`);
        if (pos.getPiece(square) !== 0) throw new SyntaxError(`Duplicate square: ${name}`);
        pos.setPiece(square, isKing ? king : man);
    }
}

function formatPosition(pos) {
    const white = [], black = [];
    for (let s = 0; s < 32; s++) {
        const piece = pos.getPiece(s);
        if (piece === WHITE_MAN) white.push(SQUARE_NAMES[s]);
        else if (piece === WHITE_KING) white.push('K' + SQUARE_NAMES[s]);
        else if (piece === BLACK_MAN) black.push(SQUARE_NAMES[s]);
        else if (piece === BLACK_KING) black.push('K' + SQUARE_NAMES[s]);
    }
    return `${pos.sideToMove === WHITE ? 'W' : 'B'}:W${white.join(',')}:B${black.join(',')}`;
}

function findLegalMove(pos, text, list = new MoveList()) {
    const input = String(text).toLowerCase();
    // Legacy bestMove lists victims in board order, not landing order.
    // Only accept the exact serialization of a legal move.
    if (input.includes('(') || input.includes(')')) {
        const legacy = input.trim();
        generateAllMoves(pos, pos.sideToMove, list);
        for (let i = 0; i < list.count; i++) {
            const lo = list.lo[i], hi = list.hi[i];
            if ((hi & (hi - 1)) && move64ToString(lo, hi).toLowerCase() === legacy)
                return { lo, hi };
        }
        return null;
    }
    const squares = input.match(/[a-h][1-8]/g);
    if (!squares || squares.length < 2) return null;
    const from = NAME_TO_SQUARE.get(squares[0]);
    const to = NAME_TO_SQUARE.get(squares[squares.length - 1]);
    if (from === undefined || to === undefined) return null;
    let routeMask = 0;
    if (squares.length > 2) {
        for (let n = 1; n < squares.length; n++) {
            const a = NAME_TO_SQUARE.get(squares[n - 1]);
            const b = NAME_TO_SQUARE.get(squares[n]);
            const ac = squareToCoords(a), bc = squareToCoords(b);
            const dr = Math.sign(bc.row - ac.row), dc = Math.sign(bc.col - ac.col);
            if (Math.abs(bc.row - ac.row) !== Math.abs(bc.col - ac.col)) return null;
            for (let row = ac.row + dr, col = ac.col + dc;
                row !== bc.row; row += dr, col += dc) {
                const square = coordsToSquare(row, col);
                if (square >= 0 && square !== from && pos.getPiece(square) !== 0) routeMask |= SQUARE_BB[square];
            }
        }
        routeMask |= 0;
    }
    generateAllMoves(pos, pos.sideToMove, list);
    let found = -1;
    for (let i = 0; i < list.count; i++) {
        const move = decodeMove64(list.lo[i], list.hi[i]);
        if (move.from === from && move.to === to) {
            if (squares.length > 2 && list.hi[i] !== routeMask) continue;
            if (found !== -1 && list.hi[found] !== list.hi[i]) return null; // ambiguous route
            found = i;
        }
    }
    return found < 0 ? null : { lo: list.lo[found], hi: list.hi[found] };
}

// Reconstruct one complete landing route for a packed capture. The packed move
// stores the captured mask rather than the route; PDN needs the route whenever
// equal start/end squares would otherwise be ambiguous.
function captureRoute(pos, lo, hi) {
    const move = decodeMove64(lo, hi);
    if (!move.capture) return [move.from, move.to];
    const target = hi >>> 0;
    const enemy = pos.pieces(oppositeColor(pos.sideToMove)) >>> 0;
    const occupied = pos.allPieces() >>> 0;
    const piece = pos.getPiece(move.from);

    function steps(square, king, occ, activeEnemy) {
        const found = [];
        if (!king) {
            for (const direction of ALL_DIRS) {
                const victim = neighbor(square, direction);
                if (victim < 0 || !(activeEnemy & SQUARE_BB[victim])) continue;
                const landing = neighbor(victim, direction);
                if (landing >= 0 && !(occ & SQUARE_BB[landing])) found.push({ victim, landing });
            }
            return found;
        }
        for (const direction of ALL_DIRS) {
            const ray = KING_RAYS[square][direction];
            let blockerAt = -1;
            for (let index = 0; index < ray.length; index++) {
                if (occ & SQUARE_BB[ray[index]]) { blockerAt = index; break; }
            }
            if (blockerAt < 0) continue;
            const victim = ray[blockerAt];
            if (!(activeEnemy & SQUARE_BB[victim])) continue;
            for (let index = blockerAt + 1; index < ray.length; index++) {
                const landing = ray[index];
                if (occ & SQUARE_BB[landing]) break;
                found.push({ victim, landing });
            }
        }
        return found;
    }

    function visit(square, king, occ, activeEnemy, remaining, route) {
        const next = steps(square, king, occ, activeEnemy);
        if (next.length === 0)
            return remaining === 0 && square === move.to ? route : null;
        for (const step of next) {
            const victimBB = SQUARE_BB[step.victim] >>> 0;
            if (!(remaining & victimBB)) continue;
            const nextOcc = ((occ & ~SQUARE_BB[square]) | SQUARE_BB[step.landing]) >>> 0;
            const nextKing = king || isPromotionSquare(step.landing, pos.sideToMove);
            const result = visit(step.landing, nextKing, nextOcc,
                (activeEnemy & ~victimBB) >>> 0, (remaining & ~victimBB) >>> 0,
                route.concat(step.landing));
            if (result) return result;
        }
        return null;
    }

    return visit(move.from, isKingPiece(piece), occupied, enemy, target, [move.from])
        || [move.from, move.to];
}

function formatPdnMove(pos, lo, hi) {
    const move = decodeMove64(lo, hi);
    const route = captureRoute(pos, lo, hi);
    return route.map(square => SQUARE_NAMES[square]).join(move.capture ? ':' : '-');
}

function playMoves(pos, moves) {
    const list = new MoveList();
    for (const text of moves) {
        const move = findLegalMove(pos, text, list);
        if (!move) throw new Error(`Illegal or ambiguous move: ${text}`);
        pos.doMove64(move.lo, move.hi);
    }
    return pos;
}

module.exports = {
    NAME_TO_SQUARE, parsePosition, formatPosition, findLegalMove, captureRoute,
    formatPdnMove, playMoves, move64ToString,
};
