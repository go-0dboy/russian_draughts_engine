// ============================================================
// main.js — ТОЧКА ВХОДА движка русских шашек
// ============================================================
// Команды:
//   node main.js                        — все тесты + бенчмарк (глубина 6)
//   node main.js test                   — только тесты генератора
//   node main.js bench [глубина]        — бенчмарк перфта
//   node main.js perft <глубина>        — перфт на любой глубине
//   node main.js perft <глубина> divide — перфт с разбивкой по ходам
// ============================================================
'use strict';

const {
    WHITE, BLACK, oppositeColor,
    NO_PIECE, WHITE_MAN, WHITE_KING, BLACK_MAN, BLACK_KING,
    SQUARE_NAMES,
} = require('./types.js');

const {
    BitBoard,
} = require('./bitboard.js');

const {
    MoveList,
    encodeMove64, decodeMove64, decodeCapturedInline, move64ToString,
    generateAllMoves, applyMove, undoMove, perft,
} = require('./movegen.js');
const { Position, SearchPosition } = require('./position.js');
const { Searcher, toTT, fromTT } = require('./search.js');
const { TranspositionTable, TT_EXACT } = require('./tt.js');
const { parsePosition, formatPosition } = require('./notation.js');
const { Engine } = require('./engine.js');

// ============================================================
// МИНИ-ФРЕЙМВОРК ТЕСТИРОВАНИЯ
// ============================================================
let testsPassed = 0;
let testsFailed = 0;
let currentSection = '';

function section(title) {
    currentSection = title;
    console.log('\n══════════════════════════════════════════');
    console.log('  ' + title);
    console.log('══════════════════════════════════════════');
}
function assert(cond, message) {
    if (cond) testsPassed++;
    else { testsFailed++; console.log(`  ❌ ПРОВАЛ [${currentSection}]: ${message}`); }
}
function assertEq(actual, expected, message) {
    assert(actual === expected, `${message} (ожидалось ${expected}, получено ${actual})`);
}

// ============================================================
// ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ ДЛЯ ТЕСТОВ
// ============================================================
// Создаёт доску с произвольной расстановкой.
//   spec — массив пар [клетка, тип_шашки]
function setupPosition(spec) {
    const board = new BitBoard();
    board.clear();
    for (const [sq, piece] of spec) board.setPiece(sq, piece);
    return board;
}

// Генерирует ходы и возвращает их в удобном для тестов виде
// (массив декодированных объектов). Только для тестов — горячий
// путь перфта использует MoveList напрямую без декодирования.
function collectMoves(board, color) {
    const list = new MoveList();
    generateAllMoves(board, color, list);
    const moves = [];
    for (let i = 0; i < list.count; i++) {
        const { from, to, capture, promo, count } = decodeMove64(list.lo[i], list.hi[i]);
        const captured = new Array(count);
        decodeCapturedInline(list.lo[i], list.hi[i], count, captured);
        moves.push({ from, to, capture, promo, count, captured, lo: list.lo[i], hi: list.hi[i] });
    }
    return moves;
}

// ============================================================
// ТЕСТ 1: Кодирование/декодирование 64-битного хода
// ============================================================
function testMoveEncoding64() {
    section('ТЕСТ 1: Кодирование хода (64 бита)');

    // Тихий ход
    let { lo, hi } = encodeMove64(20, 16, false, false, 0, []);
    let d = decodeMove64(lo, hi);
    assertEq(d.from, 20, 'извлечение from');
    assertEq(d.to, 16, 'извлечение to');
    assert(!d.capture, 'тихий ход — не взятие');
    assert(!d.promo, 'тихий ход — не превращение');
    assertEq(d.count, 0, 'число взятий = 0');

    // Взятие с 1 шашкой
    ({ lo, hi } = encodeMove64(21, 12, true, false, 1, [16]));
    d = decodeMove64(lo, hi);
    assert(d.capture, 'флаг взятия установлен');
    assertEq(d.count, 1, 'число взятий = 1');
    const cap1 = new Array(1);
    decodeCapturedInline(lo, hi, 1, cap1);
    assertEq(cap1[0], 16, 'взятая клетка = 16');

    // Взятие с превращением
    ({ lo, hi } = encodeMove64(9, 2, true, true, 1, [6]));
    d = decodeMove64(lo, hi);
    assert(d.capture, 'взятие');
    assert(d.promo, 'превращение');
    assertEq(d.count, 1, '1 взятие');

    // Цепочка из 9 взятий
    const caps9 = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    ({ lo, hi } = encodeMove64(0, 31, true, false, 9, caps9));
    d = decodeMove64(lo, hi);
    assertEq(d.count, 9, '9 взятий');
    const cap9 = new Array(9);
    decodeCapturedInline(lo, hi, 9, cap9);
    let allMatch = true;
    for (let i = 0; i < 9; i++) if (cap9[i] !== caps9[i]) allMatch = false;
    assert(allMatch, 'все 9 взятых клеток корректны');

    // Строковое представление
    const s = move64ToString(lo, hi);
    assert(s.length > 0, 'move64ToString возвращает строку');
    console.log(`  Пример строки хода: "${s}"`);
}

