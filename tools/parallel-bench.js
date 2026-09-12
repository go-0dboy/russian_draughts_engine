'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./parallel-gate.js');

async function main() {
    const depth = Number(process.argv[2] || 12), threads = Number(process.argv[3] || 4);
    const runs = Number(process.argv[5] || 3), records = [];
    for (const config of [
        { mode: 'root', shared: true, batchSize: 1 },
        { mode: 'root', shared: true, batchSize: 2 },
        { mode: 'root', shared: true, batchSize: 4 },
        { mode: 'root', shared: false, batchSize: 1 },
        { mode: 'lazy', shared: true, batchSize: 1 },
    ]) {
        process.stderr.write(JSON.stringify(config) + '\n');
        records.push(await run({ ...config, depths: [depth], threads, hashMb: 32, runs, minSpeedup: 1.05 }));
    }
    // All variants use the same promoted search, evaluation and tablebases;
    // opening book/forced replies are bypassed. This is diagnostic, not promotion.
    const report = { format: 'js-russian-draughts-parallel-bench-v2', depth, threads, runs, records };
    const output = process.argv[4] && path.resolve(process.argv[4]);
    if (output) {
        fs.mkdirSync(path.dirname(output), { recursive: true });
        const temp = output + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n');
        fs.renameSync(temp, output);
    }
    console.log(JSON.stringify({ ...report, output: output || null }, null, 2));
}
if (require.main === module)
    main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
