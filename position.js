// ============================================================
// position.js — позиция с хешем Зобриста и стеком состояний
// Наследует BitBoard: все методы работы с битбордами наследуются.
// ============================================================
'use strict';

const {
    BOARD_SIZE, NO_PIECE, WHITE_MAN, WHITE_KING, BLACK_MAN, BLACK_KING,
    WHITE, BLACK, oppositeColor, pieceColor,
    IDX_WHITE_MAN, IDX_BLACK_MAN,
    PIECE_TO_BB_INDEX,
} = require('./types.js');

const { SQUARE_BB, BitBoard, popcount, lsb } = require('./bitboard.js');
const { evaluateWhite, PIECE_SQUARE } = require('./evaluate.js');

function evaluatePieceTable(position, table) {
    let score = 0;
    for (let piece = WHITE_MAN; piece <= BLACK_KING; piece++) {
        let bb = position.b[piece - 1] >>> 0;
        while (bb) { const square = lsb(bb); bb &= bb - 1; score += table[piece * BOARD_SIZE + square]; }
    }
    return score;
}

// ============================================================
// ХЕШ ЗОБРИСТА
// ============================================================
let _zobristRng = 0xDEADBEEF;
function _zobristRnd32() {
    _zobristRng ^= _zobristRng << 13;
    _zobristRng ^= _zobristRng >>> 17;
    _zobristRng ^= _zobristRng << 5;
    return _zobristRng >>> 0;
}

const ZOBRIST_PIECE = new Uint32Array(5 * BOARD_SIZE);
const ZOBRIST_PIECE_HI = new Uint32Array(5 * BOARD_SIZE);
for (let i = 0; i < 5 * BOARD_SIZE; i++) {
    ZOBRIST_PIECE[i] = _zobristRnd32();
    ZOBRIST_PIECE_HI[i] = _zobristRnd32();
}
const ZOBRIST_SIDE = _zobristRnd32();
const ZOBRIST_SIDE_HI = _zobristRnd32();

// ============================================================
// КОНСТАНТЫ ФОРМАТА ХОДА
// ============================================================
const FLAG_PROMO_POS   = 1 << 11;
const SQUARE_MASK_POS  = 0x1F;

const MAX_HISTORY      = 512;
const MAX_CAP_PER_MOVE = 16;

// ============================================================
// КЛАСС POSITION
// ============================================================
// Наследует BitBoard: все методы работы с битбордами
// (getPiece, setPiece, pieces, men, kings, allPieces, ...)
// наследуются автоматически. Здесь только то, что специфично.

class Position extends BitBoard {
    constructor() {
        super();  // вызывает конструктор BitBoard (инициализирует this.b)

        // --- Инкрементальные списки фигур ---
        this.pieceList  = [new Int8Array(16), new Int8Array(16)];
        this.pieceCount = [0, 0];
        this.pieceIndex = [new Int8Array(BOARD_SIZE).fill(-1),
                           new Int8Array(BOARD_SIZE).fill(-1)];

        // --- Чей ход ---
        this.sideToMove = WHITE;
        this.reversiblePly = 0;

        // --- Хеш Зобриста ---
        this.key = 0;
        this.keyHi = 0;

        // --- Стек состояний для отмены ходов ---
        this._histKey           = new Uint32Array(MAX_HISTORY);
        this._histKeyHi         = new Uint32Array(MAX_HISTORY);
        this._histFrom          = new Int8Array(MAX_HISTORY);
        this._histTo            = new Int8Array(MAX_HISTORY);
        this._histMovingPiece   = new Int8Array(MAX_HISTORY);
        this._histPromo         = new Uint8Array(MAX_HISTORY);
        this._histCapturedCount = new Int8Array(MAX_HISTORY);
        this._histCapturedSq    = new Int8Array(MAX_HISTORY * MAX_CAP_PER_MOVE);
        this._histCapturedPiece = new Int8Array(MAX_HISTORY * MAX_CAP_PER_MOVE);
        this._histReversible    = new Uint16Array(MAX_HISTORY);
        this._historyPly = 0;

        // --- Внутренний буфер для декодирования хода ---
        this._tmpCap = new Int8Array(MAX_CAP_PER_MOVE);
    }