// ============================================================
// ТЕСТ 2: Начальная позиция
// ============================================================
function testInitialPosition() {
    section('ТЕСТ 2: Начальная позиция');
    const board = new BitBoard();
    board.initializePosition();
    const moves = collectMoves(board, WHITE);

    assertEq(moves.length, 7, 'у белых 7 ходов в начале');
    assert(moves.every(m => !m.capture), 'все ходы тихие');
    assert(moves.every(m => !m.promo), 'превращений нет');

    // Конкретные ходы
    const expected = [
        [20, 16], [21, 16], [21, 17], [22, 17],
        [22, 18], [23, 18], [23, 19],
    ];
    for (const [f, t] of expected) {
        const found = moves.some(m => m.from === f && m.to === t);
        assert(found, `ход ${SQUARE_NAMES[f]}-${SQUARE_NAMES[t]} присутствует`);
    }

    // Симметрия: у чёрных тоже 7 ходов
    const blackMoves = collectMoves(board, BLACK);
    assertEq(blackMoves.length, 7, 'у чёрных 7 ходов в начале');
}

// ============================================================
// ТЕСТ 3: Обязательное взятие
// ============================================================
function testMandatoryCapture() {
    section('ТЕСТ 3: Обязательное взятие');
    // Белая c3(21), чёрная b4(16). Тихий ход d4 подавлен взятием.
    const board = setupPosition([[21, WHITE_MAN], [16, BLACK_MAN]]);
    const moves = collectMoves(board, WHITE);

    assertEq(moves.length, 1, 'только один ход (взятие)');
    assert(moves[0].capture, 'этот ход — взятие');
    assertEq(moves[0].from, 21, 'взятие с c3');
    assertEq(moves[0].to, 12, 'приземление на a5');
    assertEq(moves[0].count, 1, 'взята 1 шашка');
    assertEq(moves[0].captured[0], 16, 'взята шашка на b4');
}

// ============================================================
// ТЕСТ 4: Простая шашка бьёт НАЗАД
// ============================================================
function testManBackwardCapture() {
    section('ТЕСТ 4: Взятие назад простой шашкой');
    const board = setupPosition([[13, WHITE_MAN], [16, BLACK_MAN]]);
    const moves = collectMoves(board, WHITE);

    assertEq(moves.length, 1, 'одно взятие назад');
    assert(moves[0].capture, 'это взятие');
    assertEq(moves[0].from, 13, 'с c5');
    assertEq(moves[0].to, 20, 'приземление на a3 (назад)');
    assertEq(moves[0].captured[0], 16, 'взята b4');
}

// ============================================================
// ТЕСТ 5: Цепочка взятий простой шашкой
// ============================================================
function testManChainCapture() {
    section('ТЕСТ 5: Цепочка взятий простой шашкой');
    // Белая a1(28), чёрные b2(24) и d4(17).
    // Ожидаемая цепочка: a1 x b2 -> c3 x d4 -> e5
    const board = setupPosition([[28, WHITE_MAN], [24, BLACK_MAN], [17, BLACK_MAN]]);
    const moves = collectMoves(board, WHITE);

    assert(moves.length >= 1, 'цепочка найдена');
    const chain = moves.find(m => m.count === 2);
    assert(chain !== undefined, 'есть цепочка из 2 взятий');
    if (chain) {
        assertEq(chain.from, 28, 'старт a1');
        assertEq(chain.to, 14, 'финиш e5');
        assert(chain.captured.includes(24), 'взята b2');
        assert(chain.captured.includes(17), 'взята d4');
    }
}

