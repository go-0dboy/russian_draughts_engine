// ============================================================
// movegen.js — генератор ходов с 64-битной упаковкой
// Аналог: movegen.h / movegen.cpp в Stockfish.
// Зависимости: только types.js и bitboard.js.
//
// Правила русских шашек:
//   - простая шашка ходит только вперёд, бьёт во все 4 стороны
//   - дамка ходит/бьёт на любое расстояние по диагонали
//   - взятие обязательно, цепочки взятий обязательны
//   - превращение в дамку (в т.ч. во время взятия)
// ============================================================
'use strict';

const {
    BOARD_SIZE, WHITE, oppositeColor, isPromotionSquare,
    DIR_NB, ALL_DIRS, WHITE_FORWARD, BLACK_FORWARD,
    SQUARE_NAMES,
} = require('../../types.js');

const {
    SQUARE_BB, KING_RAYS,
    popcount, lsb, neighbor,
} = require('../../bitboard.js');

// ============================================================
// ЧАСТЬ 1. 64-БИТНАЯ УПАКОВКА ХОДА (lo + hi)
// ============================================================
// Раскладка:
//   LO биты 0-4  : from
//   LO биты 5-9  : to
//   LO бит  10   : FLAG_CAPTURE
//   LO бит  11   : FLAG_PROMO
//   LO биты 10-11: capture / promotion
//   HI биты 0-31 : битовая маска всех взятых фигур
//
// Порядок взятий движку не нужен: для make/undo достаточна маска.
const FLAG_CAPTURE_64 = 1 << 10;
const FLAG_PROMO_64   = 1 << 11;
const SQUARE_MASK_64  = 0x1F;

// Все взятые фигуры помещаются в 32-битную маску: на доске всего 32 поля.
function encodeMove64(from, to, isCapture, isPromo, count, captured) {
    let lo = (from & SQUARE_MASK_64) | ((to & SQUARE_MASK_64) << 5);
    if (isCapture) lo |= FLAG_CAPTURE_64;
    if (isPromo)   lo |= FLAG_PROMO_64;
    let hi = 0;
    for (let i = 0; i < count; i++) hi |= SQUARE_BB[captured[i]];
    return { lo: lo | 0, hi: hi | 0 };
}

// Декодирование заголовка хода (для отладки и тестов).
function decodeMove64(lo, hi) {
    return {
        from:    lo & SQUARE_MASK_64,
        to:      (lo >>> 5) & SQUARE_MASK_64,
        capture: (lo & FLAG_CAPTURE_64) !== 0,
        promo:   (lo & FLAG_PROMO_64) !== 0,
        count:   popcount(hi),
    };
}

// Быстрое извлечение captured из 64 бит (без пула).
function decodeCapturedInline(lo, hi, count, out) {
    let bb = hi >>> 0;
    let i = 0;
    while (bb !== 0 && i < count) {
        out[i++] = lsb(bb);
        bb &= bb - 1;
    }
}

// Строковое представление (для отладки).
function move64ToString(lo, hi) {
    const { from, to, capture, promo, count } = decodeMove64(lo, hi);
    const caps = [];
    const tmp = new Int8Array(count);
    decodeCapturedInline(lo, hi, count, tmp);
    for (let i = 0; i < count; i++) caps.push(SQUARE_NAMES[tmp[i]]);
    let s = SQUARE_NAMES[from] + (capture ? 'x' : '-') + SQUARE_NAMES[to];
    if (promo) s += '[D]';
    if (count > 1) s += '(' + count + ':' + caps.join(',') + ')';
    return s;
}

// ============================================================
// ЧАСТЬ 2. СПИСОК ХОДОВ (аналог: Move moveList[MAX_MOVES])
// ============================================================
// Параллельные типизированные массивы. Предвыделены. Ноль аллокаций.
const MAX_MOVES = 256;

