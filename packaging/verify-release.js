'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = __dirname, manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
function hash(filename) {
    const digest = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
    try {
        let count;
        while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0)
            digest.update(buffer.subarray(0, count));
    } finally { fs.closeSync(fd); }
    return digest.digest('hex');
}
function files(dir, prefix = '') {
    const result = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const relative = path.posix.join(prefix, entry.name);
        if (entry.isDirectory()) result.push(...files(path.join(dir, entry.name), relative));
        else result.push(relative);
    }
    return result;
}

const actual = files(root).filter(file => file !== 'manifest.json').sort();
const expected = Object.keys(manifest.files).sort();
if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Release file list differs from manifest');
for (const file of expected) {
    const digest = hash(path.join(root, file));
    if (digest !== manifest.files[file].sha256) throw new Error(`Checksum mismatch: ${file}`);
}
console.log(`release verified: ${expected.length} files, version ${manifest.version}`);