    // ========================================================
    // ИНИЦИАЛИЗАЦИЯ НАЧАЛЬНОЙ ПОЗИЦИИ
    // ========================================================
    // Переопределяем initializePosition из BitBoard,
    // чтобы также инициализировать списки фигур и хеш.
    initializePosition() {
        super.initializePosition();  // вызывает родительский метод

        // Инициализируем списки фигур
        this.pieceCount[WHITE] = 0;
        this.pieceCount[BLACK] = 0;
        this.pieceIndex[WHITE].fill(-1);
        this.pieceIndex[BLACK].fill(-1);
        this._historyPly = 0;
        this.sideToMove = WHITE;
        this.reversiblePly = 0;

        for (let s = 0; s < 12; s++) this._putPiece(BLACK_MAN, s);
        for (let s = 20; s < 32; s++) this._putPiece(WHITE_MAN, s);

        const keys = this._computeKeysFromScratch();
        this.key = keys.lo;
        this.keyHi = keys.hi;
    }

    // Публичные мутаторы не должны нарушать списки фигур и hash.
    clear() {
        this.b.fill(0);
        this.pieceCount[WHITE] = 0;
        this.pieceCount[BLACK] = 0;
        this.pieceIndex[WHITE].fill(-1);
        this.pieceIndex[BLACK].fill(-1);
        this.sideToMove = WHITE;
        this.reversiblePly = 0;
        this.key = 0;
        this.keyHi = 0;
        this._historyPly = 0;
    }

    setPiece(square, piece) {
        const oldPiece = this.getPiece(square);
        if (oldPiece === piece) return;
        if (oldPiece !== NO_PIECE) {
            this.key ^= ZOBRIST_PIECE[oldPiece * BOARD_SIZE + square];
            this.keyHi ^= ZOBRIST_PIECE_HI[oldPiece * BOARD_SIZE + square];
            this._removePiece(oldPiece, square);
        }
        if (piece !== NO_PIECE) {
            this._putPiece(piece, square);
            this.key ^= ZOBRIST_PIECE[piece * BOARD_SIZE + square];
            this.keyHi ^= ZOBRIST_PIECE_HI[piece * BOARD_SIZE + square];
        }
        this.key >>>= 0;
        this.keyHi >>>= 0;
        this._historyPly = 0;
        this.reversiblePly = 0;
    }

    clearSquare(square) { this.setPiece(square, NO_PIECE); }

    setSideToMove(color) {
        if (color === this.sideToMove) return;
        this.sideToMove = color;
        this.key = (this.key ^ ZOBRIST_SIDE) >>> 0;
        this.keyHi = (this.keyHi ^ ZOBRIST_SIDE_HI) >>> 0;
        this._historyPly = 0;
        this.reversiblePly = 0;
    }

    // ========================================================
    // ВНУТРЕННИЕ ОПЕРАЦИИ С ФИГУРАМИ
    // ========================================================
    // Обновляют и битборды, и инкрементальные списки фигур.
    // Используем this.b напрямую (наследовано из BitBoard).

    _putPiece(piece, square) {
        const color = pieceColor(piece);
        this.b[PIECE_TO_BB_INDEX[piece]] |= SQUARE_BB[square];
        const idx = this.pieceCount[color]++;
        this.pieceList[color][idx] = square;
        this.pieceIndex[color][square] = idx;
    }

    _removePiece(piece, square) {
        const color = pieceColor(piece);
        this.b[PIECE_TO_BB_INDEX[piece]] &= ~SQUARE_BB[square];
        const idx = this.pieceIndex[color][square];
        const lastIdx = --this.pieceCount[color];
        const lastSq = this.pieceList[color][lastIdx];
        this.pieceList[color][idx] = lastSq;
        this.pieceIndex[color][lastSq] = idx;
        this.pieceIndex[color][square] = -1;
    }

    // ========================================================
    // ХЕШ ЗОБРИСТА
    // ========================================================
    _computeKeyFromScratch() {
        return this._computeKeysFromScratch().lo;
    }

    _computeKeysFromScratch() {
        let key = 0;
        let keyHi = 0;
        for (let s = 0; s < BOARD_SIZE; s++) {
            const piece = this.getPiece(s);  // наследовано из BitBoard
            if (piece !== NO_PIECE) {
                key ^= ZOBRIST_PIECE[piece * BOARD_SIZE + s];
                keyHi ^= ZOBRIST_PIECE_HI[piece * BOARD_SIZE + s];
            }
        }
        if (this.sideToMove === BLACK) {
            key ^= ZOBRIST_SIDE;
            keyHi ^= ZOBRIST_SIDE_HI;
        }
        return { lo: key >>> 0, hi: keyHi >>> 0 };
    }

