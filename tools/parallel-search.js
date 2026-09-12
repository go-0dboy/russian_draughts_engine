'use strict';

const { Engine } = require('../engine.js');

function parseArgs(args) {
    const options = { threads: 4, mode: 'root', depth: 64, timeMs: 1000,
        batchSize: 1, fen: 'startpos', useBook: false };
    const names = { '--threads': 'threads', '--mode': 'mode', '--depth': 'depth',
        '--time-ms': 'timeMs', '--batch-size': 'batchSize', '--fen': 'fen' };
    for (let i = 0; i < args.length; i++) {
        const key = names[args[i]];
        if (!key || args[i + 1] === undefined) throw new Error('Expected --threads/--mode/--depth/--time-ms/--batch-size/--fen VALUE');
        options[key] = ['mode', 'fen'].includes(key) ? args[++i] : Number(args[++i]);
    }
    if (!['root', 'lazy'].includes(options.mode)) throw new Error('mode must be root or lazy');
    for (const [key, max] of [['threads', 32], ['depth', 126], ['batchSize', 256]])
        if (!Number.isInteger(options[key]) || options[key] < 1 || options[key] > max)
            throw new RangeError(key + ' must be an integer in [1, ' + max + ']');
    if (!(options.timeMs > 0)) throw new RangeError('timeMs must be positive');
    return options;
}

async function main() {
    const options = parseArgs(process.argv.slice(2));
    const engine = new Engine({ book: false });
    try {
        engine.setPosition(options.fen);
        console.error('Experimental parallel analysis; release Threads gate is unchanged.');
        const preparation = performance.now();
        if (options.threads > 1 && engine.legalMoves().length > 1)
            await engine.prepareParallel(options);
        const setupMs = performance.now() - preparation;
        console.error(`Worker preparation: ${Math.round(setupMs)}ms (outside analysis budget)`);
        const result = await engine.searchParallel({ ...options, onInfo: info => {
            console.error(`depth ${info.depth} score ${info.score} nodes ${info.nodes} time ${Math.round(info.timeMs)}ms`);
        } });
        const { rootResults, ...summary } = result;
        console.log(JSON.stringify({ ...summary, setupMs, rootTasks: rootResults?.length || 0 }, null, 2));
    } finally { await engine.close(); }
}

if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { parseArgs };