class MoveList {
    constructor() {
        this.lo = new Int32Array(MAX_MOVES);
        this.hi = new Int32Array(MAX_MOVES);
        this.count = 0;
    }
    reset() {
        this.count = 0;
    }
    pushMask(from, to, isCapture, isPromo, capturedMask) {
        const i = this.count++;
        if (i >= MAX_MOVES) throw new RangeError(`MoveList overflow: ${i + 1}`);
        let lo = (from & SQUARE_MASK_64) | ((to & SQUARE_MASK_64) << 5);
        if (isCapture) lo |= FLAG_CAPTURE_64;
        if (isPromo) lo |= FLAG_PROMO_64;
        this.lo[i] = lo;
        this.hi[i] = capturedMask | 0;
    }
}

// ============================================================
// ЧАСТЬ 3. НАПРАВЛЕННЫЕ МАГИЧЕСКИЕ ТАБЛИЦЫ ДАМОК
// ============================================================
// Аналог магических битовых досок для слонов в Stockfish.
// По одной таблице на направление: релевантных бит ≤ 6,
// магическое число находится быстро и надёжно.
// Атаки дамки = ИЛИ четырёх направленных атак.

// Детерминированный ГПСЧ для поиска магических чисел.
let _rng = 0x12345678;
function _rnd32() {
    _rng ^= _rng << 13;
    _rng ^= _rng >>> 17;
    _rng ^= _rng << 5;
    return _rng >>> 0;
}
function _sparseRnd32() { return (_rnd32() & _rnd32() & _rnd32()) >>> 0; }

// Эталонные атаки в ОДНОМ направлении (для построения таблиц).
function _dirAttacksSlow(s, d, occupied) {
    let attacks = 0;
    const ray = KING_RAYS[s][d];
    for (let i = 0; i < ray.length; i++) {
        const sq = ray[i];
        attacks |= SQUARE_BB[sq];
        if ((occupied & SQUARE_BB[sq]) !== 0) break;
    }
    return attacks >>> 0;
}

// Поиск магического числа для одного направления.
function _findDirMagic(s, d) {
    const ray = KING_RAYS[s][d];
    if (ray.length === 0) {
        return { magic: 0, shift: 32, table: new Uint32Array(1), mask: 0 };
    }
    // Релевантные биты: все клетки луча КРОМЕ последней
    // (крайняя не блокирует — дамка и так останавливается на краю)
    let mask = 0;
    for (let i = 0; i < ray.length - 1; i++) mask |= SQUARE_BB[ray[i]];

    const n = popcount(mask);
    const size = 1 << n;
    const shift = 32 - n;

    // Все подмножества маски и их эталонные атаки
    const subsets = new Uint32Array(size);
    const refAtt = new Uint32Array(size);
    let i = 0, sub = mask;
    do {
        subsets[i] = sub >>> 0;
        refAtt[i] = _dirAttacksSlow(s, d, sub);
        i++;
        sub = ((sub - 1) & mask) >>> 0;
    } while (sub !== mask);

    const EMPTY = 0xFFFFFFFF;   // маркер "пусто"
    for (let attempt = 0; attempt < 100000; attempt++) {
        const magic = _sparseRnd32();
        const table = new Uint32Array(size).fill(EMPTY);
        let fail = false;
        for (let j = 0; j < size; j++) {
            const idx = (Math.imul(subsets[j], magic) >>> shift) >>> 0;
            if (table[idx] === EMPTY) {
                table[idx] = refAtt[j];
            } else if (table[idx] !== refAtt[j]) {
                fail = true;
                break;
            }
        }
        if (!fail) return { magic, shift, table, mask };
    }
    throw new Error(`Магическое число не найдено: клетка ${s}, направление ${d}`);
}

// Построение всех направленных таблиц и слияние в одну плоскую
// (лучше кэш, чем массив массивов).
const DIR_MASK  = new Uint32Array(BOARD_SIZE * DIR_NB);
const DIR_MAGIC = new Uint32Array(BOARD_SIZE * DIR_NB);
const DIR_SHIFT = new Uint8Array(BOARD_SIZE * DIR_NB);
const DIR_OFF   = new Uint32Array(BOARD_SIZE * DIR_NB);
const _dirLocal = [];
let _dirTotal = 0;
for (let s = 0; s < BOARD_SIZE; s++) {
    for (let d = 0; d < DIR_NB; d++) {
        const idx = s * DIR_NB + d;
        const { magic, shift, table, mask } = _findDirMagic(s, d);
        DIR_MASK[idx] = mask;
        DIR_MAGIC[idx] = magic;
        DIR_SHIFT[idx] = shift;
        DIR_OFF[idx] = _dirTotal;
        _dirLocal.push(table);
        _dirTotal += table.length;
    }
}
const DIR_TABLE = new Uint32Array(_dirTotal);
for (let idx = 0; idx < BOARD_SIZE * DIR_NB; idx++) {
    DIR_TABLE.set(_dirLocal[idx], DIR_OFF[idx]);
}

