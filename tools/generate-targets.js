'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { readGames, replayGame } = require('../pdn.js');
const { whiteResult } = require('../book.js');
const { formatPosition } = require('../notation.js');
const { Position } = require('../position.js');
const { Searcher } = require('../search.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { RULES_REVISION } = require('../tablebase.js');

function targetFromScore(score) { return Math.tanh(Math.max(-3000, Math.min(3000, score)) / 400); }

function xorshift(seed) {
    let state = seed | 0;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) / 4294967296; };
}

function mixTarget(searchTarget, wdl, wdlWeight) {
    return wdl == null ? searchTarget : (1 - wdlWeight) * searchTarget + wdlWeight * wdl;
}

function addWdl(sample, wdl, weight, reason = '') {
    sample.wdl = wdl;
    sample.wdlWeight = wdl == null ? 0 : weight;
    sample.target = mixTarget(sample.searchTarget, wdl, sample.wdlWeight);
    if (reason) sample.terminalReason = reason;
    return sample;
}

function magnitudeBucket(sample) {
    const value = Math.abs(sample.searchTarget);
    return value < 0.2 ? 0 : value < 0.5 ? 1 : value < 0.8 ? 2 : 3;
}

class BalancedSampler {
    constructor(limit, seed = 20260904) {
        this.limit = Math.max(1, limit | 0);
        this.random = xorshift(seed);
        this.buckets = Array.from({ length: 4 }, () => []);
        this.seen = new Uint32Array(4);
    }
    add(sample) {
        const bucket = magnitudeBucket(sample), seen = ++this.seen[bucket], values = this.buckets[bucket];
        if (values.length < this.limit) values.push(sample);
        else {
            const replace = Math.floor(this.random() * seen);
            if (replace < this.limit) values[replace] = sample;
        }
    }
    finish() {
        for (const values of this.buckets) for (let i = values.length - 1; i > 0; i--) {
            const j = Math.floor(this.random() * (i + 1));
            const value = values[i]; values[i] = values[j]; values[j] = value;
        }
        const selected = [], quota = Math.floor(this.limit / this.buckets.length);
        const offsets = new Uint32Array(this.buckets.length);
        for (let bucket = 0; bucket < this.buckets.length; bucket++) {
            const take = Math.min(quota, this.buckets[bucket].length);
            for (let i = 0; i < take; i++) selected.push(this.buckets[bucket][i]);
            offsets[bucket] = take;
        }
        while (selected.length < this.limit) {
            let added = false;
            for (let bucket = 0; bucket < this.buckets.length && selected.length < this.limit; bucket++) {
                if (offsets[bucket] < this.buckets[bucket].length) {
                    selected.push(this.buckets[bucket][offsets[bucket]++]); added = true;
                }
            }
            if (!added) break;
        }
        const selectedHistogram = [0, 0, 0, 0];
        for (const sample of selected) selectedHistogram[magnitudeBucket(sample)]++;
        return { samples: selected, seenHistogram: Array.from(this.seen), selectedHistogram };
    }
}

async function writeSamples(output, samples) {
    const stream = fs.createWriteStream(output);
    for (const sample of samples) stream.write(JSON.stringify(sample) + '\n');
    await new Promise((resolve, reject) => {
        stream.on('error', reject); stream.end(resolve);
    });
}

function analyse(pos, searcher, depth, source, result = null, targetOptions = {}) {
    const found = searcher.search(pos, { depth });
    const whiteScore = pos.sideToMove === 0 ? found.score : -found.score;
    const searchTarget = targetFromScore(whiteScore);
    const wdl = result == null ? null : whiteResult(result);
    const wdlWeight = targetOptions.wdlWeight ?? 0.3;
    return { rulesRevision: RULES_REVISION, fen: formatPosition(pos), target: mixTarget(searchTarget, wdl, wdlWeight), searchTarget,
        wdl, wdlWeight: wdl == null ? 0 : wdlWeight, score: whiteScore, depth: found.depth,
        nodes: found.nodes, moveLo: found.moveLo, moveHi: found.moveHi, source };
}

async function fromPdn(input, output, options) {
    const searcher = new Searcher(options.hashMb), sampler = new BalancedSampler(options.maxPositions, options.seed);
    const analysisLimit = Math.max(options.maxPositions, Math.floor(options.maxPositions * (options.oversample || 3)));
    let games = 0, analysed = 0;
    for await (const game of readGames(input)) {
        const gameIndex = games++;
        const fold = gameIndex % options.validationModulo;
        if (options.split === 'train' ? fold === options.validationFold : fold !== options.validationFold) continue;
        if (gameIndex % options.gameStride !== options.gameOffset) continue;
        replayGame(game, (pos, move, ply) => {
            if (analysed >= analysisLimit || ply < options.minPly || ply % options.plyStride) return;
            sampler.add(analyse(pos, searcher, options.depth, 'pdn', game.result,
                { wdlWeight: options.pdnWdlWeight ?? 0.3 }));
            analysed++;
        });
        if (analysed >= analysisLimit) break;
    }
    const balanced = sampler.finish(); await writeSamples(output, balanced.samples);
    return { mode: 'pdn', games, analysed, positions: balanced.samples.length, output,
        balance: { boundaries: [0.2, 0.5, 0.8], seen: balanced.seenHistogram,
            selected: balanced.selectedHistogram, oversample: options.oversample || 3 } };
}

async function selfPlay(output, options) {
    const list = new MoveList(), limit = options.maxPositions || options.games * options.maxPly;
    const sampler = new BalancedSampler(limit, options.seed ^ 0x51f15e);
    let randomState = options.seed | 0;
    const random = () => { randomState ^= randomState << 13; randomState ^= randomState >>> 17; randomState ^= randomState << 5; return randomState >>> 0; };
    let positions = 0, games = 0;
    for (; games < options.games; games++) {
        const pos = new Position(); pos.initializePosition();
        const searcher = new Searcher(options.hashMb), samples = [];
        let wdl = null, terminalReason = 'max-ply';
        for (let ply = 0; ply < options.maxPly; ply++) {
            generateAllMoves(pos, pos.sideToMove, list);
            if (!list.count) { wdl = pos.sideToMove === 0 ? -1 : 1; terminalReason = 'no-legal-moves'; break; }
            const sample = analyse(pos, searcher, options.depth, 'selfplay'); samples.push(sample);
            const moveIndex = ply < options.randomPlies && list.count > 1 ? random() % list.count : -1;
            pos.doMove64(moveIndex >= 0 ? list.lo[moveIndex] : sample.moveLo,
                moveIndex >= 0 ? list.hi[moveIndex] : sample.moveHi);
            if (pos.repetitionCount() >= 3 || pos.reversiblePly >= 30) {
                wdl = 0; terminalReason = pos.repetitionCount() >= 3 ? 'repetition' : 'reversible-limit'; break;
            }
        }
        for (const sample of samples) sampler.add(addWdl(sample, wdl,
            options.selfPlayWdlWeight ?? 0.4, terminalReason));
    }
    const balanced = sampler.finish(); positions = balanced.samples.length;
    await writeSamples(output, balanced.samples);
    return { mode: 'selfplay', games, positions, output,
        balance: { boundaries: [0.2, 0.5, 0.8], seen: balanced.seenHistogram,
            selected: balanced.selectedHistogram }, wdlWeight: options.selfPlayWdlWeight ?? 0.4 };
}

async function main() {
    const mode = (process.argv[2] || 'pdn').toLowerCase();
    const output = path.resolve(process.argv[3] || `data/nnue/${mode}-targets.jsonl`);
    const count = Number(process.argv[4]) || (mode === 'selfplay' ? 10 : 1000);
    const depth = Number(process.argv[5]) || 8;
    const split = (process.argv[7] || 'train').toLowerCase();
    const result = mode === 'selfplay'
        ? await selfPlay(output, { games: count, depth, maxPly: 160, hashMb: 16, randomPlies: 8, seed: 20260904 })
        : await fromPdn(path.resolve(process.argv[6] || 'data/pdn/russian2012.pdn'), output,
            { maxPositions: count, depth, minPly: 12, plyStride: 8, gameStride: 7, gameOffset: 3,
                validationModulo: 10, validationFold: 0, split, hashMb: 16, seed: 20260904, oversample: 3 });
    console.log(JSON.stringify(result, null, 2));
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { targetFromScore, mixTarget, addWdl, magnitudeBucket, BalancedSampler,
    analyse, fromPdn, selfPlay };
