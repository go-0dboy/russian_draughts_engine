#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { Position } = require('./position.js');
const { MoveList, generateAllMoves } = require('./movegen.js');
const { WHITE } = require('./types.js');
const { NAME_TO_SQUARE, parsePosition, formatPosition, formatPdnMove } = require('./notation.js');

const DEFAULT_CONFIG = path.join(__dirname, 'config', 'lidraughts.json');
const TERMINAL = new Set(['mate', 'resign', 'stalemate', 'timeout', 'draw', 'outoftime',
    'cheat', 'noStart', 'aborted']);

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            clearTimeout(timer); reject(signal.reason || new Error('aborted'));
        }, { once: true });
    });
}

function redact(value) {
    const text = String(value || '');
    return text.length < 8 ? '[hidden]' : `${text.slice(0, 3)}…${text.slice(-3)}`;
}

function loadConfig(filename = process.env.LIDRAUGHTS_CONFIG || DEFAULT_CONFIG) {
    const resolved = path.resolve(filename);
    const config = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (config.format !== 'js-russian-draughts-lidraughts-v1')
        throw new Error(`Unsupported LiDraughts config format: ${config.format}`);
    const url = new URL(config.url);
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname))
        throw new Error('LiDraughts URL must use HTTPS');
    config._file = resolved;
    return config;
}

async function readNdjson(response, onValue, signal) {
    if (!response.body) throw new Error('Streaming response has no body');
    const decoder = new TextDecoder();
    let pending = '';
    for await (const chunk of response.body) {
        if (signal?.aborted) break;
        pending += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, newline).trim();
            pending = pending.slice(newline + 1);
            if (line) await onValue(JSON.parse(line));
        }
    }
    pending += decoder.decode();
    if (pending.trim()) await onValue(JSON.parse(pending.trim()));
}

class LiDraughtsApi {
    constructor({ url, token, fetchImpl = globalThis.fetch, userAgent = 'js-russian-draughts-engine/0.4' }) {
        if (!fetchImpl) throw new Error('Node.js 20+ with global fetch is required');
        this.url = String(url).replace(/\/$/, '');
        this.token = token;
        this.fetch = fetchImpl;
        this.userAgent = userAgent;
    }

