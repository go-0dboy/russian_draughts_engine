'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const revision = 'c6c1975e1472cb88d52e20ba9c7056d52fdc2a77';
const repo = 'https://github.com/go-0dboy/russian_draughts_engine_rust.git';
const patch = path.join(__dirname, 'rust', 'tablebase-builder.patch');
const adaptive = path.join(__dirname, 'rust', 'tablebase_adaptive.rs');
const root = path.join(__dirname, '..');
const defaultCheckout = path.join(root, 'tablebases', 'rust-builder');
const executable = process.platform === 'win32' ? 'tablebase_adaptive.exe' : 'tablebase_adaptive';

function git(args, directory) {
    execFileSync('git', args, { cwd: directory, stdio: 'inherit' });
}

function prepare(directory = defaultCheckout, cloneFrom = repo) {
    directory = path.resolve(directory);
    if (!fs.existsSync(directory)) {
        fs.mkdirSync(path.dirname(directory), { recursive: true });
        git(['clone', '--no-checkout', cloneFrom, directory], root);
        git(['checkout', '--detach', revision], directory);
    }
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
    if (head !== revision) throw new Error(`Expected Rust checkout at ${revision}`);
    const applied = require('node:child_process').spawnSync('git',
        ['apply', '--reverse', '--check', patch], { cwd: directory });
    if (applied.status !== 0) {
        git(['apply', '--check', patch], directory);
        git(['apply', patch], directory);
    }
    const adaptiveDestination = path.join(directory, 'src', 'bin', 'tablebase_adaptive.rs');
    const source = fs.readFileSync(adaptive);
    if (!fs.existsSync(adaptiveDestination) || !fs.readFileSync(adaptiveDestination).equals(source))
        fs.writeFileSync(adaptiveDestination, source);
    const target = path.join(directory, 'target');
    execFileSync('cargo', ['build', '--locked', '--release', '--bin', 'tablebase_adaptive', '--target-dir', target],
        { cwd: directory, stdio: 'inherit' });
    return path.join(target, 'release', executable);
}

if (require.main === module) {
    try { console.log(prepare(process.argv[2], process.argv[3])); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { prepare, defaultCheckout, executable };