    getKey() { return this.key; }
    getKeyHi() { return this.keyHi; }

    // ========================================================
    // ПРИМЕНЕНИЕ ХОДА
    // ========================================================
    doMove(from, to, capturedSq, capturedCount, promo) {
        const color = this.sideToMove;
        const ply = this._historyPly;
        if (ply >= MAX_HISTORY) throw new RangeError(`Position history overflow at ply ${ply}`);

        this._histKey[ply] = this.key;
        this._histKeyHi[ply] = this.keyHi;
        this._histFrom[ply] = from;
        this._histTo[ply] = to;
        this._histCapturedCount[ply] = capturedCount;
        this._histReversible[ply] = this.reversiblePly;

        const movingPiece = this.getPiece(from);
        this._histMovingPiece[ply] = movingPiece;
        this._histPromo[ply] = promo ? 1 : 0;

        let key = this.key;
        let keyHi = this.keyHi;
        key ^= ZOBRIST_PIECE[movingPiece * BOARD_SIZE + from];
        keyHi ^= ZOBRIST_PIECE_HI[movingPiece * BOARD_SIZE + from];

        const capBase = ply * MAX_CAP_PER_MOVE;
        for (let i = 0; i < capturedCount; i++) {
            const csq = capturedSq[i];
            const cpiece = this.getPiece(csq);
            this._histCapturedSq[capBase + i] = csq;
            this._histCapturedPiece[capBase + i] = cpiece;
            key ^= ZOBRIST_PIECE[cpiece * BOARD_SIZE + csq];
            keyHi ^= ZOBRIST_PIECE_HI[cpiece * BOARD_SIZE + csq];
            this._removePiece(cpiece, csq);
        }

        this._removePiece(movingPiece, from);

        let finalPiece = movingPiece;
        if (promo) finalPiece = color === WHITE ? WHITE_KING : BLACK_KING;

        key ^= ZOBRIST_PIECE[finalPiece * BOARD_SIZE + to];
        keyHi ^= ZOBRIST_PIECE_HI[finalPiece * BOARD_SIZE + to];
        this._putPiece(finalPiece, to);

        key ^= ZOBRIST_SIDE;
        keyHi ^= ZOBRIST_SIDE_HI;
        this.key = key >>> 0;
        this.keyHi = keyHi >>> 0;
        this.sideToMove = oppositeColor(color);
        this.reversiblePly = capturedCount !== 0 || movingPiece === WHITE_MAN || movingPiece === BLACK_MAN
            ? 0 : this.reversiblePly + 1;
        this._historyPly++;
    }

    // Применение хода из 64-битного кода (из MoveList movegen.js)
    doMove64(lo, hi) {
        const from    =  lo & SQUARE_MASK_POS;
        const to      = (lo >>> 5) & SQUARE_MASK_POS;
        const isPromo = (lo & FLAG_PROMO_POS) !== 0;
        const count   = popcount(hi);
        let captured = hi >>> 0;
        for (let i = 0; i < count; i++) {
            const square = lsb(captured);
            this._tmpCap[i] = square;
            captured &= captured - 1;
        }

        this.doMove(from, to, this._tmpCap, count, isPromo);
    }

    // ========================================================
    // ОТМЕНА ХОДА
    // ========================================================
    undoMove() {
        if (this._historyPly === 0) throw new RangeError('Cannot undo an empty history');
        this._historyPly--;
        const ply = this._historyPly;
        const color = oppositeColor(this.sideToMove);

        const from = this._histFrom[ply];
        const to = this._histTo[ply];
        const movingPiece = this._histMovingPiece[ply];
        const promo = this._histPromo[ply] !== 0;
        const capturedCount = this._histCapturedCount[ply];

        let finalPiece = movingPiece;
        if (promo) finalPiece = color === WHITE ? WHITE_KING : BLACK_KING;

        this._removePiece(finalPiece, to);
        this._putPiece(movingPiece, from);

        const capBase = ply * MAX_CAP_PER_MOVE;
        for (let i = capturedCount - 1; i >= 0; i--) {
            const csq = this._histCapturedSq[capBase + i];
            const cpiece = this._histCapturedPiece[capBase + i];
            this._putPiece(cpiece, csq);
        }

        this.key = this._histKey[ply];
        this.keyHi = this._histKeyHi[ply];
        this.sideToMove = color;
        this.reversiblePly = this._histReversible[ply];
    }

