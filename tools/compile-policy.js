'use strict';

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { RULES_REVISION } = require('../tablebase.js');

async function compile(input, output, options = {}) {
    const minPolicy = options.minPolicy ?? 0.45, minVisits = options.minVisits || 3;
    const positions = Object.create(null), lines = readline.createInterface({
        input: fs.createReadStream(input, 'utf8'), crlfDelay: Infinity });
    let seen = 0, kept = 0;
    for await (const line of lines) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line), best = entry.moves?.[0]; seen++;
        if (!best || entry.visits < minVisits || best.policy < minPolicy) continue;
        positions[entry.key] = [best.lo | 0, best.hi | 0,
            Math.round(best.policy * 10000), entry.visits];
        kept++;
    }
    const policy = { format: 'js-russian-draughts-policy-v1', rulesRevision: RULES_REVISION,
        source: path.basename(input), minPolicy, minVisits, seen, kept, positions };
    const temporary = `${output}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(policy)); fs.renameSync(temporary, output);
    return { output, seen, kept, bytes: fs.statSync(output).size, minPolicy, minVisits };
}

async function main() {
    const input = path.resolve(process.argv[2] || 'data/policy/professional-v1.train.jsonl');
    const output = path.resolve(process.argv[3] || 'models/policy/professional-v1.json');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    console.log(JSON.stringify(await compile(input, output, {
        minPolicy: Number(process.argv[4] ?? 0.45), minVisits: Number(process.argv[5]) || 3 }), null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });

module.exports = { compile };
