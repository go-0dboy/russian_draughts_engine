'use strict';

const fs = require('node:fs');
const readline = require('node:readline');
const { Position } = require('./position.js');
const { MoveList } = require('./movegen.js');
const { parsePosition, findLegalMove } = require('./notation.js');

const RESULT_TOKENS = new Set(['2-0', '0-2', '1-1', '1-0', '0-1', '1/2-1/2', '*']);

function unescapeTag(value) {
    return value.replace(/\\(["\\])/g, '$1');
}

function parsePdnAnnotation(comment) {
    const result = { raw: String(comment || '').trim() };
    const fields = /\[%([A-Za-z][A-Za-z0-9]*)\s+([^\]]*)\]/g;
    let match;
    while ((match = fields.exec(result.raw))) {
        const text = match[2].trim(), numeric = Number(text);
        result[match[1]] = text !== '' && Number.isFinite(numeric) ? numeric : text;
    }
    return result;
}

function tokenizeMovetext(text) {
    let clean = '';
    let braces = 0;
    let variation = 0;
    let lineComment = false;
    let comment = '';
    const comments = [];
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (lineComment) {
            if (c === '\n' || c === '\r') lineComment = false;
            continue;
        }
        if (braces) {
            if (c === '{') { braces++; comment += c; }
            else if (c === '}') {
                braces--;
                if (braces) comment += c;
                else if (!variation) {
                    const index = comments.push(comment) - 1;
                    clean += ` __PDN_COMMENT_${index}__ `;
                    comment = '';
                }
            } else comment += c;
            continue;
        }
        if (c === ';') { lineComment = true; continue; }
        if (c === '{') { braces = 1; comment = ''; continue; }
        if (c === '(') { variation++; continue; }
        if (c === ')' && variation) { variation--; continue; }
        if (variation) continue;
        clean += c;
    }

    const moves = [];
    const annotations = [];
    let result = null;
    let lastMove = -1;
    const mergeAnnotation = (index, value) => {
        if (index < 0) return;
        annotations[index] = { ...(annotations[index] || {}), ...value };
    };
    for (let token of clean.split(/\s+/)) {
        if (!token) continue;
        const marker = /^__PDN_COMMENT_(\d+)__$/.exec(token);
        if (marker) {
            mergeAnnotation(lastMove, parsePdnAnnotation(comments[Number(marker[1])]));
            continue;
        }
        const nags = [...token.matchAll(/\$(\d+)/g)].map(match => Number(match[1]));
        if (nags.length && /^\$\d+(?:\$\d+)*$/.test(token)) {
            const previous = annotations[lastMove]?.nags || [];
            mergeAnnotation(lastMove, { nags: previous.concat(nags) });
            continue;
        }
        token = token.replace(/^\d+\.(?:\.\.)?/, '');
        token = token.replace(/\$\d+/g, '');
        const symbolic = /([!?]+)$/.exec(token);
        token = token.replace(/[!?]+$/g, '');
        if (!token || /^\.+$/.test(token)) continue;
        if (RESULT_TOKENS.has(token)) { result = token; continue; }
        if (/^[a-h][1-8](?:[-x:][a-h][1-8])+$/i.test(token)) {
            moves.push(token.toLowerCase());
            lastMove = moves.length - 1;
            if (nags.length || symbolic) mergeAnnotation(lastMove, {
                ...(nags.length ? { nags } : {}), ...(symbolic ? { symbolic: symbolic[1] } : {}) });
        }
    }
    return { moves, result, annotations };
}

async function* readGames(filename) {
    const input = fs.createReadStream(filename, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let headers = Object.create(null);
    let body = [];

    const finish = () => {
        if (Object.keys(headers).length === 0 && body.length === 0) return null;
        const parsed = tokenizeMovetext(body.join('\n'));
        const game = { headers, moves: parsed.moves, annotations: parsed.annotations,
            result: parsed.result || headers.Result || '*' };
        headers = Object.create(null);
        body = [];
        return game;
    };

    for await (const line of lines) {
        const tag = /^\s*\[([^\s]+)\s+"((?:\\.|[^"])*)"\]\s*$/.exec(line);
        if (tag) {
            if (tag[1] === 'Event' && (Object.keys(headers).length || body.length)) {
                const game = finish();
                if (game) yield game;
            }
            headers[tag[1]] = unescapeTag(tag[2]);
        } else if (line.trim()) body.push(line);
    }
    const game = finish();
    if (game) yield game;
}

function initialPosition(game) {
    if (game.headers.FEN) return parsePosition(game.headers.FEN);
    const pos = new Position();
    pos.initializePosition();
    return pos;
}

function replayGame(game, visitor = null) {
    const pos = initialPosition(game);
    const list = new MoveList();
    for (let ply = 0; ply < game.moves.length; ply++) {
        const text = game.moves[ply];
        const move = findLegalMove(pos, text, list);
        if (!move) {
            return { ok: false, ply, move: text, position: pos, reason: 'illegal-or-ambiguous' };
        }
        if (visitor) visitor(pos, move, ply, game);
        pos.doMove64(move.lo, move.hi);
    }
    return { ok: true, plies: game.moves.length, position: pos };
}

async function validateCorpus(filename, options = {}) {
    const limit = options.limit > 0 ? options.limit : Infinity;
    const maxErrors = options.maxErrors == null ? 20 : options.maxErrors;
    const stats = { games: 0, valid: 0, invalid: 0, plies: 0, setup: 0, results: Object.create(null), errors: [] };
    for await (const game of readGames(filename)) {
        if (stats.games >= limit) break;
        stats.games++;
        if (game.headers.FEN) stats.setup++;
        stats.results[game.result] = (stats.results[game.result] || 0) + 1;
        const replay = replayGame(game);
        if (replay.ok) {
            stats.valid++;
            stats.plies += replay.plies;
        } else {
            stats.invalid++;
            stats.plies += replay.ply;
            if (stats.errors.length < maxErrors) stats.errors.push({
                game: stats.games,
                event: game.headers.Event || '',
                date: game.headers.Date || '',
                ply: replay.ply + 1,
                move: replay.move,
                fen: game.headers.FEN || 'startpos',
            });
        }
    }
    return stats;
}

module.exports = { RESULT_TOKENS, parsePdnAnnotation, tokenizeMovetext,
    readGames, initialPosition, replayGame, validateCorpus };
