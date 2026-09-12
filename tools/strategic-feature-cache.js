'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { createPsqtEvaluator } = require('../evaluate-psqt.js');
const { FEATURE_NAMES, extractStrategicFeatures } = require('../evaluate-strategic.js');
const { RULES_REVISION } = require('../tablebase.js');

const FORMAT = 'strategic-policy-features-f64le-v1';
const WIDTH = FEATURE_NAMES.length + 2;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
async function fileHash(file) {
    const hash = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}
function codeHash() {
    const files = ['types.js', 'bitboard.js', 'position.js', 'movegen.js', 'notation.js',
        'evaluate.js', 'config/eval-params.json', 'evaluate-psqt.js', 'evaluate-strategic.js',
        'tools/strategic-feature-cache.js'];
    return digest(files.map(file => `${file}:${digest(fs.readFileSync(path.resolve(__dirname, '..', file)))}`).join('\n'));
}

async function prepareCache(source, psqt, directory) {
    const identity = { format: FORMAT, rulesRevision: RULES_REVISION, features: FEATURE_NAMES,
        sourceSha256: await fileHash(source), psqtSha256: digest(JSON.stringify(psqt)), codeSha256: codeHash() };
    const key = digest(JSON.stringify(identity));
    const binary = path.join(directory, `${key}.bin`), manifest = path.join(directory, `${key}.json`);
    fs.mkdirSync(directory, { recursive: true });
    if (fs.existsSync(binary) || fs.existsSync(manifest)) {
        if (!fs.existsSync(binary) || !fs.existsSync(manifest)) throw new Error(`Incomplete feature cache: ${key}`);
        const saved = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (JSON.stringify(saved.identity) !== JSON.stringify(identity)
            || saved.bytes !== fs.statSync(binary).size || saved.sha256 !== await fileHash(binary)
            || !Number.isSafeInteger(saved.positions) || saved.positions < 0)
            throw new Error(`Invalid feature cache: ${key}`);
        return { ...saved, binary, reused: true };
    }
    // One writer per content-addressed entry; no overwrite of an existing cache.
    const lock = `${binary}.lock`, lockFd = fs.openSync(lock, 'wx');
    const temporary = `${binary}.tmp`, metaTemporary = `${manifest}.tmp`;
    let output, input, reader, ownsTemporary = false, ownsMetaTemporary = false;
    try {
        if (fs.existsSync(binary) || fs.existsSync(manifest))
            throw new Error('Feature cache was published by another writer; retry');
        output = fs.openSync(temporary, 'wx');
        ownsTemporary = true;
        const list = new MoveList(), base = createPsqtEvaluator(psqt);
        const f = new Float64Array(FEATURE_NAMES.length), white = new Float64Array(f.length), black = new Float64Array(f.length);
        const record = Buffer.allocUnsafe((3 + 256 * WIDTH) * 8);
        const binaryHash = crypto.createHash('sha256'), inputHash = crypto.createHash('sha256');
        let positions = 0, bytes = 0;
        input = fs.createReadStream(source); input.on('data', chunk => inputHash.update(chunk));
        reader = readline.createInterface({ input, crlfDelay: Infinity });
        for await (const line of reader) {
            if (!line.trim()) continue;
            const item = JSON.parse(line), position = parsePosition(item.fen);
            generateAllMoves(position, position.sideToMove, list);
            if (list.count <= 1) continue;
            const sign = position.sideToMove === 0 ? 1 : -1;
            const targets = new Map(item.moves.map(move => [`${move.lo >>> 0}:${move.hi >>> 0}`, move.policy]));
            let offset = 0;
            const put = value => { record.writeDoubleLE(value, offset); offset += 8; };
            put(list.count); put(sign); put(item.visits);
            for (let move = 0; move < list.count; move++) {
                position.doMove64(list.lo[move], list.hi[move]);
                extractStrategicFeatures(position, f, white, black);
                const baseMover = base(position); position.undoMove();
                put(baseMover); put(targets.get(`${list.lo[move] >>> 0}:${list.hi[move] >>> 0}`) || 0);
                for (const value of f) put(value);
            }
            const chunk = record.subarray(0, offset);
            // Handle short writes rather than silently publishing truncated data.
            let written = 0;
            while (written < chunk.length) {
                const count = fs.writeSync(output, chunk, written, chunk.length - written);
                if (!count) throw new Error('Feature cache write made no progress');
                written += count;
            }
            binaryHash.update(chunk); bytes += chunk.length; positions++;
        }
        if (inputHash.digest('hex') !== identity.sourceSha256) throw new Error('Dataset changed while building feature cache');
        fs.closeSync(output); output = undefined;
        const saved = { identity, bytes, positions, sha256: binaryHash.digest('hex') };
        const metaFd = fs.openSync(metaTemporary, 'wx'); ownsMetaTemporary = true;
        try { fs.writeFileSync(metaFd, JSON.stringify(saved, null, 2) + '\n'); }
        finally { fs.closeSync(metaFd); }
        fs.renameSync(temporary, binary); fs.renameSync(metaTemporary, manifest);
        return { ...saved, binary, reused: false };
    } finally {
        reader?.close(); input?.destroy();
        if (output !== undefined) fs.closeSync(output);
        // These temporary paths belong exclusively to this writer's lock.
        if (ownsTemporary && fs.existsSync(temporary)) fs.unlinkSync(temporary);
        if (ownsMetaTemporary && fs.existsSync(metaTemporary)) fs.unlinkSync(metaTemporary);
        fs.closeSync(lockFd); fs.unlinkSync(lock);
    }
}

