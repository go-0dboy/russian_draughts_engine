'use strict';

const path = require('node:path');
const { TablebaseSet } = require('../tablebase-set.js');

function parseArgs(argv) {
    const options = { source: '', cacheDir: '.tablebase-cache', maxPieces: undefined,
        pieces: undefined, cacheMb: 64, pageKb: 1024 };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        if (!key.startsWith('--') && !options.source) options.source = key;
        else if (key === '--cache') options.cacheDir = argv[++i];
        else if (key === '--max-pieces') options.maxPieces = Number(argv[++i]);
        else if (key === '--pieces') options.pieces = argv[++i].split(',').map(Number);
        else if (key === '--cache-mb') options.cacheMb = Number(argv[++i]);
        else if (key === '--page-kb') options.pageKb = Number(argv[++i]);
        else if (key === '--manifest-sha256') options.manifestSha256 = argv[++i];
        else throw new Error(`Unknown argument: ${key}`);
    }
    if (!options.source) throw new Error('Usage: fetch-tablebases <manifest URL/path> [--max-pieces N] [--cache DIR]');
    options.cacheDir = path.resolve(options.cacheDir);
    return options;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const tablebases = await TablebaseSet.open(options.source, { ...options, mode: 'paged' });
    console.log(JSON.stringify({ source: options.source, localCatalog: tablebases.source,
        maxPieces: tablebases.maxPieces, loadedPieces: [...tablebases.providers.keys()].sort((a, b) => a - b) }, null, 2));
    tablebases.close();
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { parseArgs };
