'use strict';

const path = require('node:path');
const { validateCorpus } = require('../pdn.js');

async function main() {
    const filename = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const limit = Number(process.argv[3]) || Infinity;
    const started = process.hrtime.bigint();
    const stats = await validateCorpus(filename, { limit });
    const seconds = Number(process.hrtime.bigint() - started) / 1e9;
    console.log(JSON.stringify({ ...stats, seconds, pliesPerSecond: Math.round(stats.plies / seconds) }, null, 2));
    if (stats.invalid) process.exitCode = 1;
}

main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