    // ========================================================
    // ОПРЕДЕЛЕНИЕ ПОВТОРЕНИЙ
    // ========================================================
    isRepetition(occurrences = 2) {
        const end = Math.max(0, this._historyPly - this.reversiblePly);
        for (let i = this._historyPly - 2; i >= end; i -= 2) {
            if (this._histKey[i] === this.key && this._histKeyHi[i] === this.keyHi && --occurrences <= 1) return true;
        }
        return false;
    }

    repetitionCount() {
        let count = 1;
        const end = Math.max(0, this._historyPly - this.reversiblePly);
        for (let i = this._historyPly - 2; i >= end; i -= 2) {
            if (this._histKey[i] === this.key && this._histKeyHi[i] === this.keyHi) count++;
        }
        return count;
    }

    historyPly() { return this._historyPly; }

    isConsistent() {
        const occupied = this.b[0] | this.b[1] | this.b[2] | this.b[3];
        if (popcount(occupied) !== popcount(this.b[0]) + popcount(this.b[1]) + popcount(this.b[2]) + popcount(this.b[3])) return false;
        for (let color = WHITE; color <= BLACK; color++) {
            if (this.pieceCount[color] !== popcount(this.pieces(color))) return false;
            for (let i = 0; i < this.pieceCount[color]; i++) {
                const square = this.pieceList[color][i];
                if (this.pieceIndex[color][square] !== i || !(this.pieces(color) & SQUARE_BB[square])) return false;
            }
        }
        const keys = this._computeKeysFromScratch();
        return keys.lo === this.key && keys.hi === this.keyHi;
    }

    // ========================================================
    // КОПИРОВАНИЕ
    // ========================================================
    copy() {
        return this._copyInto(new Position());
    }

    _copyInto(p) {
        p.b.set(this.b);  // копируем битборды (наследовано из BitBoard)
        p.pieceList[WHITE].set(this.pieceList[WHITE]);
        p.pieceList[BLACK].set(this.pieceList[BLACK]);
        p.pieceCount[0] = this.pieceCount[0];
        p.pieceCount[1] = this.pieceCount[1];
        p.pieceIndex[WHITE].set(this.pieceIndex[WHITE]);
        p.pieceIndex[BLACK].set(this.pieceIndex[BLACK]);
        p.sideToMove = this.sideToMove;
        p.key = this.key;
        p.keyHi = this.keyHi;
        p.reversiblePly = this.reversiblePly;
        const n = p._historyPly = this._historyPly;
        if (n) {
            for (const field of ['_histKey', '_histKeyHi', '_histFrom', '_histTo',
                '_histMovingPiece', '_histPromo', '_histCapturedCount', '_histReversible'])
                p[field].set(this[field].subarray(0, n));
            const end = n * MAX_CAP_PER_MOVE;
            p._histCapturedSq.set(this._histCapturedSq.subarray(0, end));
            p._histCapturedPiece.set(this._histCapturedPiece.subarray(0, end));
        }
        return p;
    }
}

// Облегчённая позиция для поиска: без piece-list и пофигурного undo.
class SearchPosition extends BitBoard {
    constructor(pieceSquare = PIECE_SQUARE) {
        super();
        this.pieceSquare = pieceSquare;
        this.sideToMove = WHITE;
        this.key = 0;
        this.keyHi = 0;
        this.reversiblePly = 0;
        this._historyPly = 0;
        this._histKey = new Uint32Array(MAX_HISTORY);
        this._histKeyHi = new Uint32Array(MAX_HISTORY);
        this._histReversible = new Uint16Array(MAX_HISTORY);
        this._histBoards = new Uint32Array(MAX_HISTORY * 4);
        this._histEval = new Int32Array(MAX_HISTORY);
        this.evalScore = 0;
    }

