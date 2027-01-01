#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { Engine } = require('./engine.js');
const { MoveList, generateAllMoves, decodeMove64 } = require('./movegen.js');
const { formatPdnMove } = require('./notation.js');
const { WHITE, BLACK, SQUARE_NAMES } = require('./types.js');
const { loadRuntimeGates } = require('./release-gates.js');

const FINISHED_RESULTS = new Set(['1-0', '0-1', '1/2-1/2']);
const DRAW_ACCEPT_SCORE = 40;

function parseArgs(argv) {
    const options = { gamesFile: 'data/pdn/console-games.pdn', noBook: false };
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index];
        if (argument === '--color') options.color = argv[++index];
        else if (argument === '--depth') options.depth = Number(argv[++index]);
        else if (argument === '--time-ms') options.timeMs = Number(argv[++index]);
        else if (argument === '--games') options.gamesFile = argv[++index];
        else if (argument === '--name') options.humanName = argv[++index];
        else if (argument === '--hash') options.hashMb = Number(argv[++index]);
        else if (argument === '--tablebase') options.tablebaseFile = argv[++index];
        else if (argument === '--tablebase-cache-mb') options.tablebaseCacheMb = Number(argv[++index]);
        else if (argument === '--no-tablebase') options.noTablebase = true;
        else if (argument === '--no-book') options.noBook = true;
        else if (argument === '--help' || argument === '-h') options.help = true;
        else throw new Error(`Неизвестный параметр: ${argument}`);
    }
    if (options.depth != null && options.timeMs != null)
        throw new Error('Укажите только --depth или только --time-ms');
    if (options.depth != null && (!Number.isInteger(options.depth) || options.depth < 1 || options.depth > 64))
        throw new Error('Глубина должна быть целым числом от 1 до 64');
    if (options.timeMs != null && (!Number.isFinite(options.timeMs) || options.timeMs < 10))
        throw new Error('Время на ход должно быть не меньше 10 мс');
    if (options.hashMb != null && (!Number.isInteger(options.hashMb) || options.hashMb < 1 || options.hashMb > 1024))
        throw new Error('Hash должен быть целым числом от 1 до 1024 MiB');
    if (options.tablebaseFile && options.noTablebase)
        throw new Error('Параметры --tablebase и --no-tablebase несовместимы');
    if (options.tablebaseCacheMb != null && (!Number.isInteger(options.tablebaseCacheMb)
        || options.tablebaseCacheMb < 8 || options.tablebaseCacheMb > 16384))
        throw new Error('Кэш базы должен быть целым числом от 8 до 16384 MiB');
    return options;
}

function parseColor(value) {
    const normalized = String(value || '').trim().toLowerCase();
    if (['w', 'white', 'б', 'белые', 'белый'].includes(normalized)) return WHITE;
    if (['b', 'black', 'ч', 'чёрные', 'черные', 'чёрный', 'черный'].includes(normalized)) return BLACK;
    return null;
}

function resolveConsoleMove(pos, input, list = new MoveList()) {
    const text = String(input || '').trim().toLowerCase().replace(/\s+/g, '');
    generateAllMoves(pos, pos.sideToMove, list);
    let fromFile = '', destination = '';
    const short = /^([a-h])[-x:]?([a-h][1-8])$/.exec(text);
    if (short) {
        fromFile = short[1]; destination = short[2];
    } else if (!/^[a-h][1-8](?:(?:[-x:]?)[a-h][1-8])+$/.test(text)) return null;

    const coordinates = text.match(/[a-h][1-8]/g) || [];
    const candidates = [];
    for (let index = 0; index < list.count; index++) {
        const move = decodeMove64(list.lo[index], list.hi[index]);
        const from = SQUARE_NAMES[move.from], to = SQUARE_NAMES[move.to];
        if (short ? from[0] === fromFile && to === destination
            : from === coordinates[0] && to === coordinates[coordinates.length - 1])
            candidates.push(index);
    }
    if (!short && coordinates.length > 2) {
        const wanted = text.replace(/x/g, ':');
        const exact = candidates.filter(index => formatPdnMove(pos, list.lo[index], list.hi[index]) === wanted);
        if (exact.length === 1) candidates.splice(0, candidates.length, exact[0]);
        else return null;
    }
    if (candidates.length !== 1) return null;
    const index = candidates[0];
    return { lo: list.lo[index], hi: list.hi[index], pdn: formatPdnMove(pos, list.lo[index], list.hi[index]) };
}

