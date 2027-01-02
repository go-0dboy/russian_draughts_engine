'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { build, projectAssetPath } = require('./release-gates.js');
const { loadReleaseGates } = require('../release-gates.js');
const { parseManifest, COMPACT_FORMAT } = require('../tablebase-set.js');

function main([source, destination = 'release-gates.large.json']) {
    if (!source) throw new Error('Usage: gate-compact-tablebases.js <manifest> [output-gates.json]');
    const manifest = parseManifest(JSON.parse(fs.readFileSync(source, 'utf8')), source);
    if (manifest.shards.some(shard => shard.format !== COMPACT_FORMAT))
        throw new Error('Compact gate requires .jstb3 shards');
    const candidate = build({ tablebaseFile: source,
        tablebaseReport: path.join(path.dirname(source), 'tablebases.verify.json') });
    if (!candidate.tablebase.enabled) throw new Error('Run the complete tablebase verifier before enabling this catalog');
    candidate.tablebase.file = projectAssetPath(candidate.tablebase.file);
    const gates = { ...loadReleaseGates(), generatedAt: new Date().toISOString(), tablebase: candidate.tablebase };
    const temp = destination + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(gates, null, 2) + '\n');
    fs.renameSync(temp, destination);
    console.log(JSON.stringify(gates.tablebase, null, 2));
}

try { main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
