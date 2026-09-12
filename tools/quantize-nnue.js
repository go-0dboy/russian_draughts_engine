'use strict';

const fs = require('node:fs');
const path = require('node:path');

function clamp16(value) { return Math.max(-32768, Math.min(32767, Math.round(value))); }
function quantize(model, inputScale = 4096, outputScale = 4096, source = '') {
    if (!['js-russian-draughts-nnue-v1', 'js-russian-draughts-nnue-v2'].includes(model.format))
        throw new Error('Expected float NNUE v1/v2');
    let saturation = 0;
    const inputWeights = model.inputWeights.map(value => { const q = Math.round(value * inputScale); if (q < -32768 || q > 32767) saturation++; return clamp16(q); });
    const outputWeights = model.outputWeights.map(value => { const q = Math.round(value * outputScale); if (q < -32768 || q > 32767) saturation++; return clamp16(q); });
    return { format: model.format.endsWith('v2') ? 'js-russian-draughts-nnue-q2' : 'js-russian-draughts-nnue-q1',
        rulesRevision: model.rulesRevision,
        featureSet: model.featureSet, inputs: model.inputs, hidden: model.hidden,
        inputScale, outputScale, inputWeights,
        hiddenBias: model.hiddenBias.map(value => Math.round(value * inputScale)), outputWeights,
        outputBias: Math.round(model.outputBias * inputScale * outputScale),
        quantization: { sourceFormat: model.format, source, saturation, inputScale, outputScale }, training: model.training };
}

function main() {
    const requested = process.argv[2] || 'models/nnue/candidate-v2.json';
    const sweepFile = path.resolve(process.argv[4] || 'models/nnue/nnue-sweep-v2.json');
    let input;
    if (requested === 'auto') {
        const sweep = JSON.parse(fs.readFileSync(sweepFile, 'utf8'));
        const winner = sweep.winner;
        if (!winner) throw new Error('NNUE sweep has no validation-eligible winner');
        const selected = sweep.candidates?.find(candidate => candidate.model === winner);
        if (!selected || selected.validation?.improvementVsZero <= 0
            || selected.validation?.improvementVsClassical <= 0)
            throw new Error('NNUE sweep winner did not beat validation baselines');
        input = path.resolve(path.dirname(sweepFile), winner);
    } else input = path.resolve(requested);
    const output = path.resolve(process.argv[3] || 'models/nnue/candidate-v2.q.json');
    const result = quantize(JSON.parse(fs.readFileSync(input, 'utf8')), 4096, 4096, path.basename(input));
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(result)); fs.renameSync(temp, output);
    console.log(JSON.stringify({ output, hidden: result.hidden, saturation: result.quantization.saturation }, null, 2));
}
if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { quantize };
