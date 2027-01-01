// ============================================================
// bitboard.js — битовые доски на 32-битных числах
// Аналог: bitboard.h / bitboard.cpp в Stockfish.
// Зависимость: только types.js.
// ============================================================
'use strict';

const {
    BOARD_SIZE, WHITE_FORWARD, BLACK_FORWARD,
    NO_PIECE, WHITE_MAN, WHITE_KING, BLACK_MAN, BLACK_KING, WHITE,
    IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING, BB_NB,
    PIECE_TO_BB_INDEX,
    DIR_NB, DIR_DELTA,
    squareRow, squareToCoords, coordsToSquare,
} = require('./types.js');

// ============================================================
// 1. БАЗОВЫЕ БИТОВЫЕ ОПЕРАЦИИ
// ============================================================
// Аналог: constexpr Bitboard square_bb(Square s) { return 1ULL << s; }
// Предвычисленная таблица вместо сдвига — быстрее и гарантирует
// беззнаковость (>>> 0).
const SQUARE_BB = (() => {
    const t = new Uint32Array(BOARD_SIZE);
    for (let s = 0; s < BOARD_SIZE; s++) {
        t[s] = (1 << s) >>> 0;
    }
    return t;
})();

function bit(s) { return SQUARE_BB[s]; }

// Аналог: constexpr bool more_than_one(Bitboard b) { return b & (b - 1); }
function moreThanOne(b) { return (b & (b - 1)) !== 0; }

// Аналог: inline Bitboard least_significant_square_bb(Bitboard b) { return b & -b; }
function leastSignificantSquareBB(b) { return (b & -b) >>> 0; }

// ============================================================
// 2. POPCOUNT — таблица на 256 значений
// ============================================================
// Аналог __builtin_popcount из Stockfish.
const POPCOUNT8 = (() => {
    const t = new Uint8Array(256);
    for (let i = 1; i < 256; i++) {
        t[i] = t[i >> 1] + (i & 1);
    }
    return t;
})();

// Разбиваем 32-битное число на 4 байта.
// ВАЖНО: >>> (беззнаковый сдвиг) для корректной обработки бита 31.
function popcount(b) {
    b |= 0;
    return POPCOUNT8[b & 0xFF]
         + POPCOUNT8[(b >>> 8) & 0xFF]
         + POPCOUNT8[(b >>> 16) & 0xFF]
         + POPCOUNT8[b >>> 24];
}

// ============================================================
// 3. LSB через последовательность Де Брёйна (32 бита)
// ============================================================
// Аналог:
//   constexpr u64 debruijn64 = 0x03F79D71B4CB0A89ULL;
//   return lsb_index64[((bb ^ (bb - 1)) * debruijn64) >> 58];
// Для 32 бит: магическое число 0x077CB531, сдвиг >>> 27.
const DEBRUIJN32 = 0x077CB531;

// Таблица генерируется ОДИН раз тем же выражением, что и в lsb() —
// это гарантирует совпадение таблицы и функции (нет риска опечатки).
const DEBRUIJN_TABLE = (() => {
    const t = new Uint8Array(32);
    for (let pos = 0; pos < 32; pos++) {
        const isolated = (1 << pos) | 0;
        const hash = Math.imul(isolated, DEBRUIJN32) >>> 27;
        t[hash] = pos;
    }
    return t;
})();

function lsb(b) {
    const isolated = (b & -b) | 0;
    const hash = Math.imul(isolated, DEBRUIJN32) >>> 27;
    return DEBRUIJN_TABLE[hash];
}

// Аналог: return Square(63 ^ __builtin_clzll(b));
// В JS есть встроенный Math.clz32 — прямой аналог __builtin_clz.
function msb(b) {
    return 31 - Math.clz32(b);
}

// Аналог: inline Square pop_lsb(Bitboard& b) { ... b &= b - 1; ... }
// В JS числа передаются по значению → возвращаем {square, rest}.
function popLsb(b) {
    const square = lsb(b);
    const rest = (b & (b - 1)) >>> 0;
    return { square, rest };
}

// ============================================================
// 4. ПРЕДВЫЧИСЛЕННЫЕ ТАБЛИЦЫ
// ============================================================
// Аналог подхода из Stockfish: константы строятся через
// immediately-invoked lambda (IIFE в нашем случае).

// ---------- 4.1. Соседи ----------
// Для ходов/взятий простой шашкой. Плоский Int8Array(32*4).
// -1 означает "вне доски". Доступ: NEIGHBORS[s * 4 + dir].
const NEIGHBORS = (() => {
    const t = new Int8Array(BOARD_SIZE * DIR_NB).fill(-1);
    for (let s = 0; s < BOARD_SIZE; s++) {
        const { row, col } = squareToCoords(s);
        for (let d = 0; d < DIR_NB; d++) {
            const nr = row + DIR_DELTA[d][0];
            const nc = col + DIR_DELTA[d][1];
            t[s * DIR_NB + d] = coordsToSquare(nr, nc);
        }
    }
    return t;
})();

function neighbor(s, dir) { return NEIGHBORS[s * DIR_NB + dir]; }

const MAN_STEPS = new Uint32Array(2 * BOARD_SIZE);
for (let square = 0; square < BOARD_SIZE; square++) {
    for (const direction of WHITE_FORWARD) {
        const to = neighbor(square, direction);
        if (to >= 0) MAN_STEPS[square] |= SQUARE_BB[to];
    }
    for (const direction of BLACK_FORWARD) {
        const to = neighbor(square, direction);
        if (to >= 0) MAN_STEPS[BOARD_SIZE + square] |= SQUARE_BB[to];
    }
}

// ---------- 4.2. Лучи дамок ----------
// Для каждой клетки и направления — все клетки до края доски.
// Доступ: KING_RAYS[s][dir] = [клетка1, клетка2, ...]
const KING_RAYS = (() => {
    const t = new Array(BOARD_SIZE);
    for (let s = 0; s < BOARD_SIZE; s++) {
        t[s] = new Array(DIR_NB);
        const { row, col } = squareToCoords(s);
        for (let d = 0; d < DIR_NB; d++) {
            const ray = [];
            let r = row + DIR_DELTA[d][0];
            let c = col + DIR_DELTA[d][1];
            while (true) {
                const sq = coordsToSquare(r, c);
                if (sq === -1) break;
                ray.push(sq);
                r += DIR_DELTA[d][0];
                c += DIR_DELTA[d][1];
            }
            t[s][d] = ray;
        }
    }
    return t;
})();

// ---------- 4.3. Маски рядов ----------
// Аналог:
//   constexpr Bitboard Rank1BB = 0xFF;
//   constexpr Bitboard rank_bb(Rank r) { return Rank1BB << (8 * r); }
// В шашках в ряду 4 клетки, поэтому строим через таблицу.
// ВАЖНО: объявляем ДО использования в isPromotionSquare.
const RANK_BB = (() => {
    const t = new Uint32Array(8);
    for (let s = 0; s < BOARD_SIZE; s++) {
        t[squareRow(s)] |= SQUARE_BB[s];
    }
    return t;
})();

// Маски дамочных рядов (быстрая проверка превращения битовой операцией)
const WHITE_PROMOTION_BB = RANK_BB[0];   // b8 d8 f8 h8
const BLACK_PROMOTION_BB = RANK_BB[7];   // a1 c1 e1 g1

// ============================================================
// 5. КЛАСС БИТОВОЙ ДОСКИ
// ============================================================
// Позиция в Uint32Array(4): по одной маске на тип шашек.
// Преимущества: компактно (16 байт), копирование одной операцией,
// автоматическое 32-битное усечение при записи.
class BitBoard {
    constructor() {
        this.b = new Uint32Array(BB_NB);
    }

