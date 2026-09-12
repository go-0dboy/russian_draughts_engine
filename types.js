// ============================================================
// types.js — типы данных и константы (аналог types.h)
// НИКАКИХ зависимостей. Только константы и чистые функции.
// ============================================================
'use strict';

// ---------- Доска ----------
// В русских шашках 8x8 используются только чёрные клетки: 32 штуки.
// Вся битовая доска помещается в одно 32-битное число.
const BOARD_SIZE = 32;
const INITIAL_PIECES = 12;

// ---------- Типы шашек ----------
// Цвет определяется диапазоном: белые 1,2 | чёрные 3,4
const NO_PIECE   = 0;
const WHITE_MAN  = 1;
const WHITE_KING = 2;
const BLACK_MAN  = 3;
const BLACK_KING = 4;
const PIECE_NB   = 5;

// ---------- Стороны ----------
const WHITE = 0;
const BLACK = 1;

// Инверсия цвета: 0^1=1, 1^1=0. Аналог ~color в Stockfish.
function oppositeColor(color) { return color ^ 1; }

// Цвет шашки по её типу.
function pieceColor(piece) { return piece >= BLACK_MAN ? BLACK : WHITE; }

// Является ли шашка дамкой.
function isKingPiece(piece) { return piece === WHITE_KING || piece === BLACK_KING; }

// ---------- Типы ходов ----------
const MOVE_QUIET     = 0;
const MOVE_CAPTURE   = 1;
const MOVE_PROMOTION = 2;

// ---------- Направления ----------
// 4 диагонали. Строка 0 = ряд 8 (верх), строка 7 = ряд 1 (низ).
const NORTH_WEST = 0;
const NORTH_EAST = 1;
const SOUTH_WEST = 2;
const SOUTH_EAST = 3;
const DIR_NB     = 4;

const DIR_DELTA = [
    [-1, -1],   // NORTH_WEST
    [-1,  1],   // NORTH_EAST
    [ 1, -1],   // SOUTH_WEST
    [ 1,  1],   // SOUTH_EAST
];

const WHITE_FORWARD = [NORTH_WEST, NORTH_EAST];
const BLACK_FORWARD = [SOUTH_WEST, SOUTH_EAST];
const ALL_DIRS      = [NORTH_WEST, NORTH_EAST, SOUTH_WEST, SOUTH_EAST];

// ---------- Индексы масок в Uint32Array(4) позиции ----------
const IDX_WHITE_MAN  = 0;
const IDX_WHITE_KING = 1;
const IDX_BLACK_MAN  = 2;
const IDX_BLACK_KING = 3;
const BB_NB          = 4;

const PIECE_TO_BB_INDEX = [-1, IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING];

// ---------- Названия клеток ----------
// Нумерация 0..31, только чёрные клетки, сверху-вниз:
//   ряд 8: b8 d8 f8 h8 (0..3)  — чётный ряд, столбцы b,d,f,h
//   ряд 7: a7 c7 e7 g7 (4..7)  — нечётный ряд, столбцы a,c,e,g
//   ... и так далее до ряда 1.
const SQUARE_NAMES = [
    'b8', 'd8', 'f8', 'h8',
    'a7', 'c7', 'e7', 'g7',
    'b6', 'd6', 'f6', 'h6',
    'a5', 'c5', 'e5', 'g5',
    'b4', 'd4', 'f4', 'h4',
    'a3', 'c3', 'e3', 'g3',
    'b2', 'd2', 'f2', 'h2',
    'a1', 'c1', 'e1', 'g1',
];

// ---------- Координаты ----------
// Строка клетки 0..7 (0 = ряд 8, 7 = ряд 1).
function squareRow(s) { return s >> 2; }

// Столбец клетки 0..7 (0 = a, 7 = h).
// Чётные строки: столбцы 1,3,5,7 (b,d,f,h)
// Нечётные строки: столбцы 0,2,4,6 (a,c,e,g)
function squareCol(s) {
    const row = s >> 2;
    const colInRow = s & 3;
    return (row & 1) === 0 ? (colInRow << 1) | 1 : (colInRow << 1);
}

function squareToCoords(s) {
    return { row: squareRow(s), col: squareCol(s) };
}

// (строка, столбец) → индекс клетки. -1 если вне доски или белая.
function coordsToSquare(row, col) {
    if (row < 0 || row > 7 || col < 0 || col > 7) return -1;
    if (((row + col) & 1) === 0) return -1;
    const colInRow = ((row & 1) === 0) ? (col - 1) >> 1 : col >> 1;
    return (row << 2) | colInRow;
}

// ---------- Превращение ----------
// ЕДИНСТВЕННОЕ определение. Чистая математика по индексу клетки:
//   строка = s >> 2 (0..7)
//   белые превращаются на строке 0 (ряд 8)
//   чёрные превращаются на строке 7 (ряд 1)
// Не зависит от битбордов → не может быть циклической зависимости.
function isPromotionSquare(s, color) {
    return color === WHITE ? (s >> 2) === 0 : (s >> 2) === 7;
}

// ---------- Значения оценки ----------
const VALUE_MATE     =  100000;
const VALUE_MATED    = -100000;
const VALUE_DRAW     =  0;
const VALUE_INFINITE =  100002;

// Стоимость фигур для оценки (по индексу типа).
const PIECE_VALUES = [0, 100, 300, 100, 300];

// ---------- Экспорт ----------
module.exports = {
    BOARD_SIZE, INITIAL_PIECES,
    NO_PIECE, WHITE_MAN, WHITE_KING, BLACK_MAN, BLACK_KING, PIECE_NB,
    WHITE, BLACK, oppositeColor, pieceColor, isKingPiece,
    MOVE_QUIET, MOVE_CAPTURE, MOVE_PROMOTION,
    NORTH_WEST, NORTH_EAST, SOUTH_WEST, SOUTH_EAST, DIR_NB,
    DIR_DELTA, WHITE_FORWARD, BLACK_FORWARD, ALL_DIRS,
    IDX_WHITE_MAN, IDX_WHITE_KING, IDX_BLACK_MAN, IDX_BLACK_KING, BB_NB,
    PIECE_TO_BB_INDEX,
    SQUARE_NAMES, squareRow, squareCol, squareToCoords, coordsToSquare,
    isPromotionSquare,
    VALUE_MATE, VALUE_MATED, VALUE_DRAW, VALUE_INFINITE, PIECE_VALUES,
};