function wrapMovetext(moves, result, width = 100) {
    const tokens = [];
    for (let ply = 0; ply < moves.length; ply++) {
        if ((ply & 1) === 0) tokens.push(`${(ply >> 1) + 1}.`);
        const record = typeof moves[ply] === 'string' ? { pdn: moves[ply] } : moves[ply];
        tokens.push(record.pdn || record.move);
        if (record.comment) tokens.push(`{${sanitizePdnComment(record.comment)}}`);
    }
    tokens.push(result);
    const lines = [];
    let line = '';
    for (const token of tokens) {
        if (line && line.length + token.length + 1 > width) { lines.push(line); line = token; }
        else line += (line ? ' ' : '') + token;
    }
    if (line) lines.push(line);
    return lines.join('\n');
}

function sanitizePdnComment(value) {
    return String(value || '').replace(/[{}]/g, match => match === '{' ? '(' : ')')
        .replace(/[\r\n]+/g, ' ').trim();
}

function signed(value) {
    if (!Number.isFinite(value)) return 'na';
    const rounded = Math.round(value);
    return rounded > 0 ? `+${rounded}` : String(rounded);
}

function searchAnnotation(result, side, legalMoves = 0) {
    const scoreStm = Number(result.score) || 0;
    const evalWhite = side === WHITE ? scoreStm : -scoreStm;
    const source = result.book ? 'book' : result.forced ? 'forced'
        : result.tbHits > 0 && result.tbHits === result.nodes ? 'tablebase' : 'search';
    const fields = [`[%source ${source}]`, `[%evalWhite ${signed(evalWhite)}]`,
        `[%scoreStm ${signed(scoreStm)}]`, `[%depth ${result.depth || 0}]`,
        `[%timeMs ${Math.round(result.timeMs || 0)}]`, `[%nodes ${result.nodes || 0}]`,
        `[%qnodes ${result.qnodes || 0}]`, `[%nps ${result.nps || 0}]`,
        `[%legal ${legalMoves || result.legalMoves || 0}]`, `[%ttHits ${result.ttHits || 0}]`,
        `[%tbHits ${result.tbHits || 0}]`, `[%cutoffs ${result.cutoffs || 0}]`,
        `[%hashfull ${result.hashfull || 0}]`];
    if (result.bookGames) fields.push(`[%bookGames ${result.bookGames}]`);
    if (result.pvText?.length) fields.push(`[%pv ${result.pvText.join(' ')}]`);
    return fields.join(' ');
}

function humanAnnotation(engine, elapsedMs, legalMoves) {
    const scoreStm = engine.evaluate();
    const evalWhite = engine.position.sideToMove === WHITE ? scoreStm : -scoreStm;
    return [`[%source human]`, `[%evalWhite ${signed(evalWhite)}]`, `[%scoreStm ${signed(scoreStm)}]`,
        `[%depth 0]`, `[%timeMs ${Math.round(elapsedMs)}]`, `[%nodes 0]`, `[%qnodes 0]`,
        `[%nps 0]`, `[%legal ${legalMoves}]`, `[%note static-after-move]`].join(' ');
}

