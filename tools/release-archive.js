'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { name, version } = require('../package.json');
const { sha256FileSync } = require('../tablebase-set.js');
const root = path.resolve(__dirname, '..');

function main(args) {
    if (args.length > 1 || args.length === 1 && args[0] !== '--extended')
        throw new Error('Usage: release-archive.js [--extended]');
    const extended = args[0] === '--extended';
    const filename = `${name}-v${version}${extended ? '-extended' : ''}.tar.gz`;
    const dist = path.join(root, 'dist');
    const archive = path.join(dist, filename);
    const options = { cwd: root, stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1', LC_ALL: 'C' } };
    execFileSync(process.execPath, ['tools/build-release.js', ...args], options);
    const staging = fs.mkdtempSync(path.join(dist, '.archive-'));
    const temporaryArchive = path.join(staging, filename);
    const temporaryChecksum = `${temporaryArchive}.sha256`;
    try {
        execFileSync('tar', ['-czf', temporaryArchive, '-C', dist, name], options);
        fs.writeFileSync(temporaryChecksum, `${sha256FileSync(temporaryArchive)}  ${filename}\n`);
        fs.renameSync(temporaryArchive, archive);
        fs.renameSync(temporaryChecksum, `${archive}.sha256`);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
    console.log(archive);
}

try { main(process.argv.slice(2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }
