'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { parsePosition } = require('../notation.js');
const { Searcher } = require('../search.js');
const { MoveList, generateAllMoves, move64ToString } = require('../movegen.js');
const { RULES_REVISION } = require('../tablebase.js');
const { createClassicalEvaluator } = require('../evaluator-loader.js');

function rng(seed) {
    let state = seed | 0;
    return () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
}

async function sampleConsensus(input, count, minVisits, seed = 20260905) {
    const random = rng(seed), result = [];
    let eligible = 0, lines = 0;
    const reader = readline.createInterface({ input: fs.createReadStream(input), crlfDelay: Infinity });
    for await (const line of reader) {
        lines++; if (!line.trim()) continue;
        const value = JSON.parse(line), best = value.moves?.[0];
        if (!best || value.visits < minVisits || best.policy < 0.5) continue;
        const seen = eligible++;
        if (result.length < count) result.push(value);
        else { const replace = random() % (seen + 1); if (replace < count) result[replace] = value; }
    }
    return { result, lines, eligible };
}

async function audit(input, options) {
    const sampled = await sampleConsensus(input, options.positions, options.minVisits, options.seed);
    const evaluator = options.evalFile
        ? createClassicalEvaluator(JSON.parse(fs.readFileSync(options.evalFile, 'utf8'))) : undefined;
    const searcher = new Searcher(options.hashMb, evaluator), list = new MoveList(), records = [];
    let agreements = 0, totalLoss = 0, harmful = 0, nodes = 0, elapsed = 0;
    for (let index = 0; index < sampled.result.length; index++) {
        const item = sampled.result[index], position = parsePosition(item.fen), professional = item.moves[0];
        generateAllMoves(position, position.sideToMove, list);
        if (list.count <= 1) continue;
        const started = performance.now(), found = searcher.search(position, { depth: options.depth });
        let professionalScore = found.score, recordNodes = found.nodes;
        const matched = found.moveLo === professional.lo && found.moveHi === professional.hi;
        if (!matched) {
            const probe = searcher.searchRootMove(position, professional.lo, professional.hi, options.depth);
            professionalScore = probe.score; recordNodes += probe.nodes;
        }
        const ms = performance.now() - started, loss = Math.max(0, found.score - professionalScore);
        if (matched) agreements++;
        if (loss >= options.harmThreshold) harmful++;
        totalLoss += loss; nodes += recordNodes; elapsed += ms;
        records.push({ fen: item.fen, visits: item.visits, professional: professional.move,
            professionalPolicy: professional.policy, engine: move64ToString(found.moveLo, found.moveHi),
            matched, bestScoreStm: found.score, professionalScoreStm: professionalScore, loss,
            legalMoves: list.count, depth: found.depth, nodes: recordNodes, timeMs: ms });
        process.stderr.write(`professional audit ${index + 1}/${sampled.result.length}\r`);
    }
    process.stderr.write('\n');
    records.sort((a, b) => b.loss - a.loss || b.visits - a.visits);
    return { format: 'js-russian-draughts-professional-audit-v1', rulesRevision: RULES_REVISION,
        source: path.basename(input), options: { ...options,
            evalFile: options.evalFile ? path.basename(options.evalFile) : null },
        inputLines: sampled.lines, eligible: sampled.eligible,
        positions: records.length, agreements, agreement: records.length ? agreements / records.length : null,
        meanProfessionalLoss: records.length ? totalLoss / records.length : null,
        harmful, harmThreshold: options.harmThreshold, nodes, timeMs: elapsed,
        nps: elapsed ? Math.round(nodes * 1000 / elapsed) : 0, records };
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/policy/professional-v1.validation.jsonl');
    const output = path.resolve(process.argv[3] || 'reports/professional-audit.json');
    const positions = Number(process.argv[4]) || 200, depth = Number(process.argv[5]) || 10;
    const minVisits = Number(process.argv[6]) || 5;
    const evalFile = process.argv[7] ? path.resolve(process.argv[7]) : null;
    const report = await audit(input, { positions, depth, minVisits, harmThreshold: 50, hashMb: 32,
        seed: 20260905, evalFile });
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n'); fs.renameSync(temp, output);
    console.log(JSON.stringify({ ...report, records: undefined, output }, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { rng, sampleConsensus, audit };