// ============================================================
// ТЕСТ 6: Превращение (тихий ход и во время взятия)
// ============================================================
function testPromotion() {
    section('ТЕСТ 6: Превращение в дамку');

    // 6а. Тихий ход с превращением: белая c7(5) -> b8(0) или d8(1).
    let board = setupPosition([[5, WHITE_MAN]]);
    let moves = collectMoves(board, WHITE);
    assertEq(moves.length, 2, '2 хода превращения (b8 и d8)');
    assert(moves.every(m => m.promo), 'оба хода — превращения');

    // 6б. Превращение ВО ВРЕМЯ взятия: белая d6(9) бьёт e7(6) -> f8(2).
    board = setupPosition([[9, WHITE_MAN], [6, BLACK_MAN]]);
    moves = collectMoves(board, WHITE);
    assertEq(moves.length, 1, 'одно взятие с превращением');
    assert(moves[0].capture, 'это взятие');
    assert(moves[0].promo, 'с превращением');
    assertEq(moves[0].to, 2, 'приземление на f8 (дамочный ряд)');
}

// ============================================================
// ТЕСТ 7: Тихие ходы дамки
// ============================================================
function testKingQuietMoves() {
    section('ТЕСТ 7: Тихие ходы дамки');
    const board = setupPosition([[14, WHITE_KING]]);
    const moves = collectMoves(board, WHITE);

    assert(moves.length >= 9, `дамка из центра имеет много ходов (получено ${moves.length})`);
    assert(moves.every(m => !m.capture), 'все ходы тихие');
    assert(moves.every(m => m.from === 14), 'все ходы из e5');
}

// ============================================================
// ТЕСТ 8: Взятие дамки с несколькими клетками приземления
// ============================================================
function testKingCapture() {
    section('ТЕСТ 8: Взятие дамки');
    // Дамка a1(28), чёрная b2(24). Приземление: c3..h8 → 6 вариантов.
    const board = setupPosition([[28, WHITE_KING], [24, BLACK_MAN]]);
    const moves = collectMoves(board, WHITE);

    assertEq(moves.length, 6, '6 вариантов приземления после взятия');
    assert(moves.every(m => m.capture), 'все ходы — взятия');
    assert(moves.every(m => m.count === 1 && m.captured[0] === 24), 'все бьют b2');
}

// ============================================================
// ТЕСТ 9: Цепочка взятий дамки
// ============================================================
function testKingChainCapture() {
    section('ТЕСТ 9: Цепочка взятий дамки');
    // Дамка a1(28), чёрные b2(24) и e5(14).
    const board = setupPosition([[28, WHITE_KING], [24, BLACK_MAN], [14, BLACK_MAN]]);
    const moves = collectMoves(board, WHITE);

    assert(moves.length >= 1, 'взятия дамки найдены');
    const maxCaptured = Math.max(0, ...moves.map(m => m.count));
    assertEq(maxCaptured, 2, 'есть цепочка из 2 взятий дамки');

    // Регрессия из console-games.pdn: после боя g1:e3 дамка обязана выбрать
    // d4, потому что только с него продолжается взятие e5. Посадки c5/b6/a7,
    // искусственно обрывающие серию, незаконны.
    const continuation = setupPosition([
        [31, BLACK_KING], [7, BLACK_MAN], [22, WHITE_MAN], [14, WHITE_MAN],
    ]);
    const forced = collectMoves(continuation, BLACK);
    assertEq(forced.length, 1, 'дамка не может посадкой за e3 прервать доступный бой');
    assertEq(forced[0].from, 31, 'обязательная цепочка начинается на g1');
    assertEq(forced[0].to, 10, 'обязательная цепочка заканчивается на f6');
    assertEq(forced[0].count, 2, 'обязательная цепочка забирает e3 и e5');
}