// Быстрые атаки дамки: ИЛИ четырёх направленных атак. O(1).
function kingAttacks(s, occupied) {
    let att = 0;
    for (let d = 0; d < DIR_NB; d++) {
        const idx = s * DIR_NB + d;
        const rel = (occupied & DIR_MASK[idx]) >>> 0;
        const tidx = (Math.imul(rel, DIR_MAGIC[idx]) >>> DIR_SHIFT[idx]) >>> 0;
        att |= DIR_TABLE[DIR_OFF[idx] + tidx];
    }
    return att >>> 0;
}

function kingDirAttacks(s, d, occupied) {
    const idx = s * DIR_NB + d;
    const rel = (occupied & DIR_MASK[idx]) >>> 0;
    const tidx = (Math.imul(rel, DIR_MAGIC[idx]) >>> DIR_SHIFT[idx]) >>> 0;
    return DIR_TABLE[DIR_OFF[idx] + tidx] >>> 0;
}

// Тихие ходы дамки = атаки минус занятые клетки
function kingQuietBB(s, occupied) {
    return (kingAttacks(s, occupied) & ~occupied) >>> 0;
}

// ============================================================
// ЧАСТЬ 4. ЦЕЛИ ВЗЯТИЙ ДАМОК (быстрые глобальные буферы)
// ============================================================

// Максимум 4 цели взятия (по одной на направление)
const MAX_TARGETS = 4;
const _tgt  = new Int8Array(MAX_TARGETS);
const _land = new Uint32Array(MAX_TARGETS);

// Находит все цели взятия дамки с клетки s.
// Возвращает число целей, заполняет _tgt и _land.
function kingCaptureTargets(s, occupied, enemy) {
    let count = 0;
    for (let dir = 0; dir < DIR_NB; dir++) {
        const visible = kingDirAttacks(s, dir, occupied);
        const blockers = (visible & occupied) >>> 0;
        if (blockers === 0) continue;
        const e = lsb(blockers);
        if ((enemy & SQUARE_BB[e]) === 0) continue;
        const occupiedAfter = (occupied & ~SQUARE_BB[e]) >>> 0;
        const land = (kingDirAttacks(e, dir, occupiedAfter) & ~occupiedAfter) >>> 0;
        if (land !== 0) {
            _tgt[count] = e;
            _land[count] = land;
            count++;
        }
    }
    return count;
}

function kingHasCapture(s, occupied, enemy) {
    for (let dir = 0; dir < DIR_NB; dir++) {
        const visible = kingDirAttacks(s, dir, occupied);
        const blockers = (visible & occupied) >>> 0;
        if (blockers === 0) continue;
        const e = lsb(blockers);
        if ((enemy & SQUARE_BB[e]) === 0) continue;
        const occupiedAfter = (occupied & ~SQUARE_BB[e]) >>> 0;
        if ((kingDirAttacks(e, dir, occupiedAfter) & ~occupiedAfter) !== 0) return true;
    }
    return false;
}


// ============================================================
// ЧАСТЬ 5. ГЕНЕРАЦИЯ ХОДОВ С ЗАПИСЬЮ В MOVELIST
// ============================================================
// Временные буферы для построения цепочек взятий (бэктрекинг).
// Выделяются ОДИН раз и переиспользуются — ноль аллокаций.
const _tmpCaptured = new Int8Array(16);
const _tmpPath     = new Int8Array(16);
let _tmpCapLen = 0;
let _tmpPathLen = 0;
let _tmpCapMask = 0;

