'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fromPdn, selfPlay } = require('./generate-targets.js');
const { dedupe } = require('./dedupe-nnue-validation.js');
const { RULES_REVISION } = require('../tablebase.js');

async function appendFile(source, target) {
    await new Promise((resolve, reject) => {
        const input = fs.createReadStream(source), output = fs.createWriteStream(target, { flags: 'a' });
        input.on('error', reject); output.on('error', reject); output.on('finish', resolve); input.pipe(output);
    });
}

async function main() {
    const pdn = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const prefix = path.resolve(process.argv[3] || 'data/nnue/dataset-v2');
    const pdnCount = Number(process.argv[4]) || 40000, selfGames = Number(process.argv[5]) || 300;
    const depth = Number(process.argv[6]) || 9, oversample = Number(process.argv[7]) || 3;
    const trainPdn = prefix + '.pdn-train.jsonl', validation = prefix + '.validation.jsonl';
    const self = prefix + '.selfplay.jsonl', train = prefix + '.train.jsonl';
    const common = { depth, minPly: 12, plyStride: 8, gameStride: 7, gameOffset: 3,
        validationModulo: 10, validationFold: 0, hashMb: 32, seed: 20260904,
        oversample, pdnWdlWeight: 0.3 };
    const a = await fromPdn(pdn, trainPdn, { ...common, maxPositions: pdnCount, split: 'train' });
    const validationPdn = await fromPdn(pdn, validation,
        { ...common, maxPositions: Math.max(1000, pdnCount / 5), split: 'validation' });
    const c = await selfPlay(self, { games: selfGames, depth, maxPly: 180, hashMb: 32,
        randomPlies: 10, seed: 20260904, selfPlayWdlWeight: 0.4,
        maxPositions: Math.max(1000, Math.floor(pdnCount / 2)) });
    fs.writeFileSync(train, ''); await appendFile(trainPdn, train); await appendFile(self, train);
    const validationDedupe = await dedupe(train, validation);
    const meta = { format: 'js-russian-draughts-nnue-dataset-v2', rulesRevision: RULES_REVISION,
        seed: 20260904, depth,
        target: { scoreScale: 400, pdnWdlWeight: 0.3, selfPlayWdlWeight: 0.4,
            balanceMagnitudeBoundaries: [0.2, 0.5, 0.8], oversample },
        train: { file: path.basename(train), positions: a.positions + c.positions, pdn: a.positions, selfplay: c.positions },
        validation: { file: path.basename(validation), positions: validationDedupe.positions,
            removedExactFenOverlap: validationDedupe.removedExactFenOverlap },
        generation: { pdnTrain: a, pdnValidation: validationPdn, selfplay: c }, source: path.basename(pdn) };
    fs.writeFileSync(prefix + '.meta.json', JSON.stringify(meta, null, 2) + '\n');
    console.log(JSON.stringify(meta, null, 2));
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
