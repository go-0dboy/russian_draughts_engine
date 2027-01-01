'use strict';

const fs = require('node:fs');
const path = require('node:path');

const EMPTY_GATES = Object.freeze({
    format: 'js-russian-draughts-release-gates-v1',
    book: { enabled: false, file: '' },
    eval: { enabled: false, file: '' },
    tablebase: { enabled: false, file: '', sha256: '', kind: '', maxPieces: 0 },
    threads: { enabled: false, default: 1, max: 32, mode: 'lazy' },
});

function loadReleaseGates(filename = path.join(__dirname, 'release-gates.json')) {
    try {
        const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
        if (data.format !== EMPTY_GATES.format) throw new Error('unsupported format');
        return { ...EMPTY_GATES, ...data,
            book: { ...EMPTY_GATES.book, ...data.book },
            eval: { ...EMPTY_GATES.eval, ...data.eval },
            tablebase: { ...EMPTY_GATES.tablebase, ...data.tablebase },
            threads: { ...EMPTY_GATES.threads, ...data.threads } };
    } catch (_) {
        return JSON.parse(JSON.stringify(EMPTY_GATES));
    }
}

function loadRuntimeGates(root = __dirname) {
    const gates = loadReleaseGates(path.join(root, 'release-gates.json'));
    const overrides = loadReleaseGates(path.join(root, 'release-gates.local.json'));
    const tablebase = overrides.tablebase;
    if (tablebase.enabled && tablebase.file && tablebase.kind === 'set-v2'
        && Number.isInteger(tablebase.maxPieces) && tablebase.maxPieces >= gates.tablebase.maxPieces
        && fs.existsSync(path.resolve(root, tablebase.file)))
        return { ...gates, tablebase };
    return gates;
}

module.exports = { EMPTY_GATES, loadReleaseGates, loadRuntimeGates };