    // Начальная позиция: чёрные вверху (0..11), белые внизу (20..31)
    initializePosition() {
        this.b.fill(0);
        for (let s = 0; s < 12; s++) {
            this.b[IDX_BLACK_MAN] |= SQUARE_BB[s];
        }
        for (let s = 20; s < 32; s++) {
            this.b[IDX_WHITE_MAN] |= SQUARE_BB[s];
        }
        this.b[IDX_BLACK_MAN] >>>= 0;
        this.b[IDX_WHITE_MAN] >>>= 0;
    }

    clear() { this.b.fill(0); }

    // Тип шашки на клетке
    getPiece(s) {
        const m = SQUARE_BB[s];
        if (this.b[IDX_WHITE_MAN]  & m) return WHITE_MAN;
        if (this.b[IDX_WHITE_KING] & m) return WHITE_KING;
        if (this.b[IDX_BLACK_MAN]  & m) return BLACK_MAN;
        if (this.b[IDX_BLACK_KING] & m) return BLACK_KING;
        return NO_PIECE;
    }

    setPiece(s, piece) {
        this.clearSquare(s);
        if (piece !== NO_PIECE) {
            this.b[PIECE_TO_BB_INDEX[piece]] |= SQUARE_BB[s];
        }
    }

    clearSquare(s) {
        const m = ~SQUARE_BB[s];
        this.b[IDX_WHITE_MAN]  &= m;
        this.b[IDX_WHITE_KING] &= m;
        this.b[IDX_BLACK_MAN]  &= m;
        this.b[IDX_BLACK_KING] &= m;
    }

    isEmpty(s) { return this.getPiece(s) === NO_PIECE; }

    // Все шашки стороны (простые + дамки)
    pieces(color) {
        return color === WHITE
            ? (this.b[IDX_WHITE_MAN] | this.b[IDX_WHITE_KING]) >>> 0
            : (this.b[IDX_BLACK_MAN] | this.b[IDX_BLACK_KING]) >>> 0;
    }

    men(color) {
        return (color === WHITE ? this.b[IDX_WHITE_MAN] : this.b[IDX_BLACK_MAN]) >>> 0;
    }

    kings(color) {
        return (color === WHITE ? this.b[IDX_WHITE_KING] : this.b[IDX_BLACK_KING]) >>> 0;
    }

    allPieces() {
        return (this.b[IDX_WHITE_MAN] | this.b[IDX_WHITE_KING]
              | this.b[IDX_BLACK_MAN] | this.b[IDX_BLACK_KING]) >>> 0;
    }

    emptySquares() { return (~this.allPieces()) >>> 0; }

    countPieces(color) { return popcount(this.pieces(color)); }
    countMen(color)    { return popcount(this.men(color)); }
    countKings(color)  { return popcount(this.kings(color)); }

    // Копирование — одна быстрая операция
    copy() {
        const nb = new BitBoard();
        nb.b.set(this.b);
        return nb;
    }

    // Аналог: std::string Bitboards::pretty(Bitboard b)
    pretty() {
        const SYMBOLS = [' ', '○', '●', '◍', '◐'];
        let out = '\n  +---+---+---+---+---+---+---+---+\n';
        for (let row = 0; row < 8; row++) {
            let line = (8 - row) + ' |';
            for (let col = 0; col < 8; col++) {
                if (((row + col) & 1) === 1) {
                    const s = coordsToSquare(row, col);
                    line += ' ' + SYMBOLS[this.getPiece(s)] + ' |';
                } else {
                    line += '   |';
                }
            }
            out += line + '\n  +---+---+---+---+---+---+---+---+\n';
        }
        out += '    a   b   c   d   e   f   g   h\n';
        return out;
    }
}

// ============================================================
// ЭКСПОРТ
// ============================================================
module.exports = {
    // Таблицы-константы
    SQUARE_BB,
    POPCOUNT8, DEBRUIJN32, DEBRUIJN_TABLE,
    NEIGHBORS, MAN_STEPS, KING_RAYS,
    RANK_BB, WHITE_PROMOTION_BB, BLACK_PROMOTION_BB,
    // Функции
    bit, moreThanOne, leastSignificantSquareBB,
    popcount, lsb, msb, popLsb,
    neighbor,
    // Класс
    BitBoard,
};