function _tmpReset(startSquare) {
    _tmpCapLen = 0;
    _tmpPathLen = 1;
    _tmpCapMask = 0;
    _tmpPath[0] = startSquare;
}
function _tmpPush(eSq, landSq) {
    _tmpCaptured[_tmpCapLen++] = eSq;
    _tmpCapMask |= SQUARE_BB[eSq];
    _tmpPath[_tmpPathLen++] = landSq;
}
function _tmpPop() {
    _tmpCapLen--;
    _tmpCapMask &= ~SQUARE_BB[_tmpCaptured[_tmpCapLen]];
    _tmpPathLen--;
}

// ---- Тихие ходы ----

function _genManQuiet(s, color, occupied, out) {
    const dirs = color === WHITE ? WHITE_FORWARD : BLACK_FORWARD;
    for (let i = 0; i < dirs.length; i++) {
        const to = neighbor(s, dirs[i]);
        if (to < 0 || (occupied & SQUARE_BB[to]) !== 0) continue;
        out.pushMask(s, to, false, isPromotionSquare(to, color), 0);
    }
}

function _genKingQuiet(s, occupied, out) {
    let bb = kingQuietBB(s, occupied);
    while (bb !== 0) {
        const t = lsb(bb);
        bb &= bb - 1;
        out.pushMask(s, t, false, false, 0);
    }
}

// ---- Взятия простой шашки (рекурсивный обход цепочки) ----

function _genManCaptures(s, color, occupied, enemy, out) {
    let found = false;
    for (let i = 0; i < ALL_DIRS.length; i++) {
        const d = ALL_DIRS[i];
        const eSq = neighbor(s, d);
        if (eSq === -1) continue;
        if ((enemy & SQUARE_BB[eSq]) === 0) continue;

        const landSq = neighbor(eSq, d);
        if (landSq === -1) continue;
        if ((occupied & SQUARE_BB[landSq]) !== 0) continue;

        found = true;
        // Побитая шашка остаётся преградой до конца хода
        // («турецкий удар»), но больше не является целью.
        const newOcc = ((occupied & ~SQUARE_BB[s]) | SQUARE_BB[landSq]) >>> 0;
        const newEnemy = (enemy & ~SQUARE_BB[eSq]) >>> 0;

        _tmpPush(eSq, landSq);

        if (isPromotionSquare(landSq, color)) {
            // Превращение → продолжаем как дамка, флаг = true
            _genKingCaptures(landSq, newOcc, newEnemy, out, true);
        } else {
            _genManCaptures(landSq, color, newOcc, newEnemy, out);
        }

        _tmpPop();
    }

    // Взятий нет, но что-то уже взяли → конец цепочки
    if (!found && _tmpCapLen > 0) {
        const finalSq = _tmpPath[_tmpPathLen - 1];
        const startSq = _tmpPath[0];
        const promo = isPromotionSquare(finalSq, color);
        out.pushMask(startSq, finalSq, true, promo, _tmpCapMask);
    }
}

// ---- Взятия дамки ----
// Стек копий целей дамок защищает глобальные _tgt/_land от перезаписи в рекурсии.
const _tgtStack  = new Int8Array(64 * MAX_TARGETS);
const _landStack = new Uint32Array(64 * MAX_TARGETS);

// Параметр promoted: пришла ли дамка из превращения простой шашки.
// Это нужно, чтобы корректно выставить флаг превращения в финальном ходе.
function _genKingCaptures(s, occupied, enemy, out, promoted, level = 0) {
    const count = kingCaptureTargets(s, occupied, enemy);

    if (count === 0) {
        if (_tmpCapLen > 0) {
            const finalSq = _tmpPath[_tmpPathLen - 1];
            const startSq = _tmpPath[0];
            out.pushMask(startSq, finalSq, true, promoted, _tmpCapMask);
        }
        return;
    }

    // Копируем цели в стек этого уровня (защита от перезаписи рекурсией)
    const base = level * MAX_TARGETS;
    for (let i = 0; i < count; i++) {
        _tgtStack[base + i] = _tgt[i];
        _landStack[base + i] = _land[i];
    }

    for (let i = 0; i < count; i++) {
        const e = _tgtStack[base + i];
        const land = _landStack[base + i];
        const newEnemy = (enemy & ~SQUARE_BB[e]) >>> 0;

        // If at least one landing square behind this captured piece allows the
        // king to continue capturing, Russian rules require choosing such a
        // square. A farther landing that deliberately breaks the combination
        // is not a complete legal move.
        let continuingLand = 0;
        let probe = land;
        while (probe !== 0) {
            const landSq = lsb(probe);
            probe &= probe - 1;
            const nextOcc = ((occupied & ~SQUARE_BB[s]) | SQUARE_BB[landSq]) >>> 0;
            if (kingHasCapture(landSq, nextOcc, newEnemy))
                continuingLand |= SQUARE_BB[landSq];
        }

        let lb = continuingLand || land;
        while (lb !== 0) {
            const landSq = lsb(lb);
            lb &= lb - 1;
            const newOcc = ((occupied & ~SQUARE_BB[s]) | SQUARE_BB[landSq]) >>> 0;

            _tmpPush(e, landSq);
            // Пробрасываем promoted в рекурсию
            _genKingCaptures(landSq, newOcc, newEnemy, out, promoted, level + 1);
            _tmpPop();
        }
    }
}