function escapeTag(value) { return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"'); }

function serializePdnGame(game) {
    if (!FINISHED_RESULTS.has(game.result)) throw new Error('Незавершённая партия не сохраняется');
    const now = game.date instanceof Date ? game.date : new Date(game.date || Date.now());
    const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
        .map((part, index) => index ? String(part).padStart(2, '0') : String(part)).join('.');
    const tags = {
        Event: 'Console game', Site: 'Local', Date: date, Round: '1',
        White: game.white || 'Human', Black: game.black || 'JS Russian Draughts',
        Result: game.result, GameType: '25,W,8,8,A0,0', PlyCount: game.moves.length,
        Termination: 'normal', EndReason: game.reason || 'completed',
        EngineControl: game.control || '',
        EngineAnnotations: 'v1; evalWhite=white-pov; scoreStm=side-to-move-pov',
    };
    return Object.entries(tags).filter(([, value]) => value !== '')
        .map(([name, value]) => `[${name} "${escapeTag(value)}"]`).join('\n')
        + `\n\n${wrapMovetext(game.moves, game.result)}\n\n`;
}

function appendPdnGame(filename, game) {
    const resolved = path.resolve(filename);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.appendFileSync(resolved, serializePdnGame(game), 'utf8');
    return resolved;
}

function shouldAcceptDraw(score, threshold = DRAW_ACCEPT_SCORE) {
    // Score is from the human side-to-move perspective. Accept unless the
    // engine sees an advantage for itself greater than the threshold.
    return score >= -Math.abs(threshold);
}

function searchOptions(control) {
    return control.mode === 'depth' ? { depth: control.depth }
        : { depth: 64, timeMs: control.timeMs };
}

async function chooseSettings(rl, options, write) {
    let humanColor;
    if (options.color != null) {
        humanColor = parseColor(options.color);
        if (humanColor == null) throw new Error(`Неизвестный цвет: ${options.color}`);
    } else while (humanColor == null) {
        humanColor = parseColor(await rl.question('Выберите цвет [белые/чёрные]: '));
        if (humanColor == null) write('Введите «белые» или «чёрные».\n');
    }

    if (options.depth != null) return { humanColor, control: { mode: 'depth', depth: options.depth } };
    if (options.timeMs != null) return { humanColor, control: { mode: 'time', timeMs: options.timeMs } };
    let mode = '';
    while (!['depth', 'time'].includes(mode)) {
        const answer = (await rl.question('Контроль движка [глубина/время]: ')).trim().toLowerCase();
        if (['depth', 'd', 'глубина', 'г'].includes(answer)) mode = 'depth';
        else if (['time', 't', 'время', 'в'].includes(answer)) mode = 'time';
        else write('Введите «глубина» или «время».\n');
    }
    if (mode === 'depth') {
        let depth = 0;
        while (!Number.isInteger(depth) || depth < 1 || depth > 64)
            depth = Number(await rl.question('Глубина поиска [1–64]: '));
        return { humanColor, control: { mode, depth } };
    }
    let seconds = 0;
    while (!Number.isFinite(seconds) || seconds < 0.01)
        seconds = Number((await rl.question('Время на ход в секундах: ')).replace(',', '.'));
    return { humanColor, control: { mode, timeMs: Math.round(seconds * 1000) } };
}

function resultAfterResignation(humanColor) { return humanColor === WHITE ? '0-1' : '1-0'; }
function controlText(control) { return control.mode === 'depth' ? `depth ${control.depth}` : `movetime ${control.timeMs} ms`; }
function sideName(side) { return side === WHITE ? 'белые' : 'чёрные'; }

function tablebaseCoverage(filename, fallback = 0) {
    if (!filename || /^https?:\/\//i.test(filename)) return fallback;
    try {
        const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
        return data.format === 'js-russian-draughts-tablebase-set-v2'
            && Number.isInteger(data.maxPieces) ? data.maxPieces : fallback;
    } catch (_) { return fallback; }
}

function selectGameTablebase(options, gates, baseDir = __dirname) {
    if (options.noTablebase || options.autoTablebase === false) return null;
    if (options.tablebaseFile) {
        const file = /^https?:\/\//i.test(options.tablebaseFile)
            ? options.tablebaseFile : path.resolve(options.tablebaseFile);
        return { file, maxPieces: tablebaseCoverage(file, 0), explicit: true };
    }
    const candidates = [];
    const add = (file, fallback = 0) => {
        if (!file || !/^https?:\/\//i.test(file) && !fs.existsSync(file)) return;
        candidates.push({ file, maxPieces: tablebaseCoverage(file, fallback), explicit: false });
    };
    const addGate = gate => {
        if (!gate?.enabled || !gate.file) return;
        const file = /^https?:\/\//i.test(gate.file) || path.isAbsolute(gate.file)
            ? gate.file : path.join(baseDir, gate.file);
        add(file, gate.maxPieces || 0);
    };
    addGate(gates.tablebase);
    // Source builds keep the independently verified large gate separate from
    // the normal release gate. A raw builder catalog is never auto-enabled.
    try {
        const large = JSON.parse(fs.readFileSync(path.join(baseDir, 'release-gates.large.json'), 'utf8'));
        addGate(large.tablebase);
    } catch (_) {}
    add(path.join(baseDir, 'assets', 'tablebases.json'), gates.tablebase?.maxPieces || 0);
    candidates.sort((a, b) => b.maxPieces - a.maxPieces);
    return candidates[0] || null;
}

async function loadGameTablebase(engine, selected, options = {}) {
    if (!selected) { if (options.noTablebase) engine.clearTablebase(); return null; }
    const loadOptions = { mode: 'auto', memoryMb: 64,
        cacheMb: options.tablebaseCacheMb || 256,
        maxPieces: selected.maxPieces || undefined,
        cacheDir: path.resolve(options.tablebaseCacheDir || '.tablebase-cache') };
    if (/^https?:\/\//i.test(selected.file)) await engine.loadTablebaseAsync(selected.file, loadOptions);
    else engine.loadTablebase(selected.file, loadOptions);
    return { file: engine.tablebaseFile, maxPieces: engine.tablebase?.maxPieces || selected.maxPieces || 0 };
}

async function findEngineMove(engine, control, gates, useBook = true, playForcedInstantly = true) {
    const legal = new MoveList();
    generateAllMoves(engine.position, engine.position.sideToMove, legal);
    if (playForcedInstantly && legal.count === 1) {
        const tablebase = engine.tablebase?.probeScore?.(engine.position, 0) || null;
        return { moveLo: legal.lo[0], moveHi: legal.hi[0],
            score: tablebase?.score ?? engine.evaluate?.() ?? 0, depth: 0, nodes: 0, qnodes: 0,
            tbHits: tablebase ? 1 : 0, nps: 0, timeMs: 0,
            legalMoves: 1, forced: true };
    }
    const options = { ...searchOptions(control), useBook };
    const result = gates.threads.enabled && engine.threads > 1
        ? engine.searchParallel({ ...options, threads: engine.threads, mode: gates.threads.mode })
        : engine.search(options);
    return { ...result, legalMoves: legal.count };
}

async function runConsoleGame(options = {}) {
    const input = options.input || process.stdin, output = options.output || process.stdout;
    const write = text => output.write(text);
    const rl = options.readline || readline.createInterface({ input, output, terminal: Boolean(input.isTTY) });
    const ownReadline = !options.readline;
    const gates = options.gates || loadRuntimeGates();
    // The console selects the widest ready set itself instead of letting the
    // default (usually the small release gate) allocate an inferior base first.
    const engine = options.engine || new Engine({ hashMb: options.hashMb || 64,
        tablebase: false, book: false });
    const ownEngine = !options.engine;
    let completed = null;
    try {
        const configured = await chooseSettings(rl, options, write);
        const humanColor = configured.humanColor, control = configured.control;
        const humanName = options.humanName || 'Human', engineName = 'JS Russian Draughts';
        const resolveAsset = file => path.isAbsolute(file) ? file : path.join(__dirname, file);
        const selectedTablebase = selectGameTablebase(options, gates);
        const loadedTablebase = await loadGameTablebase(engine, selectedTablebase, options);
        if (loadedTablebase) write(`Базы окончаний: 1–${loadedTablebase.maxPieces} (${loadedTablebase.file}).\n`);
        else write('Базы окончаний отключены.\n');
        if (options.noBook) engine.clearBook();
        else if (gates.book.enabled && gates.book.file) engine.loadBook(resolveAsset(gates.book.file));
        // EvalFile may contain either NNUE or a tuned classical evaluator.
        // Engine.loadEval() dispatches by the model format; forcing loadNnue()
        // made console play crash as soon as a classical model passed the gate.
        if (gates.eval.enabled && gates.eval.file) engine.loadEval(resolveAsset(gates.eval.file));
        if (gates.threads.enabled) engine.threads = Math.max(1, gates.threads.default | 0);
        engine.newGame();
        const moves = [];
        write(`\nВы играете за ${sideName(humanColor)}. Контроль: ${controlText(control)}.\n`);
        write('Ходы: c3-d4, c3d4, cd4; взятия: e5:c3 или e5xc3.\n');
        write('Команды: «сдаюсь», «ничья», «выход». Выход прерывает партию без сохранения.\n');

        while (true) {
            const status = engine.status('local');
            if (status.over) { completed = { result: status.result, reason: status.reason }; break; }
            write(engine.position.pretty());
            write(`Ход: ${sideName(engine.position.sideToMove)}\n`);
            if (engine.position.sideToMove === humanColor) {
                let answer;
                const inputStarted = performance.now();
                try { answer = (await rl.question('Ваш ход: ')).trim(); }
                catch (_) { answer = 'выход'; }
                const inputElapsed = performance.now() - inputStarted;
                const command = answer.toLowerCase().replace(/ё/g, 'е');
                if (['выход', 'exit', 'quit', 'q'].includes(command)) {
                    write('Партия прервана и не сохранена.\n');
                    return { saved: false, aborted: true, moves };
                }
                if (['сдаюсь', 'сдаться', 'resign'].includes(command)) {
                    completed = { result: resultAfterResignation(humanColor), reason: 'resignation' };
                    break;
                }
                if (['ничья', 'draw'].includes(command)) {
                    write('Движок рассматривает предложение ничьей...\n');
                    const opinion = await findEngineMove(engine, control, gates, false, false);
                    if (shouldAcceptDraw(opinion.score)) {
                        write(`Предложение принято (оценка ${opinion.score}).\n`);
                        completed = { result: '1/2-1/2', reason: 'draw agreement' };
                        break;
                    }
                    write(`Предложение отклонено (оценка ${opinion.score}). Сделайте ход.\n`);
                    continue;
                }
                const move = resolveConsoleMove(engine.position, answer);
                if (!move) {
                    write(`Недопустимый или неоднозначный ход. Возможные ходы: ${engine.legalMoves().join(' ')}\n`);
                    continue;
                }
                const legalMoves = engine.legalMoves().length;
                engine.position.doMove64(move.lo, move.hi);
                moves.push({ pdn: move.pdn, comment: humanAnnotation(engine, inputElapsed, legalMoves) });
                write(`Вы сыграли: ${move.pdn}\n`);
            } else {
                write('Движок думает...\n');
                const result = await findEngineMove(engine, control, gates);
                if (!(result.moveLo || result.moveHi)) throw new Error('Поиск не вернул ход в незавершённой позиции');
                const pdn = formatPdnMove(engine.position, result.moveLo, result.moveHi);
                moves.push({ pdn, comment: searchAnnotation(result, engine.position.sideToMove,
                    result.legalMoves) });
                engine.position.doMove64(result.moveLo, result.moveHi);
                if (result.forced) write(`Движок сыграл: ${pdn} (единственный обязательный ход, без поиска).\n`);
                else {
                    const evalWhite = engine.position.sideToMove === BLACK ? result.score : -result.score;
                    write(`Движок сыграл: ${pdn}  depth ${result.depth}, score(stm) ${result.score}, `
                        + `eval(white) ${evalWhite}, nodes ${result.nodes}, time ${Math.round(result.timeMs)} ms\n`);
                }
            }
        }

        write(engine.position.pretty());
        write(`Партия окончена: ${completed.result} (${completed.reason}).\n`);
        const game = { moves, result: completed.result, reason: completed.reason,
            white: humanColor === WHITE ? humanName : engineName,
            black: humanColor === BLACK ? humanName : engineName,
            control: controlText(control), date: options.date || new Date() };
        const savedTo = appendPdnGame(options.gamesFile || 'data/pdn/console-games.pdn', game);
        write(`Партия сохранена в ${savedTo}\n`);
        return { saved: true, file: savedTo, ...game };
    } finally {
        if (ownReadline) rl.close();
        if (ownEngine) await engine.close();
    }
}

function printHelp(output = process.stdout) {
    output.write('Использование: npm run play -- [--color white|black] [--depth N | --time-ms N]\n');
    output.write('  --games FILE   общий PDN-файл (по умолчанию data/pdn/console-games.pdn)\n');
    output.write('  --name NAME    имя игрока в PDN\n');
    output.write('  --no-book      не использовать дебютную книгу\n');
    output.write('  --hash MIB     размер transposition table\n');
    output.write('  --tablebase FILE       явно выбрать локальный каталог или URL баз\n');
    output.write('  --tablebase-cache-mb N размер страничного кэша баз\n');
    output.write('  --no-tablebase         отключить базы окончаний\n');
}

async function main(argv = process.argv.slice(2)) {
    const options = parseArgs(argv);
    if (options.help) { printHelp(); return; }
    await runConsoleGame(options);
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { FINISHED_RESULTS, DRAW_ACCEPT_SCORE, parseArgs, parseColor,
    resolveConsoleMove, wrapMovetext, serializePdnGame, appendPdnGame,
    sanitizePdnComment, searchAnnotation, humanAnnotation,
    shouldAcceptDraw, searchOptions, resultAfterResignation, tablebaseCoverage,
    selectGameTablebase, loadGameTablebase, findEngineMove, runConsoleGame, main };
