'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createStrategicEvaluator } = require('../evaluate-strategic.js');

function main() {
    const input = path.resolve(process.argv[2] || 'models/eval-strategic-deep-v1.json');
    const output = path.resolve(process.argv[3] || 'models/eval-strategic-scaled-v1.json');
    const scale = Number(process.argv[4] ?? 0.5);
    if (!(scale >= 0 && scale <= 2)) throw new RangeError('Scale must be between 0 and 2');
    const source = JSON.parse(fs.readFileSync(input, 'utf8'));
    const model = { ...source, version: `${source.version}-scale-${scale}`,
        weights: Object.fromEntries(Object.entries(source.weights).map(([name, value]) =>
            [name, Number((value * scale).toFixed(4))])),
        derived: { source: path.basename(input), strategicScale: scale } };
    createStrategicEvaluator(model);
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(model, null, 2) + '\n'); fs.renameSync(temp, output);
    console.log(JSON.stringify({ output, scale, weights: model.weights }, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