// ---- ЕДИНСТВЕННАЯ главная функция генерации ----
// Аналог: template<GenType Type> Move* generate(const Position& pos, Move* moveList)
// Взятие обязательно: если взятия есть, тихие ходы не генерируются.
function generateAllMoves(board, color, out, capturesOnly = false) {
    out.reset();
    const b = board.b;
    const ownBase = color === WHITE ? 0 : 2;
    const enemyBase = ownBase ^ 2;
    const occupied = (b[0] | b[1] | b[2] | b[3]) >>> 0;
    const enemy = (b[enemyBase] | b[enemyBase + 1]) >>> 0;

    // Сначала пробуем взятия
    let bb = b[ownBase] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb);
        bb &= bb - 1;
        _tmpReset(s);
        _genManCaptures(s, color, occupied, enemy, out);
    }
    bb = b[ownBase + 1] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb);
        bb &= bb - 1;
        _tmpReset(s);
        _genKingCaptures(s, occupied, enemy, out, false, 0);
    }
    if (out.count > 0 || capturesOnly) return;

    // Иначе тихие ходы
    bb = b[ownBase] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb);
        bb &= bb - 1;
        _genManQuiet(s, color, occupied, out);
    }
    bb = b[ownBase + 1] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb);
        bb &= bb - 1;
        _genKingQuiet(s, occupied, out);
    }
}

// Geometric quiet mobility only. Legal quiet moves require no mandatory capture;
// the leaf search checks this after capture-only generation has returned empty.
function hasQuietMove(board, color) {
    const b = board.b, ownBase = color === WHITE ? 0 : 2;
    const occupied = b[0] | b[1] | b[2] | b[3];
    const dirs = color === WHITE ? WHITE_FORWARD : BLACK_FORWARD;
    let bb = b[ownBase] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb); bb &= bb - 1;
        for (let i = 0; i < dirs.length; i++) {
            const to = neighbor(s, dirs[i]);
            if (to >= 0 && (occupied & SQUARE_BB[to]) === 0) return true;
        }
    }
    bb = b[ownBase + 1] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb); bb &= bb - 1;
        // A flying king has a quiet move iff an adjacent diagonal is empty.
        for (let i = 0; i < ALL_DIRS.length; i++) {
            const to = neighbor(s, ALL_DIRS[i]);
            if (to >= 0 && (occupied & SQUARE_BB[to]) === 0) return true;
        }
    }
    return false;
}

// Cheap forcing-move probe: no construction of complete capture chains.
function hasCapture(board, color) {
    const b = board.b, ownBase = color === WHITE ? 0 : 2, enemyBase = ownBase ^ 2;
    const occupied = (b[0] | b[1] | b[2] | b[3]) >>> 0;
    const enemy = (b[enemyBase] | b[enemyBase + 1]) >>> 0;
    let bb = b[ownBase] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb); bb &= bb - 1;
        for (let i = 0; i < ALL_DIRS.length; i++) {
            const d = ALL_DIRS[i];
            const e = neighbor(s, d);
            if (e < 0 || (enemy & SQUARE_BB[e]) === 0) continue;
            const land = neighbor(e, d);
            if (land >= 0 && (occupied & SQUARE_BB[land]) === 0) return true;
        }
    }
    bb = b[ownBase + 1] >>> 0;
    while (bb !== 0) {
        const s = lsb(bb); bb &= bb - 1;
        if (kingCaptureTargets(s, occupied, enemy) !== 0) return true;
    }
    return false;
}