    static copyInto(position, result, pieceSquare = result.pieceSquare || PIECE_SQUARE) {
        result.pieceSquare = pieceSquare;
        result.b.set(position.b);
        result.sideToMove = position.sideToMove;
        result.key = position.key;
        result.keyHi = position.keyHi;
        result.reversiblePly = position.reversiblePly;
        result.evalScore = pieceSquare === PIECE_SQUARE
            ? evaluateWhite(position) : evaluatePieceTable(position, pieceSquare);
        result._historyPly = position._historyPly;
        const historyPly = position._historyPly | 0;
        if (historyPly && position._histKey)
            result._histKey.set(position._histKey.subarray(0, historyPly));
        if (historyPly && position._histKeyHi)
            result._histKeyHi.set(position._histKeyHi.subarray(0, historyPly));
        if (historyPly && position._histReversible)
            result._histReversible.set(position._histReversible.subarray(0, historyPly));
        return result;
    }

    static from(position, pieceSquare = PIECE_SQUARE) {
        return position instanceof SearchPosition && position.pieceSquare === pieceSquare
            ? position : SearchPosition.copyInto(position, new SearchPosition(pieceSquare), pieceSquare);
    }

    doMove64(lo, hi) {
        const ply = this._historyPly;
        if (ply >= MAX_HISTORY) throw new RangeError(`Search history overflow at ply ${ply}`);
        const base = ply << 2, b = this.b;
        this._histBoards[base] = b[0]; this._histBoards[base + 1] = b[1];
        this._histBoards[base + 2] = b[2]; this._histBoards[base + 3] = b[3];
        this._histKey[ply] = this.key; this._histKeyHi[ply] = this.keyHi;
        this._histReversible[ply] = this.reversiblePly;
        this._histEval[ply] = this.evalScore;

        const from = lo & 31, to = (lo >>> 5) & 31;
        const fromBB = SQUARE_BB[from], toBB = SQUARE_BB[to], captured = hi >>> 0;
        const manIdx = this.sideToMove === WHITE ? IDX_WHITE_MAN : IDX_BLACK_MAN;
        const kingIdx = manIdx + 1;
        const enemyManIdx = this.sideToMove === WHITE ? IDX_BLACK_MAN : IDX_WHITE_MAN;
        const enemyKingIdx = enemyManIdx + 1;
        const movingPiece = (b[kingIdx] & fromBB) !== 0
            ? (this.sideToMove === WHITE ? WHITE_KING : BLACK_KING)
            : (this.sideToMove === WHITE ? WHITE_MAN : BLACK_MAN);
        const finalPiece = (lo & FLAG_PROMO_POS) !== 0
            ? (this.sideToMove === WHITE ? WHITE_KING : BLACK_KING) : movingPiece;
        const pieceSquare = this.pieceSquare;
        let evalScore = this.evalScore - pieceSquare[movingPiece * BOARD_SIZE + from]
            + pieceSquare[finalPiece * BOARD_SIZE + to];

        let key = this.key ^ ZOBRIST_PIECE[movingPiece * BOARD_SIZE + from]
            ^ ZOBRIST_PIECE[finalPiece * BOARD_SIZE + to] ^ ZOBRIST_SIDE;
        let keyHi = this.keyHi ^ ZOBRIST_PIECE_HI[movingPiece * BOARD_SIZE + from]
            ^ ZOBRIST_PIECE_HI[finalPiece * BOARD_SIZE + to] ^ ZOBRIST_SIDE_HI;
        let caps = (captured & b[enemyManIdx]) >>> 0;
        const enemyManPiece = this.sideToMove === WHITE ? BLACK_MAN : WHITE_MAN;
        while (caps !== 0) {
            const s = lsb(caps); caps &= caps - 1;
            key ^= ZOBRIST_PIECE[enemyManPiece * BOARD_SIZE + s];
            keyHi ^= ZOBRIST_PIECE_HI[enemyManPiece * BOARD_SIZE + s];
            evalScore -= pieceSquare[enemyManPiece * BOARD_SIZE + s];
        }
        caps = (captured & b[enemyKingIdx]) >>> 0;
        const enemyKingPiece = this.sideToMove === WHITE ? BLACK_KING : WHITE_KING;
        while (caps !== 0) {
            const s = lsb(caps); caps &= caps - 1;
            key ^= ZOBRIST_PIECE[enemyKingPiece * BOARD_SIZE + s];
            keyHi ^= ZOBRIST_PIECE_HI[enemyKingPiece * BOARD_SIZE + s];
            evalScore -= pieceSquare[enemyKingPiece * BOARD_SIZE + s];
        }

        b[enemyManIdx] &= ~captured; b[enemyKingIdx] &= ~captured;
        if (movingPiece === WHITE_KING || movingPiece === BLACK_KING)
            b[kingIdx] = ((b[kingIdx] & ~fromBB) | toBB) >>> 0;
        else if (finalPiece !== movingPiece) { b[manIdx] &= ~fromBB; b[kingIdx] |= toBB; }
        else b[manIdx] = ((b[manIdx] & ~fromBB) | toBB) >>> 0;

        this.key = key >>> 0; this.keyHi = keyHi >>> 0;
        this.evalScore = evalScore;
        this.reversiblePly = captured !== 0 || movingPiece === WHITE_MAN || movingPiece === BLACK_MAN ? 0 : this.reversiblePly + 1;
        this.sideToMove ^= 1;
        this._historyPly++;
    }