    async request(endpoint, options = {}) {
        const method = options.method || 'GET';
        const headers = { Authorization: `Bearer ${this.token}`, Accept: options.stream
            ? 'application/x-ndjson' : 'application/json', 'User-Agent': this.userAgent };
        let body;
        if (options.form) {
            body = new URLSearchParams(options.form);
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }
        const response = await this.fetch(this.url + endpoint,
            { method, headers, body, signal: options.signal });
        if (!response.ok) {
            const detail = (await response.text()).slice(0, 500);
            throw new Error(`LiDraughts ${method} ${endpoint}: HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
        }
        if (options.stream) return response;
        const text = await response.text();
        if (!text) return null;
        try { return JSON.parse(text); } catch { return text; }
    }

    async stream(endpoint, onValue, signal) {
        const response = await this.request(endpoint, { stream: true, signal });
        await readNdjson(response, onValue, signal);
    }

    profile(signal) { return this.request('/api/account', { signal }); }
    playing(signal) { return this.request('/api/account/playing?nb=50', { signal }); }
    upgrade(signal) { return this.request('/api/bot/account/upgrade', { method: 'POST', signal }); }
    accept(id, signal) { return this.request(`/api/challenge/${encodeURIComponent(id)}/accept`, { method: 'POST', signal }); }
    decline(id, reason = 'generic', signal) {
        return this.request(`/api/challenge/${encodeURIComponent(id)}/decline`,
            { method: 'POST', form: { reason }, signal });
    }
    move(id, uci, signal) {
        return this.request(`/api/bot/game/${encodeURIComponent(id)}/move/${encodeURIComponent(uci)}`,
            { method: 'POST', signal });
    }
    exportGame(id, signal) {
        return this.request(`/game/export/${encodeURIComponent(id)}?literate=true`, { signal });
    }
}

function expandFenRanges(fen) {
    return String(fen).replace(/(K?)(\d+)-(\d+)/gi, (_, king, first, last) => {
        const from = Number(first), to = Number(last), step = from <= to ? 1 : -1, values = [];
        for (let square = from; square !== to + step; square += step) values.push(`${king}${square}`);
        return values.join(',');
    });
}

function initialPosition(fen) {
    if (!fen || /^(startpos|start)$/i.test(fen)) {
        const position = new Position(); position.initializePosition(); return position;
    }
    const fields = expandFenRanges(fen).trim().split(':');
    if (fields.length < 3) return parsePosition(fields.join(':'));
    // LiDraughts Forsyth adds :H<halfmove>:F<fullmove> after the three
    // piece-placement fields. Our engine keeps only the reversible-ply clock.
    const position = parsePosition(fields.slice(0, 3).join(':'));
    const halfmove = fields.slice(3).map(field => /^H(\d+)$/i.exec(field)).find(Boolean);
    if (halfmove) position.reversiblePly = Math.max(0, Math.min(65535, Number(halfmove[1]))) | 0;
    return position;
}

function compactMove(text) { return (String(text).toLowerCase().match(/[a-h][1-8]/g) || []).join(''); }
function apiSquare(name) {
    const square = NAME_TO_SQUARE.get(String(name).toLowerCase());
    if (square === undefined) throw new Error(`Неверное поле в ходе: ${name}`);
    return String(square + 1).padStart(2, '0');
}
function apiMoveKey(text) {
    const value = String(text).trim().toLowerCase();
    if (/^(?:\d{2}){2,}$/.test(value)) return value;
    const squares = value.match(/[a-h][1-8]/g) || [];
    return squares.map(apiSquare).join('');
}
function moveSegments(text) {
    const squares = String(text).toLowerCase().match(/[a-h][1-8]/g) || [];
    const result = [];
    for (let index = 1; index < squares.length; index++)
        result.push(apiSquare(squares[index - 1]) + apiSquare(squares[index]));
    return result;
}

function resolveApiMove(position, tokens, offset, list = new MoveList()) {
    generateAllMoves(position, position.sideToMove, list);
    let best = null, ambiguous = false;
    for (let index = 0; index < list.count; index++) {
        const pdn = formatPdnMove(position, list.lo[index], list.hi[index]);
        const segments = moveSegments(pdn);
        let consumed = 0;
        // UciDump serializes one token per executed jump. A token may retain
        // future landing squares, e.g. 091827 1827. Only its first four digits
        // describe the executed jump; the suffix must not advance the board.
        if (segments.every((part, partIndex) =>
            apiMoveKey(tokens[offset + partIndex]).slice(0, 4) === part)) consumed = segments.length;
        if (!consumed || best && consumed < best.consumed) continue;
        if (!best || consumed > best.consumed) {
            best = { lo: list.lo[index], hi: list.hi[index], pdn, consumed };
            ambiguous = false;
        } else if (best.lo !== list.lo[index] || best.hi !== list.hi[index]) ambiguous = true;
    }
    return ambiguous ? null : best;
}

function synchronizeMoves(position, moves, consumed = 0) {
    const tokens = String(moves || '').trim().split(/\s+/).filter(Boolean);
    const applied = [];
    // A route-bearing LAST token indicates a capture in progress. Earlier
    // route-bearing tokens remain in completed history and are read as jumps.
    if (tokens.length && apiMoveKey(tokens[tokens.length - 1]).length !== 4)
        return { consumed, applied, complete: false, transient: true, tokens };
    while (consumed < tokens.length) {
        const move = resolveApiMove(position, tokens, consumed);
        if (!move) return { consumed, applied, complete: false, tokens };
        position.doMove64(move.lo, move.hi);
        consumed += move.consumed;
        applied.push(move.pdn);
    }
    return { consumed, applied, complete: true, tokens };
}

function variantKey(value) {
    return String(value?.key || value?.name || value || '').trim().toLowerCase();
}

function allowedVariant(value, policy) {
    const actual = variantKey(value);
    return policy.variants.some(candidate => variantKey(candidate) === actual);
}

function challengeDecision(challenge, policy, occupied = 0, concurrency = 1) {
    if (occupied >= concurrency) return { accept: false, reason: 'later', message: 'лимит одновременных партий' };
    const variant = variantKey(challenge.variant);
    if (!allowedVariant(challenge.variant, policy))
        return { accept: false, reason: 'variant', message: `вариант ${variant}` };
    const speed = String(challenge.speed || '').toLowerCase();
    if (!policy.speeds.map(String).map(value => value.toLowerCase()).includes(speed))
        return { accept: false, reason: 'timeControl', message: `контроль ${speed}` };
    const mode = challenge.rated ? 'rated' : 'casual';
    if (!policy.modes.includes(mode)) return { accept: false, reason: 'casual', message: `режим ${mode}` };
    if (!policy.acceptBots && String(challenge.challenger?.title || '').toUpperCase() === 'BOT')
        return { accept: false, reason: 'generic', message: 'игра с ботами отключена' };
    const base = Number(challenge.timeControl?.limit ?? challenge.timeControl?.base ?? 0);
    const increment = Number(challenge.timeControl?.increment ?? 0);
    if (base && (base < policy.minBaseSeconds || base > policy.maxBaseSeconds)
        || increment < policy.minIncrementSeconds || increment > policy.maxIncrementSeconds)
        return { accept: false, reason: 'timeControl', message: 'контроль вне разрешённых границ' };
    return { accept: true };
}

class SearchWorker {
    constructor(engineOptions) {
        this.nextId = 1; this.pending = new Map();
        this.worker = new Worker(path.join(__dirname, 'lidraughts-worker.js'),
            { workerData: { engine: engineOptions } });
        this.worker.on('message', message => {
            const request = this.pending.get(message.id);
            if (!request) return;
            this.pending.delete(message.id);
            message.ok ? request.resolve(message) : request.reject(new Error(message.error));
        });
        this.worker.on('error', error => {
            for (const request of this.pending.values()) request.reject(error);
            this.pending.clear();
        });
    }
    search(payload) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.worker.postMessage({ type: 'search', id, ...payload });
        });
    }
    async close() {
        this.worker.postMessage({ type: 'close' });
        await this.worker.terminate();
    }
}

function playerId(player) { return String(player?.id || player?.username || player?.name || '').toLowerCase(); }
function isTerminal(state) { return Boolean(state?.status && state.status !== 'started' && state.status !== 'created')
    || TERMINAL.has(state?.status); }
function playingGameId(game) { return String(game?.gameId || game?.id || ''); }

function appendExport(filename, gameId, pdn) {
    const resolved = path.resolve(filename);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const marker = `[LiDraughtsID "${gameId}"]`;
    if (fs.existsSync(resolved) && fs.readFileSync(resolved, 'utf8').includes(marker)) return false;
    const text = String(pdn).trim();
    const record = text.startsWith('[') ? `${marker}\n${text}\n\n` : `${marker}\n\n${text}\n\n`;
    fs.appendFileSync(resolved, record, 'utf8');
    return true;
}

class NativeBot {
    constructor(config, api, logger = console) {
        this.config = config; this.api = api; this.logger = logger;
        this.abort = new AbortController(); this.profile = null;
        this.games = new Map(); this.activeGames = new Set(); this.reserved = new Map();
        this.challengeQueue = Promise.resolve();
    }
    log(level, message, data) {
        if (this.config.logLevel === 'quiet') return;
        const tail = data ? ` ${JSON.stringify(data)}` : '';
        (level === 'error' ? this.logger.error : this.logger.log)(`[${new Date().toISOString()}] ${message}${tail}`);
    }
    handleChallenge(challenge) {
        const task = this.challengeQueue.then(() => this._handleChallenge(challenge));
        this.challengeQueue = task.catch(() => {});
        return task;
    }
    bindReservation(id, opponent, variant) {
        if (this.reserved.delete(id)) return;
        // Rematch offers carry the old game ID. Match a newly started game
        // by opponent and variant; never consume a reservation for an already
        // active game or clear unrelated accepted challenges.
        for (const [offerId, offer] of this.reserved) {
            if (opponent && offer.opponent === opponent && offer.variant === variantKey(variant)
                && !offer.existingGames.has(id)) {
                this.reserved.delete(offerId);
                return;
            }
        }
    }
    async refreshSlots() {
        const response = await this.api.playing(this.abort.signal);
        if (!Array.isArray(response?.nowPlaying)) throw new Error('Invalid account/playing response');
        this.activeGames = new Set(response.nowPlaying.map(playingGameId));
        for (const game of response.nowPlaying)
            this.bindReservation(playingGameId(game), playerId(game.opponent), game.variant);
        // A successful accept without any subsequent start event must not
        // occupy a slot forever. Expire only after consulting the server.
        for (const [id, offer] of this.reserved) {
            if (Date.now() - offer.createdAt >= 60000) {
                this.reserved.delete(id);
                this.log('info', `Резерв вызова ${id} освобождён: сервер не подтвердил начало партии`);
            }
        }
    }
    async _handleChallenge(challenge) {
        const policy = challengeDecision(challenge, this.config.challenge, 0, Infinity);
        if (policy.accept) await this.refreshSlots();
        // A repeated offer while its acceptance is pending is not a new game
        // and must not be declined just because its own reservation is busy.
        if (this.reserved.has(challenge.id)) return;
        const decision = challengeDecision(challenge, this.config.challenge,
            this.activeGames.size + this.reserved.size, this.config.concurrency);
        if (!decision.accept) {
            await this.api.decline(challenge.id, decision.reason, this.abort.signal);
            return this.log('info', `Вызов ${challenge.id} отклонён: ${decision.message}`,
                { active: [...this.activeGames], reserved: [...this.reserved.keys()] });
        }
        this.reserved.set(challenge.id, { opponent: playerId(challenge.challenger),
            variant: variantKey(challenge.variant), createdAt: Date.now(),
            existingGames: new Set(this.activeGames) });
        try {
            await this.api.accept(challenge.id, this.abort.signal);
            this.log('info', `Вызов ${challenge.id} принят`);
        } catch (error) { this.reserved.delete(challenge.id); throw error; }
    }
    startGame(id) {
        this.reserved.delete(id);
        this.activeGames.add(id);
        if (this.games.has(id)) return;
        const task = this.runGame(id).catch(error => this.log('error', `Партия ${id}: ${error.message}`))
            .finally(() => { this.games.delete(id); this.activeGames.delete(id); });
        this.games.set(id, task);
    }
    async runGame(id) {
        const worker = new SearchWorker({ hashMb: this.config.engine.hashMb });
        let position = null, consumed = 0, botColor = null, finished = false,
            unsupported = false, pendingAt = null;
        const handle = async update => {
            if (update.type === 'gameFull') {
                if (!allowedVariant(update.variant, this.config.challenge)) {
                    unsupported = true; finished = true;
                    this.log('error', `Партия ${id} проигнорирована: вариант ${variantKey(update.variant) || 'не указан'} не поддерживается`);
                    return;
                }
                position = initialPosition(update.initialFen);
                consumed = 0;
                pendingAt = null;
                const me = playerId(this.profile);
                botColor = playerId(update.white) === me ? WHITE : 1;
                this.bindReservation(id, playerId(botColor === WHITE ? update.black : update.white), update.variant);
                update = update.state || update;
            }
            if (update.type && update.type !== 'gameState' && !('moves' in update)) return;
            if (!position) return;
            if (isTerminal(update)) {
                finished = true;
                this.activeGames.delete(id);
                this.log('info', `Партия ${id} завершена`, { status: update.status, winner: update.winner || null });
                return;
            }
            const sync = synchronizeMoves(position, update.moves, consumed);
            consumed = sync.consumed;
            if (!sync.complete) return this.log('info', `Партия ${id}: ожидаю завершения серии боя`,
                { consumed, previous: sync.tokens.slice(Math.max(0, consumed - 2), consumed),
                    pending: sync.tokens.slice(consumed, consumed + 8) });
            if (position.sideToMove !== botColor || pendingAt === consumed) return;
            const remaining = Number(botColor === WHITE ? update.wtime : update.btime);
            const increment = Number(botColor === WHITE ? update.winc : update.binc) || 0;
            const desired = Number.isFinite(remaining) ? remaining / 30 + increment * 0.8
                : this.config.engine.maxThinkMs;
            const available = Number.isFinite(remaining)
                ? Math.max(10, remaining - this.config.engine.moveOverheadMs) : Infinity;
            const think = Math.min(this.config.engine.maxThinkMs, available,
                Math.max(this.config.engine.minThinkMs, desired));
            pendingAt = consumed;
            try {
                const result = await worker.search({ fen: formatPosition(position),
                    depth: this.config.engine.maxDepth, timeMs: Math.floor(think),
                    useBook: this.config.engine.useBook, threads: 1 });
                if (!result.move) throw new Error('движок не вернул ход');
                this.log('info', `Партия ${id}: ${result.move}`, result.info);
                for (const segment of moveSegments(result.move))
                    await this.api.move(id, segment, this.abort.signal);
            } catch (error) { pendingAt = null; throw error; }
        };
        try {
            let delay = 1000;
            while (!finished && !this.abort.signal.aborted) {
                try {
                    await this.api.stream(`/api/bot/game/stream/${encodeURIComponent(id)}`, handle, this.abort.signal);
                    if (!finished) {
                        const playing = await this.api.playing(this.abort.signal);
                        if (!(playing?.nowPlaying || []).some(game => playingGameId(game) === id)) {
                            finished = true;
                            this.activeGames.delete(id);
                            this.log('info', `Партия ${id} завершена: игровой поток закрыт`);
                        } else throw new Error('game stream closed while game is active');
                    }
                } catch (error) {
                    if (this.abort.signal.aborted) break;
                    this.log('error', `Поток партии ${id} переподключается: ${error.message}`);
                    await sleep(delay, this.abort.signal); delay = Math.min(delay * 2, 15000);
                }
            }
            if (finished && !unsupported && this.config.gamesFile) {
                try {
                    const pdn = await this.api.exportGame(id, this.abort.signal);
                    if (appendExport(this.config.gamesFile, id, pdn))
                        this.log('info', `Партия ${id} сохранена в ${path.resolve(this.config.gamesFile)}`);
                } catch (error) { this.log('error', `Не удалось сохранить PDN ${id}: ${error.message}`); }
            }
        } finally { this.activeGames.delete(id); await worker.close(); }
    }
    async recoverGames() {
        const response = await this.api.playing(this.abort.signal);
        for (const game of response?.nowPlaying || []) {
            if (game.variant && !allowedVariant(game.variant, this.config.challenge)) {
                this.log('error', `Активная партия ${game.gameId || game.id} пропущена: вариант ${variantKey(game.variant)}`);
                continue;
            }
            this.startGame(playingGameId(game));
        }
    }
    async run() {
        this.profile = await this.api.profile(this.abort.signal);
        if (String(this.profile.title || '').toUpperCase() !== 'BOT')
            throw new Error(`Аккаунт ${this.profile.username || this.profile.id} не имеет статуса BOT. `
                + 'Один раз выполните: npm run lidraughts:upgrade');
        this.log('info', `Подключён ${this.profile.username || this.profile.id}`);
        await this.recoverGames();
        let delay = 1000;
        while (!this.abort.signal.aborted) {
            try {
                await this.api.stream('/api/stream/event', async event => {
                    if (event.type === 'challenge') await this.handleChallenge(event.challenge);
                    else if (event.type === 'challengeCanceled' || event.type === 'challengeDeclined')
                        this.reserved.delete(event.challenge?.id || event.id);
                    else if (event.type === 'gameStart') this.startGame(event.game?.id || event.id);
                }, this.abort.signal);
                if (!this.abort.signal.aborted) throw new Error('event stream closed');
            } catch (error) {
                if (this.abort.signal.aborted) break;
                this.log('error', `Поток событий переподключается: ${error.message}`);
                await sleep(delay, this.abort.signal); delay = Math.min(delay * 2, 30000);
                await this.recoverGames();
            }
        }
        await Promise.allSettled(this.games.values());
    }
    stop() { this.abort.abort(new Error('shutdown')); }
}

function parseCliArgs(argv) {
    const options = { upgrade: false, config: undefined };
    for (let index = 0; index < argv.length; index++) {
        if (argv[index] === '--upgrade') options.upgrade = true;
        else if (argv[index] === '--config') options.config = argv[++index];
        else if (!argv[index].startsWith('-') && !options.config) options.config = argv[index];
        else throw new Error(`Неизвестный параметр: ${argv[index]}`);
    }
    return options;
}

async function main() {
    const options = parseCliArgs(process.argv.slice(2));
    const config = loadConfig(options.config);
    const token = process.env.LIDRAUGHTS_BOT_TOKEN;
    if (!token) throw new Error('Задайте LIDRAUGHTS_BOT_TOKEN в переменной окружения');
    const api = new LiDraughtsApi({ url: config.url, token });
    if (options.upgrade) {
        const before = await api.profile();
        const name = before.username || before.id;
        if (String(before.title || '').toUpperCase() === 'BOT') {
            console.log(`Аккаунт ${name} уже имеет статус BOT; повторный upgrade не требуется.`);
            return;
        }
        console.log(`Перевожу аккаунт ${name} в BOT (операция необратима)...`);
        await api.upgrade();
        const after = await api.profile();
        if (String(after.title || '').toUpperCase() !== 'BOT')
            throw new Error('LiDraughts принял upgrade, но профиль ещё не сообщает статус BOT');
        console.log(`Готово: аккаунт ${after.username || after.id} теперь BOT.`);
        return;
    }
    const bot = new NativeBot(config, api);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => bot.stop());
    console.log(`Native LiDraughts connector: ${config.url}; token=[set]; config=${config._file}`);
    await bot.run();
}

if (require.main === module) main().catch(error => {
    if (error.message !== 'shutdown') console.error(error.stack || error);
    process.exitCode = error.message === 'shutdown' ? 0 : 1;
});

module.exports = { LiDraughtsApi, NativeBot, SearchWorker, loadConfig, readNdjson,
    expandFenRanges, initialPosition, compactMove, moveSegments, resolveApiMove,
    apiSquare, apiMoveKey, synchronizeMoves, variantKey, allowedVariant, challengeDecision, appendExport,
    redact, parseCliArgs };