// ============================================================
// ТЕСТ 10: Позиция без ходов
// ============================================================
function testNoMoves() {
    section('ТЕСТ 10: Позиция без ходов');
    const board = new BitBoard();
    board.clear();
    const moves = collectMoves(board, WHITE);
    assertEq(moves.length, 0, 'на пустой доске ходов нет');
}

// ============================================================
// ТЕСТ 11: Применение и отмена хода (64-бит)
// ============================================================
function testApplyUndoMove() {
    section('ТЕСТ 11: Применение и отмена хода (64-бит)');
    const board = new BitBoard();
    board.initializePosition();
    const snapshot = board.b.slice();

    const list = new MoveList();
    generateAllMoves(board, WHITE, list);
    assert(list.count > 0, 'есть ходы');

    // Применяем первый ход
    applyMove(board, list.lo[0], list.hi[0], WHITE, 1);
    let changed = false;
    for (let i = 0; i < 4; i++) if (board.b[i] !== snapshot[i]) changed = true;
    assert(changed, 'доска изменилась после применения хода');

    // Отменяем
    undoMove(board, 1);
    let restored = true;
    for (let i = 0; i < 4; i++) if (board.b[i] !== snapshot[i]) restored = false;
    assert(restored, 'доска восстановлена после отмены хода');
}

// ============================================================
// ТЕСТ 12: Консистентность make/undo через перфт
// ============================================================
function testMakeUndoConsistency(depth) {
    section(`ТЕСТ 12: Консистентность make/undo (перфт до глубины ${depth})`);
    const board = new BitBoard();
    board.initializePosition();
    const snapshot = board.b.slice();

    perft(board, WHITE, depth);

    let restored = true;
    for (let i = 0; i < 4; i++) if (board.b[i] !== snapshot[i]) restored = false;
    assert(restored, 'доска полностью восстановлена после перфта');
}

// ============================================================
// ТЕСТ 13: Перфт(1) начальной позиции
// ============================================================
function testPerftOne() {
    section('ТЕСТ 13: Регрессионный perft');
    const board = new BitBoard();
    const expected = [0, 7, 49, 302, 1469, 7482, 37986, 190146];
    for (let depth = 1; depth < expected.length; depth++) {
        board.initializePosition();
        assertEq(perft(board, WHITE, depth), expected[depth], `perft(${depth})`);
    }
}

// ============================================================
// ТЕСТ 14: Турецкий удар
// ============================================================
function testTurkishStrike() {
    section('ТЕСТ 14: Турецкий удар');
    // Официальный мотив: a5:e1:g3:e5. После c3, f2, f4
    // дамка не может взять d4: побитая c3 ещё блокирует луч.
    const board = setupPosition([
        [12, BLACK_KING], [21, WHITE_MAN], [26, WHITE_MAN],
        [18, WHITE_MAN], [17, WHITE_MAN],
    ]);
    const moves = collectMoves(board, BLACK);
    assert(moves.some(m => m.to === 14 && m.count === 3),
        'легальная цепочка a5:e1:g3:e5 найдена');
    assert(moves.every(m => m.count <= 3),
        'дамка не проходит сквозь ранее побитую c3');
}

