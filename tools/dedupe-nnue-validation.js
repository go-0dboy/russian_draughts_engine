'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

async function fenSet(filename) {
    const result = new Set();
    const lines = readline.createInterface({ input: fs.createReadStream(filename, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) if (line.trim()) result.add(JSON.parse(line).fen);
    return result;
}

async function dedupe(train, validation) {
    const trainFens = await fenSet(train), temp = validation + '.tmp';
    const input = readline.createInterface({ input: fs.createReadStream(validation, 'utf8'), crlfDelay: Infinity });
    const output = fs.createWriteStream(temp);
    let inputPositions = 0, positions = 0, removed = 0;
    for await (const line of input) {
        if (!line.trim()) continue;
        inputPositions++;
        if (trainFens.has(JSON.parse(line).fen)) { removed++; continue; }
        output.write(line + '\n'); positions++;
    }
    await new Promise(resolve => output.end(resolve)); fs.renameSync(temp, validation);
    return { inputPositions, positions, removedExactFenOverlap: removed, uniqueTrainFens: trainFens.size };
}

async function main() {
    const [train, validation, metaFile] = process.argv.slice(2);
    if (!train || !validation) throw new Error('Usage: dedupe-nnue-validation <train.jsonl> <validation.jsonl> [meta.json]');
    const result = await dedupe(train, validation);
    if (metaFile && fs.existsSync(metaFile)) {
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        meta.validation.positions = result.positions;
        meta.validation.removedExactFenOverlap = result.removedExactFenOverlap;
        const temp = metaFile + '.tmp'; fs.writeFileSync(temp, JSON.stringify(meta, null, 2) + '\n'); fs.renameSync(temp, metaFile);
    }
    console.log(JSON.stringify(result, null, 2));
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { dedupe, fenSet };
