'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { Engine } = require('../engine');
const { moves, key } = require('./promotion-suite');
const { sha256 } = require('./sprt-match');

const evalFile = 'models/eval-strategic-domain-v1.json';
const tablebaseFile = 'tablebases/endgames-compact/tablebases.json';
const dir = 'reports/quiet-scan-v1';
const pool = 'reports/quiet-pool.json';
const suite = 'test/quiet-combinations.json';

function remaining(rows, reserved) {
    const ids = new Set(reserved.map(x => x.gameId));
    const boards = new Set(reserved.map(x => key(x.fen)));
    return rows.filter(x => !ids.has(x.gameId) && !boards.has(key(x.fen)));
}

function engineFor(fen) {
    const engine = new Engine({ hashMb: 16, book: false, evalFile, tablebaseFile });
    engine.setPosition(fen);
    return engine;
}

function timed(fen, timeMs) {
    const r = engineFor(fen).search({ timeMs });
    return { move: r.bestMove, depth: r.depth, score: r.score, nodes: r.nodes, ms: r.timeMs, pv: r.pvText };
}

function score(fen, text, depth) {
    const e = engineFor(fen);
    const m = moves(e.position).find(m => m.text === text);
    e.position.doMove64(m.lo, m.hi);
    const r = e.searcher.search(e.position, { depth });
    return { score: -r.score, reached: r.depth, nodes: r.nodes };
}

function analyze(item) {
    const fast = timed(item.fen, 250), slow = timed(item.fen, 1000);
    const review = [];
    if (fast.move !== slow.move) {
        const limit = Math.max(3, Math.min(17, slow.depth - 1));
        for (const depth of [limit - 2, limit]) {
            const a = score(item.fen, fast.move, depth), b = score(item.fen, slow.move, depth);
            review.push({ depth, fast: a, slow: b, delta: b.score - a.score });
        }
    }
    return { ...item, fast, slow, review };
}

function main() {
    if (sha256(pool) !== '4892498a46ac6d655ede5e9613b7b3d7d7306a37add7d745ef020a4300b23307')
        throw Error('Expected original quiet pool; run npm run quiet:build');
    const rows = remaining(JSON.parse(fs.readFileSync(pool)), JSON.parse(fs.readFileSync(suite)).cases);
    if (rows.length !== 2433 || new Set(rows.map(x => x.gameId)).size !== rows.length)
        throw Error('Invalid split');
    const files = [pool, suite, evalFile, tablebaseFile, 'config/search-config.json',
        ...Object.keys(require.cache).sort()];
    const identity = crypto.createHash('sha256').update(JSON.stringify([process.version,
        process.arch, process.platform, files.map(sha256)])).digest('hex');
    const [arg, count] = process.argv.slice(2);
    const status = arg === 'status', total = status ? 1 : Number(count), index = status ? 0 : Number(arg);
    if (!Number.isInteger(index) || !Number.isInteger(total) || index < 0 || index >= total)
        throw Error('Expected status or shard index and count');
    fs.mkdirSync(dir, { recursive: true });
    let done = 0, changed = 0;
    const candidates = [];
    const jobs = rows.filter((_, i) => i % total === index);
    for (const item of jobs) {
        const file = dir + '/' + item.gameId + '.json';
        let r;
        if (fs.existsSync(file)) {
            r = JSON.parse(fs.readFileSync(file));
            if (r.identity !== identity || r.fen !== item.fen || r.gameId !== item.gameId)
                throw Error('Checkpoint mismatch ' + file);
        } else {
            if (status) continue;
            r = { identity, ...analyze(item) };
            const tmp = file + '.' + process.pid + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify(r));
            fs.renameSync(tmp, file);
        }
        done++;
        if (r.review.length) changed++;
        if (r.review.length === 2 && r.review.every(x => x.delta >= 50)) candidates.push(r.gameId);
        if (!status && done % 10 === 0) console.log(new Date().toISOString(), done, '/', jobs.length);
    }
    console.log(JSON.stringify({ done, total: jobs.length, changed, candidates }));
}

module.exports = { remaining, analyze };
if (require.main === module) main();