// ============================================================
// ТЕСТ 15: Position — списки, hash, make/undo
// ============================================================
function testPositionConsistency() {
    section('ТЕСТ 15: Консистентность Position');
    const pos = new Position();
    pos.initializePosition();
    const initialKey = pos.getKey();
    const initialKeyHi = pos.getKeyHi();
    const initialBoards = pos.b.slice();
    const list = new MoveList();
    generateAllMoves(pos, pos.sideToMove, list);
    pos.doMove64(list.lo[0], list.hi[0]);
    assert(pos.getKey() !== initialKey, 'hash изменился после хода');
    assertEq(pos.pieceCount[WHITE], 12, 'список белых согласован');
    pos.undoMove();
    assertEq(pos.getKey(), initialKey, 'hash восстановлен');
    assertEq(pos.getKeyHi(), initialKeyHi, 'старшая часть hash восстановлена');
    assert(initialBoards.every((v, i) => pos.b[i] === v), 'битборды восстановлены');

    pos.setPiece(20, NO_PIECE);
    assertEq(pos.pieceCount[WHITE], 11, 'setPiece обновляет pieceCount');
    assertEq(pos.getKey(), pos._computeKeyFromScratch(), 'setPiece обновляет hash');
    assertEq(pos.getKeyHi(), pos._computeKeysFromScratch().hi, 'setPiece обновляет 64-битный hash');

    pos.initializePosition();
    const played = [];
    let seed = 0x12345678;
    for (let ply = 0; ply < 80; ply++) {
        const randomList = new MoveList();
        generateAllMoves(pos, pos.sideToMove, randomList);
        if (randomList.count === 0) break;
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const index = (seed >>> 0) % randomList.count;
        pos.doMove64(randomList.lo[index], randomList.hi[index]);
        played.push(1);
        assert(pos.isConsistent(), `Position согласован после random ply ${ply + 1}`);
    }
    while (played.length) { pos.undoMove(); played.pop(); }
    assert(pos.isConsistent(), 'Position согласован после отмены random playout');

    const searchPos = SearchPosition.from(pos);
    const searchStart = searchPos.b.slice();
    for (let ply = 0; ply < 80; ply++) {
        const randomList = new MoveList();
        generateAllMoves(searchPos, searchPos.sideToMove, randomList);
        if (randomList.count === 0) break;
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        const index = (seed >>> 0) % randomList.count;
        searchPos.doMove64(randomList.lo[index], randomList.hi[index]);
        played.push(1);
        assert(searchPos.isConsistent(), `SearchPosition согласован после ply ${ply + 1}`);
    }
    while (played.length) { searchPos.undoMove(); played.pop(); }
    assert(searchStart.every((value, i) => value === searchPos.b[i]) && searchPos.isConsistent(),
        'SearchPosition полностью восстановлен');
}

function testSearch() {
    section('ТЕСТ 16: Alpha-beta поиск');
    const pos = new Position();
    pos.clear();
    pos.setPiece(21, WHITE_MAN);
    pos.setPiece(16, BLACK_MAN);
    const searcher = new Searcher(1);
    const before = pos.b.slice();
    const keyBefore = pos.getKey();
    const result = searcher.search(pos, 3);
    const decoded = decodeMove64(result.moveLo, result.moveHi);
    assertEq(decoded.from, 21, 'поиск выбрал белую шашку');
    assertEq(decoded.to, 12, 'поиск выбрал обязательное взятие');
    assert(decoded.capture, 'лучший ход — взятие');
    assert(before.every((value, i) => value === pos.b[i]) && keyBefore === pos.getKey(),
        'поиск не изменяет исходную позицию');

    const tt = new TranspositionTable(1);
    tt.store(123, 456, 7, toTT(99995, 5), TT_EXACT, 11, 22);
    const hit = tt.probe(123, 456);
    assert(hit >= 0, 'TT находит 64-битный ключ');
    assertEq(fromTT(tt.value[hit], 5), 99995, 'матовая оценка TT восстановлена');
}

function testNotationAndEngine() {
    section('ТЕСТ 17: Нотация и API движка');
    const source = 'B:Wa3,Kc5:Bb6,Kh8';
    const pos = parsePosition(source);
    const canonical = formatPosition(pos);
    assertEq(formatPosition(parsePosition(canonical)), canonical, 'позиция проходит round-trip');
    assertEq(pos.sideToMove, BLACK, 'корректно разобрана сторона хода');
    assertEq(pos.getKey(), pos._computeKeysFromScratch().lo, 'hash после parsing корректен');

    const engine = new Engine({ hashMb: 1 });
    const legal = engine.legalMoves();
    assert(legal.length === 7, 'Engine возвращает 7 начальных ходов');
    assert(engine.makeMove(legal[0]), 'Engine применяет легальный ход');
    assertEq(engine.position.sideToMove, BLACK, 'после хода сторона сменилась');
    assert(!engine.makeMove('a1-a8'), 'нелегальный ход отклонён');

    engine.setPosition('W:W:Bb8');
    const status = engine.status();
    assert(status.over && status.result === '0-1', 'отсутствие ходов завершает партию');

    engine.setPosition('W:WKc3:BKh6');
    engine.position.reversiblePly = 30;
    const draw = engine.status();
    assert(draw.over && draw.result === '1/2-1/2', '15 ходов только дамками фиксируют ничью');
}

