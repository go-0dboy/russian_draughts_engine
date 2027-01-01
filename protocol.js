'use strict';

const readline = require('node:readline');
const path = require('node:path');
const { Engine } = require('./engine.js');
const { move64ToString } = require('./movegen.js');
const { parseHubArgs, formatHubMove, setHubPosition } = require('./hub-protocol.js');
const { loadRuntimeGates } = require('./release-gates.js');

const engine = new Engine();
const gates = loadRuntimeGates();
const tablebaseOptions = { cacheDir: path.join(process.cwd(), '.tablebase-cache'),
    cacheMb: 64, maxPieces: gates.tablebase?.maxPieces || 32 };
const rl = readline.createInterface({ input: process.stdin, terminal: false });
let hubMode = false;
let hubLevel = { depth: 64, time: null, inc: 0, moveTime: null };

function send(text) { process.stdout.write(text + '\n'); }

function resolveConfigured(file) { return path.isAbsolute(file) ? file : path.join(__dirname, file); }
if (gates.threads.enabled) engine.threads = Math.max(1, gates.threads.default | 0);

async function handle(line) {
    const tokens = line.trim().split(/\s+/);
    const command = (tokens.shift() || '').toLowerCase();
    try {
        if (command === 'hub') {
            hubMode = true;
            send(`id name="JS Russian Draughts" version=${require('./package.json').version} author="OpenAI + project author"`);
            send('param name=variant value=russian type=enum values="russian"');
            send('param name=hash value=32 type=int min=1 max=1024');
            send('wait');
        } else if (command === 'uci') {
            send('id name JS Russian Draughts');
            send('id author OpenAI + project author');
            send('option name Hash type spin default 32 min 1 max 1024');
            if (gates.book.enabled) send(`option name BookFile type string default ${gates.book.file}`);
            if (gates.eval.enabled) send(`option name EvalFile type string default ${gates.eval.file}`);
            if (gates.tablebase?.enabled) {
                send(`option name TablebaseFile type string default ${gates.tablebase.file}`);
                send(`option name TablebaseCache type string default ${tablebaseOptions.cacheDir}`);
                send('option name TablebaseCacheMB type spin default 64 min 8 max 16384');
                send(`option name TablebaseMaxPieces type spin default ${tablebaseOptions.maxPieces} min 1 max 32`);
            }
            if (gates.threads.enabled) send(`option name Threads type spin default ${gates.threads.default} min 1 max ${gates.threads.max}`);
            send('uciok');
        } else if (command === 'set-param' && hubMode) {
            const args = parseHubArgs(tokens.join(' '));
            if (args.name === 'variant' && args.value !== 'russian')
                throw new Error(`unsupported Hub variant: ${args.value}`);
            if (args.name === 'hash') engine.setHashSize(Number(args.value));
            else if (!['variant', 'initial-time'].includes(args.name))
                throw new Error(`unknown Hub parameter: ${args.name}`);
        } else if (command === 'init' && hubMode) {
            engine.newGame(); send('ready');
        } else if (command === 'ping' && hubMode) send('pong');
        else if (command === 'pos' && hubMode) {
            const args = parseHubArgs(tokens.join(' '));
            setHubPosition(engine, args.pos, args.moves || '');
        } else if (command === 'level' && hubMode) {
            const args = parseHubArgs(tokens.join(' '));
            hubLevel = { depth: args.depth ? Number(args.depth) : 64,
                time: args.time == null ? null : Number(args.time),
                inc: args.inc == null ? 0 : Number(args.inc),
                moveTime: args['move-time'] == null ? null : Number(args['move-time']) };
        } else if (command === 'go' && hubMode) {
            const timeMs = hubLevel.moveTime != null ? hubLevel.moveTime * 1000
                : hubLevel.time != null ? engine.allocateTime(hubLevel.time * 1000, hubLevel.inc * 1000)
                : Infinity;
            const result = engine.search({ depth: hubLevel.depth, timeMs, onInfo: info => {
                const pv = info.pv.map(move => formatHubMove(move.lo, move.hi)).join(' ');
                send(`info depth=${info.depth} score=${(info.score / 100).toFixed(2)} nodes=${info.nodes} time=${(info.timeMs / 1000).toFixed(3)} nps=${(info.nps / 1000000).toFixed(3)} pv="${pv}"`);
            }});
            send(`done move=${formatHubMove(result.moveLo, result.moveHi)}`);
        } else if (command === 'isready') send('readyok');
        else if (command === 'ucinewgame' || command === 'newgame') engine.newGame();
        else if (command === 'setoption') {
            const name = tokens.indexOf('name'), value = tokens.indexOf('value');
            const optionName = name >= 0 ? tokens.slice(name + 1, value >= 0 ? value : tokens.length).join(' ').toLowerCase() : '';
            const optionValue = value >= 0 ? tokens.slice(value + 1).join(' ') : '';
            if (optionName === 'hash') engine.setHashSize(Number(optionValue));
            else if (optionName === 'bookfile' && gates.book.enabled) engine.loadBook(resolveConfigured(optionValue));
            else if (optionName === 'evalfile' && gates.eval.enabled) engine.loadEval(resolveConfigured(optionValue));
            else if (optionName === 'tablebasefile' && gates.tablebase?.enabled) {
                if (/^https?:\/\//i.test(optionValue)) await engine.loadTablebaseAsync(optionValue, tablebaseOptions);
                else engine.loadTablebase(resolveConfigured(optionValue), tablebaseOptions);
            }
            else if (optionName === 'tablebasecache' && gates.tablebase?.enabled)
                tablebaseOptions.cacheDir = path.resolve(optionValue);
            else if (optionName === 'tablebasecachemb' && gates.tablebase?.enabled)
                tablebaseOptions.cacheMb = Math.max(8, Math.min(16384, Number(optionValue) | 0));
            else if (optionName === 'tablebasemaxpieces' && gates.tablebase?.enabled)
                tablebaseOptions.maxPieces = Math.max(1, Math.min(32, Number(optionValue) | 0));
            else if (optionName === 'threads' && gates.threads.enabled)
                engine.threads = Math.max(1, Math.min(gates.threads.max, Number(optionValue) | 0));
            else throw new Error(`option is unavailable or unknown: ${optionName}`);
        } else if (command === 'position') {
            const movesAt = tokens.indexOf('moves');
            const positionTokens = movesAt < 0 ? tokens : tokens.slice(0, movesAt);
            const moves = movesAt < 0 ? [] : tokens.slice(movesAt + 1);
            if (positionTokens[0] === 'startpos') engine.setPosition('startpos', moves);
            else if (positionTokens[0] === 'fen') engine.setPosition(positionTokens.slice(1).join(''), moves);
            else throw new Error('position startpos [moves ...] | position fen <position> [moves ...]');
        } else if (command === 'move') {
            if (!engine.makeMove(tokens[0])) send('error illegal or ambiguous move');
        } else if (command === 'go') {
            const depthAt = tokens.indexOf('depth'), timeAt = tokens.indexOf('movetime');
            const depth = depthAt >= 0 ? Number(tokens[depthAt + 1]) : 64;
            const sidePrefix = engine.position.sideToMove === 0 ? 'w' : 'b';
            const clockAt = tokens.indexOf(sidePrefix + 'time'), incAt = tokens.indexOf(sidePrefix + 'inc');
            const timeMs = timeAt >= 0 ? Number(tokens[timeAt + 1])
                : clockAt >= 0 ? engine.allocateTime(Number(tokens[clockAt + 1]), incAt >= 0 ? Number(tokens[incAt + 1]) : 0)
                : Infinity;
            const searchOptions = { depth, timeMs, onInfo: info => {
                const pv = info.pv.map(m => move64ToString(m.lo, m.hi)).join(' ');
                send(`info depth ${info.depth} score cp ${info.score} nodes ${info.nodes} nps ${info.nps} hashfull ${info.hashfull} tbhits ${info.tbHits || 0} time ${Math.round(info.timeMs)} pv ${pv}`);
            }};
            const result = gates.threads.enabled && engine.threads > 1
                ? await engine.searchParallel({ ...searchOptions, threads: engine.threads, mode: gates.threads.mode })
                : engine.search(searchOptions);
            if (!result.pv?.length)
                send(`info depth ${result.depth} score cp ${result.score} nodes ${result.nodes} nps ${result.nps} time ${Math.round(result.timeMs)}`);
            send(`bestmove ${result.bestMove}`);
        } else if (command === 'legal') send(engine.legalMoves().join(' '));
        else if (command === 'd') { send(engine.position.pretty()); send(`position ${engine.fen()}`); send(`eval ${engine.evaluate()}`); }
        else if (command === 'status') send(JSON.stringify(engine.status()));
        else if (command === 'quit' || command === 'exit') { await engine.close(); rl.close(); }
        else if (command) send(`error unknown command: ${command}`);
    } catch (error) { send(`error ${error.message}`); }
}

let queue = Promise.resolve();
rl.on('line', line => { queue = queue.then(() => handle(line)).catch(error => send(`error ${error.message}`)); });