async function* readRecords(cache) {
    let pending = Buffer.alloc(0), positions = 0;
    const values = new Float64Array(3 + 256 * WIDTH);
    for await (const chunk of fs.createReadStream(cache.binary, { highWaterMark: 1024 * 1024 })) {
        pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
        let offset = 0;
        while (pending.length - offset >= 8) {
            const count = pending.readDoubleLE(offset);
            if (!Number.isInteger(count) || count < 2 || count > 256) throw new Error('Invalid cached move count');
            const length = 3 + count * WIDTH, bytes = length * 8;
            if (pending.length - offset < bytes) break;
            for (let i = 0; i < length; i++) values[i] = pending.readDoubleLE(offset + i * 8);
            offset += bytes; positions++;
            // Reused until the next iteration, like the trainer's scratch arrays.
            yield values;
        }
        pending = pending.subarray(offset);
    }
    if (pending.length || positions !== cache.positions) throw new Error('Truncated feature cache or record count mismatch');
}

async function policyFitCached(source, psqt, initial, options) {
    const cache = await prepareCache(source, psqt, options.featureCache);
    const n = FEATURE_NAMES.length, weights = Float64Array.from(initial), gradient = new Float64Array(n);
    const logits = new Float64Array(256);
    let positions = 0, moves = 0, visits = 0, batch = 0, loss = 0;
    function update() {
        for (let i = 0; i < n; i++) {
            gradient[i] += options.l2 * (weights[i] - initial[i]);
            weights[i] = Math.max(-40, Math.min(40, weights[i] - options.rate * gradient[i] / batch));
            gradient[i] = 0;
        }
        batch = 0;
    }
    for (let epoch = 0; epoch < options.epochs; epoch++) {
        for await (const row of readRecords(cache)) {
            const count = row[0], sign = row[1];
            let max = -Infinity;
            for (let move = 0; move < count; move++) {
                const offset = 3 + move * WIDTH;
                let score = -row[offset];
                for (let i = 0; i < n; i++) score += sign * row[offset + 2 + i] * weights[i];
                logits[move] = score / options.temperature;
                if (logits[move] > max) max = logits[move];
            }
            let sum = 0;
            for (let move = 0; move < count; move++) sum += logits[move] = Math.exp(logits[move] - max);
            const importance = Math.min(3, Math.log2(1 + row[2]));
            for (let move = 0; move < count; move++) {
                const offset = 3 + move * WIDTH, target = row[offset + 1], predicted = logits[move] / sum;
                if (target) loss -= importance * target * Math.log(Math.max(1e-12, predicted));
                const common = importance * (predicted - target) * sign / options.temperature;
                for (let i = 0; i < n; i++) gradient[i] += common * row[offset + 2 + i];
            }
            positions++; moves += count; visits += row[2]; batch++;
            if (batch === options.batchSize) update();
        }
        if (batch) update();
    }
    return { weights, positions, moves, visits, crossEntropy: loss / Math.max(1, positions) };
}

module.exports = { prepareCache, readRecords, policyFitCached };
