'use strict';

const { MoveList, generateAllMoves, decodeMove64 } = require('./movegen.js');
const { parsePosition } = require('./notation.js');

function parseHubArgs(text) {
    const result = {};
    for (const match of String(text).matchAll(/([A-Za-z][\w-]*)=(?:"([^"]*)"|(\S+))/g))
        result[match[1].toLowerCase()] = match[2] === undefined ? match[3] : match[2];
    return result;
}

function parseHubFen(fen) {
    const value = String(fen || '');
    if (!/^[WB][ewbWB]{32}$/.test(value))
        throw new SyntaxError('Hub Russian position must contain side plus 32 e/w/W/b/B squares');
    const white = [], black = [];
    for (let index = 0; index < 32; index++) {
        const piece = value[index + 1], square = String(index + 1);
        if (piece === 'w') white.push(square);
        else if (piece === 'W') white.push('K' + square);
        else if (piece === 'b') black.push(square);
        else if (piece === 'B') black.push('K' + square);
    }
    return parsePosition(`${value[0]}:W${white.join(',')}:B${black.join(',')}`);
}

function twoDigits(square) { return String(square + 1).padStart(2, '0'); }

// Hub represents a complete capture as from + final landing + captured
// squares sorted numerically. It deliberately does not encode landing order.
function formatHubMove(lo, hi) {
    const move = decodeMove64(lo, hi);
    let result = twoDigits(move.from) + twoDigits(move.to);
    for (let square = 0, mask = hi >>> 0; square < 32; square++)
        if (mask & (2 ** square)) result += twoDigits(square);
    return result;
}

function findHubMove(position, text, list = new MoveList()) {
    const value = String(text || '');
    if (!/^\d{4}(?:\d{2})*$/.test(value)) return null;
    const from = Number(value.slice(0, 2)) - 1, to = Number(value.slice(2, 4)) - 1;
    if (from < 0 || from >= 32 || to < 0 || to >= 32) return null;
    let captured = 0;
    for (let offset = 4; offset < value.length; offset += 2) {
        const square = Number(value.slice(offset, offset + 2)) - 1;
        if (square < 0 || square >= 32) return null;
        captured = (captured | (2 ** square)) >>> 0;
    }
    generateAllMoves(position, position.sideToMove, list);
    let found = -1;
    for (let index = 0; index < list.count; index++) {
        const move = decodeMove64(list.lo[index], list.hi[index]);
        if (move.from !== from || move.to !== to || (list.hi[index] >>> 0) !== captured) continue;
        if (found >= 0) return null;
        found = index;
    }
    return found < 0 ? null : { lo: list.lo[found], hi: list.hi[found] };
}

function setHubPosition(engine, fen, moves = '') {
    let position = parseHubFen(fen);
    if (engine.nnue) position = require('./nnue.js').NnuePosition.from(position, engine.nnue);
    const list = new MoveList();
    for (const text of String(moves).trim().split(/\s+/).filter(Boolean)) {
        const move = findHubMove(position, text, list);
        if (!move) throw new Error(`Illegal or ambiguous Hub move: ${text}`);
        position.doMove64(move.lo, move.hi);
    }
    engine.position = position;
    return position;
}

module.exports = { parseHubArgs, parseHubFen, formatHubMove, findHubMove, setHubPosition };
