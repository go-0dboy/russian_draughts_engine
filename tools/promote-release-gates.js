'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function sha256(filename) {
    return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}
function promote(candidateFile, outputFile = 'release-gates.json') {
    candidateFile = path.resolve(candidateFile); outputFile = path.resolve(outputFile);
    const gates = JSON.parse(fs.readFileSync(candidateFile, 'utf8'));
    if (gates.format !== 'js-russian-draughts-release-gates-v1') throw new Error('Unsupported gate file');
    for (const name of ['book', 'eval', 'tablebase']) {
        const gate = gates[name];
        if (!gate?.enabled || !gate.file) throw new Error(`${name} gate is closed; promotion refused`);
        const candidatePath = path.resolve(path.dirname(candidateFile), gate.file);
        const filename = fs.existsSync(candidatePath) ? candidatePath : path.resolve(__dirname, '..', gate.file);
        if (!fs.existsSync(filename) || gate.sha256 && sha256(filename) !== gate.sha256)
            throw new Error(`${name} gate asset is missing or changed; promotion refused`);
    }
    const temporary = outputFile + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(gates, null, 2) + '\n');
    fs.renameSync(temporary, outputFile);
    return gates;
}

if (require.main === module) try {
    const source = process.argv[2];
    if (!source) throw new Error('Usage: promote-release-gates.js CANDIDATE [OUTPUT]');
    const output = process.argv[3] || 'release-gates.json', gates = promote(source, output);
    console.log(JSON.stringify({ promoted: path.resolve(output), eval: gates.eval.file,
        tablebaseMaxPieces: gates.tablebase.maxPieces, threads: gates.threads.enabled }, null, 2));
} catch (error) { console.error(error.stack || error); process.exitCode = 1; }

module.exports = { promote };