// ============================================================
// ЧАСТЬ 6. ПРИМЕНЕНИЕ/ОТМЕНА ХОДА С ПРЕДВЫДЕЛЕННЫМ СТЕКОМ
// ============================================================
// Аналог: стек StateInfo в Stockfish.
// Выделяем стек на 64 уровня глубины перфта — ноль аллокаций.
const MAX_DEPTH = 128;
const undoStack = new Uint32Array(MAX_DEPTH * 4);

// Применяет ход из 64 бит. Возвращает глубину (индекс в undoStack).
function applyMove(board, lo, hi, color, depth) {
    const from    =  lo & SQUARE_MASK_64;
    const to      = (lo >>> 5) & SQUARE_MASK_64;
    const isPromo = (lo & FLAG_PROMO_64) !== 0;
    const base = depth << 2;
    const b = board.b;
    undoStack[base] = b[0];
    undoStack[base + 1] = b[1];
    undoStack[base + 2] = b[2];
    undoStack[base + 3] = b[3];

    const fromBB = SQUARE_BB[from];
    const toBB = SQUARE_BB[to];
    const captured = hi >>> 0;
    const manIdx = color === WHITE ? 0 : 2;
    const kingIdx = manIdx + 1;
    const enemyManIdx = color === WHITE ? 2 : 0;
    const enemyKingIdx = enemyManIdx + 1;
    const movingIsKing = (b[kingIdx] & fromBB) !== 0;

    b[enemyManIdx] &= ~captured;
    b[enemyKingIdx] &= ~captured;
    if (movingIsKing) {
        b[kingIdx] = ((b[kingIdx] & ~fromBB) | toBB) >>> 0;
    } else if (isPromo) {
        b[manIdx] &= ~fromBB;
        b[kingIdx] |= toBB;
    } else {
        b[manIdx] = ((b[manIdx] & ~fromBB) | toBB) >>> 0;
    }

    return depth;
}

// Отменяет ход по undoStack[depth].
function undoMove(board, depth) {
    const base = depth << 2;
    const b = board.b;
    b[0] = undoStack[base];
    b[1] = undoStack[base + 1];
    b[2] = undoStack[base + 2];
    b[3] = undoStack[base + 3];
}

// ============================================================
// ЧАСТЬ 7. ПЕРФТ (предвыделенные списки ходов по глубине)
// ============================================================
// Аналог перфта в шахматных движках.
// Каждый уровень глубины имеет свой MoveList — ноль аллокаций,
// ноль замыканий, прямая рекурсия.
const MAX_PERFT_DEPTH = MAX_DEPTH;
const moveLists = new Array(MAX_PERFT_DEPTH);
for (let i = 0; i < MAX_PERFT_DEPTH; i++) moveLists[i] = new MoveList();

function perft(board, color, depth) {
    if (depth === 0) return 1;
    const list = moveLists[depth];
    generateAllMoves(board, color, list);
    let nodes = 0;
    const opp = oppositeColor(color);
    for (let i = 0; i < list.count; i++) {
        applyMove(board, list.lo[i], list.hi[i], color, depth);
        nodes += perft(board, opp, depth - 1);
        undoMove(board, depth);
    }
    return nodes;
}

// ============================================================
// ЭКСПОРТ
// ============================================================
module.exports = {
    // 64-битная упаковка хода
    encodeMove64, decodeMove64, decodeCapturedInline, move64ToString,
    // Список ходов
    MoveList, moveLists,
    // Генерация (ЕДИНСТВЕННАЯ версия)
    generateAllMoves, hasCapture, hasQuietMove,
    // Применение/отмена
    applyMove, undoMove, undoStack,
    // Перфт
    perft,
    // Магические таблицы (для отладки/тестов)
    kingAttacks, kingDirAttacks, kingQuietBB, kingCaptureTargets,
};