// ============================================================
// ЗАПУСК ВСЕХ ТЕСТОВ
// ============================================================
function runAllTests() {
    const t0 = process.hrtime.bigint();

    testMoveEncoding64();
    testInitialPosition();
    testMandatoryCapture();
    testManBackwardCapture();
    testManChainCapture();
    testPromotion();
    testKingQuietMoves();
    testKingCapture();
    testKingChainCapture();
    testNoMoves();
    testApplyUndoMove();
    testMakeUndoConsistency(4);
    testPerftOne();
    testTurkishStrike();
    testPositionConsistency();
    testSearch();
    testNotationAndEngine();

    const t1 = process.hrtime.bigint();
    const ms = Number(t1 - t0) / 1e6;

    console.log('\n══════════════════════════════════════════');
    console.log(`  ИТОГО ТЕСТОВ: пройдено ${testsPassed}, провалено ${testsFailed}`);
    console.log(`  Время: ${ms.toFixed(1)} мс`);
    console.log('══════════════════════════════════════════');
    if (testsFailed === 0) console.log('  🎉 ВСЕ ТЕСТЫ ГЕНЕРАТОРА ПРОЙДЕНЫ!');
    else console.log('  ⚠️  Есть провалы — смотрите вывод выше.');
    return testsFailed === 0;
}

// ============================================================
// БЕНЧМАРК ПЕРФТА
// ============================================================
function benchmark(maxDepth, runs = 3) {
    console.log('\n╔══════════════════════════════════════════════════╗');
    console.log(`║  БЕНЧМАРК: перфт до глубины ${maxDepth}                     ║`);
    console.log('╚══════════════════════════════════════════════════╝');
    console.log('\n  Глубина | Узлы          | Время (мс)  | Узлов/сек');
    console.log('  --------┼───────────────┼─────────────┼────────────────');

    const board = new BitBoard();
    board.initializePosition();
    perft(board, WHITE, Math.min(maxDepth, 7)); // разогрев JIT
    for (let d = 1; d <= maxDepth; d++) {
        const timings = [];
        let nodes = 0;
        for (let run = 0; run < runs; run++) {
            board.initializePosition();
            const t0 = process.hrtime.bigint();
            nodes = perft(board, WHITE, d);
            const t1 = process.hrtime.bigint();
            timings.push(Number(t1 - t0) / 1e6);
        }
        timings.sort((a, b) => a - b);
        const ms = timings[timings.length >> 1];
        const nps = ms > 0 ? Math.round(nodes / ms * 1000) : 0;
        console.log(`  ${String(d).padStart(7)} | ${String(nodes).padStart(13)} | ${ms.toFixed(1).padStart(11)} | ${nps.toLocaleString()}`);
    }
}

function searchBenchmark(depth = 12, runs = 3) {
    const cases = [
        ['start', null],
        ['capture', 'W:Wc3,e3:Bb4,f4'],
        ['kings', 'W:WKc3,Kg3:BKa7,Ke7'],
    ];
    console.log(`\nSEARCH BENCH depth ${depth}, median of ${runs}`);
    for (const [name, fen] of cases) {
        const times = [], nodes = [];
        let signature = '';
        const searcher = new Searcher(32);
        let warm = fen ? parsePosition(fen) : new Position();
        if (!fen) warm.initializePosition();
        searcher.search(warm, { depth: Math.min(depth, 8) });
        for (let run = 0; run < runs; run++) {
            searcher.clear();
            const pos = fen ? parsePosition(fen) : new Position();
            if (!fen) pos.initializePosition();
            const t0 = performance.now();
            const result = searcher.search(pos, { depth });
            times.push(performance.now() - t0);
            nodes.push(result.nodes);
            signature = `${move64ToString(result.moveLo, result.moveHi)} score ${result.score}`;
        }
        times.sort((a, b) => a - b); nodes.sort((a, b) => a - b);
        const ms = times[times.length >> 1], count = nodes[nodes.length >> 1];
        console.log(`  ${name.padEnd(8)} ${signature.padEnd(24)} nodes ${String(count).padStart(9)} time ${ms.toFixed(1).padStart(7)} nps ${Math.round(count * 1000 / ms)}`);
    }
}

