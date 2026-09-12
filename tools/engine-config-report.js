'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { loadReleaseGates } = require('../release-gates.js');
const { SEARCH_CONFIG } = require('../search.js');

function sha256(filename) {
    return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
}
function resolveFile(root, filename) {
    return filename && (path.isAbsolute(filename) ? filename : path.resolve(root, filename));
}
function inspect(root = path.resolve(__dirname, '..'), gatesFile = path.join(root, 'release-gates.json')) {
    const gates = loadReleaseGates(gatesFile), evalFile = resolveFile(root, gates.eval?.file);
    const bookFile = resolveFile(root, gates.book?.file), tablebaseFile = resolveFile(root, gates.tablebase?.file);
    const evaluator = gates.eval?.enabled && evalFile ? JSON.parse(fs.readFileSync(evalFile, 'utf8')) : null;
    return {
        format: 'js-russian-draughts-effective-config-v1',
        search: { active: true, source: path.join(root, 'config/search-config.json'),
            sha256: sha256(path.join(root, 'config/search-config.json')), parameters: SEARCH_CONFIG },
        evaluation: evaluator ? { active: true, source: evalFile, sha256: sha256(evalFile),
            format: evaluator.format, version: evaluator.version, parameters: evaluator.weights || evaluator }
            : { active: false },
        openingBook: gates.book?.enabled ? { active: true, source: bookFile, sha256: sha256(bookFile) }
            : { active: false },
        tablebase: gates.tablebase?.enabled ? { active: true, source: tablebaseFile,
            sha256: sha256(tablebaseFile), maxPieces: gates.tablebase.maxPieces } : { active: false },
        threads: gates.threads,
        compatibilityFallbacks: [
            { file: 'config/eval-params.json', activeInDefaultGame: false,
                usedWhen: 'EvalFile is disabled or a v1 evaluator is loaded' },
            { file: 'config/eval-v2-params.json', activeInDefaultGame: false,
                usedWhen: 'a js-russian-draughts-eval-v2 model is loaded' },
            { file: 'config/search-profiles.json', shippedInRelease: false,
                usedWhen: 'development campaigns explicitly select a profile' },
        ],
    };
}

if (require.main === module) {
    const root = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname, '..');
    const gates = process.argv[3] ? path.resolve(process.argv[3]) : path.join(root, 'release-gates.json');
    console.log(JSON.stringify(inspect(root, gates), null, 2));
}

module.exports = { inspect };