    undoMove() {
        const ply = --this._historyPly, base = ply << 2, b = this.b;
        b[0] = this._histBoards[base]; b[1] = this._histBoards[base + 1];
        b[2] = this._histBoards[base + 2]; b[3] = this._histBoards[base + 3];
        this.key = this._histKey[ply]; this.keyHi = this._histKeyHi[ply];
        this.reversiblePly = this._histReversible[ply];
        this.evalScore = this._histEval[ply];
        this.sideToMove ^= 1;
    }

    isRepetition(occurrences = 2) {
        const end = Math.max(0, this._historyPly - this.reversiblePly);
        for (let i = this._historyPly - 2; i >= end; i -= 2)
            if (this._histKey[i] === this.key && this._histKeyHi[i] === this.keyHi && --occurrences <= 1) return true;
        return false;
    }

    isConsistent() {
        let lo = 0, hi = 0;
        for (let s = 0; s < BOARD_SIZE; s++) {
            const piece = this.getPiece(s);
            if (piece !== NO_PIECE) {
                lo ^= ZOBRIST_PIECE[piece * BOARD_SIZE + s];
                hi ^= ZOBRIST_PIECE_HI[piece * BOARD_SIZE + s];
            }
        }
        if (this.sideToMove === BLACK) { lo ^= ZOBRIST_SIDE; hi ^= ZOBRIST_SIDE_HI; }
        const expected = this.pieceSquare === PIECE_SQUARE
            ? evaluateWhite(this) : evaluatePieceTable(this, this.pieceSquare);
        return (lo >>> 0) === this.key && (hi >>> 0) === this.keyHi && expected === this.evalScore;
    }
}

class TablebaseSearchPosition extends SearchPosition {
    constructor(pieceSquare = PIECE_SQUARE) {
        super(pieceSquare);
        this.pieceTotal = 0;
        this._histCapturedTotal = new Uint8Array(MAX_HISTORY);
    }

    static from(position, pieceSquare = PIECE_SQUARE) {
        if (position instanceof TablebaseSearchPosition && position.pieceSquare === pieceSquare) return position;
        const result = SearchPosition.copyInto(position, new TablebaseSearchPosition(pieceSquare), pieceSquare);
        result.pieceTotal = position.pieceTotal
            ?? (position.pieceCount ? position.pieceCount[0] + position.pieceCount[1]
                : popcount(position.allPieces()));
        return result;
    }

    doMove64(lo, hi) {
        const ply = this._historyPly;
        const capturedTotal = hi === 0 ? 0 : popcount(hi);
        this._histCapturedTotal[ply] = capturedTotal;
        super.doMove64(lo, hi);
        this.pieceTotal -= capturedTotal;
    }

    undoMove() {
        const ply = this._historyPly - 1;
        super.undoMove();
        this.pieceTotal += this._histCapturedTotal[ply];
    }

    isConsistent() {
        return super.isConsistent() && popcount(this.allPieces()) === this.pieceTotal;
    }
}

module.exports = {
    Position, SearchPosition, TablebaseSearchPosition,
    ZOBRIST_PIECE, ZOBRIST_PIECE_HI, ZOBRIST_SIDE, ZOBRIST_SIDE_HI,
    MAX_HISTORY, MAX_CAP_PER_MOVE,
};