// ============================================================
// ЗАПУСК ПЕРФТА
// ============================================================
function runPerft(depth, divide) {
    const board = new BitBoard();
    board.initializePosition();
    console.log(`\nПерфт на глубине ${depth}${divide ? ' (divide)' : ''}:`);

    const t0 = process.hrtime.bigint();
    let total;
    if (divide) {
        const list = new MoveList();
        generateAllMoves(board, WHITE, list);
        total = 0;
        for (let i = 0; i < list.count; i++) {
            applyMove(board, list.lo[i], list.hi[i], WHITE, depth);
            const n = depth <= 1 ? 1 : perft(board, oppositeColor(WHITE), depth - 1);
            undoMove(board, depth);
            console.log(`  ${move64ToString(list.lo[i], list.hi[i]).padEnd(30)} : ${n}`);
            total += n;
        }
        console.log('  ' + '─'.repeat(40));
    } else {
        total = perft(board, WHITE, depth);
    }
    const t1 = process.hrtime.bigint();
    const ms = Number(t1 - t0) / 1e6;
    const nps = ms > 0 ? Math.round(total / ms * 1000) : 0;
    console.log(`  Всего узлов: ${total}`);
    console.log(`  Время: ${ms.toFixed(1)} мс  (${nps.toLocaleString()} узлов/сек)`);

    if (depth === 10) {
        const expected = 22450647;
        console.log(`\n  Регрессионный perft(10): ${expected}`);
        console.log(`  Получено:         ${total}`);
        console.log(`  Совпадение: ${total === expected ? '✅ ДА' : '❌ НЕТ'}`);
    }
}

// ============================================================
// ТОЧКА ВХОДА
// ============================================================
function printUsage() {
    console.log('Использование:');
    console.log('  node main.js                        — все тесты + бенчмарк');
    console.log('  node main.js test                   — только тесты генератора');
    console.log('  node main.js bench [глубина]        — бенчмарк перфта');
    console.log('  node main.js perft <глубина>        — перфт на любой глубине');
    console.log('  node main.js perft <глубина> divide — перфт с разбивкой');
    console.log('  node main.js search <глубина> [мс]   — alpha-beta поиск');
    console.log('  node main.js searchbench [depth] [runs] — benchmark поиска');
}

function main() {
    const args = process.argv.slice(2);
    const cmd = (args[0] || 'all').toLowerCase();

    switch (cmd) {
        case 'test':
            runAllTests();
            break;
        case 'bench': {
            const depth = parseInt(args[1], 10) || 8;
            const runs = Math.max(1, parseInt(args[2], 10) || 3);
            benchmark(depth, runs);
            break;
        }
        case 'perft': {
            const depth = parseInt(args[1], 10);
            if (!depth || depth < 1) {
                console.log('Использование: node main.js perft <глубина>');
                break;
            }
            runPerft(depth, args[2] === 'divide');
            break;
        }
        case 'search': {
            const depth = Math.max(1, parseInt(args[1], 10) || 8);
            const timeMs = parseInt(args[2], 10) || Infinity;
            const pos = new Position();
            pos.initializePosition();
            const searcher = new Searcher(16);
            const t0 = performance.now();
            const result = searcher.search(pos, { depth, timeMs });
            const elapsed = performance.now() - t0;
            console.log(`bestmove ${move64ToString(result.moveLo, result.moveHi)}`);
            console.log(`depth ${result.depth} score ${result.score} nodes ${result.nodes} time ${elapsed.toFixed(1)} nps ${Math.round(result.nodes / elapsed * 1000)} hashfull ${result.hashfull || 0}`);
            break;
        }
        case 'searchbench': {
            searchBenchmark(Math.max(1, parseInt(args[1], 10) || 12), Math.max(1, parseInt(args[2], 10) || 3));
            break;
        }
        case 'all':
        default: {
            if (cmd !== 'all') { printUsage(); break; }
            const ok = runAllTests();
            if (ok) benchmark(6);
            break;
        }
    }
}

main();
