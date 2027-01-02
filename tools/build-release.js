'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { loadReleaseGates } = require('../release-gates.js');
const { COMPACT_FORMAT, parseManifest } = require('../tablebase-set.js');

const projectRoot = path.resolve(__dirname, '..');
const distRoot = path.join(projectRoot, 'dist');
const defaultOutput = path.join(distRoot, 'russian-draughts-engine');
const sourceRepository = 'https://github.com/go-0dboy/russian_draughts_engine/blob/main/';
const runtimeDocs = ['TABLEBASE.md', 'LIDRAUGHTS.md', 'STRENGTH_ROADMAP.md',
    'SEARCH_TUNING.md', 'PARALLEL.md', 'PARALLEL_MATCH.md'];
const runtimeFiles = [
    'LICENSE',
    'index.js', 'index.d.ts', 'types.js', 'bitboard.js', 'movegen.js',
    'config/eval-params.json', 'evaluate.js', 'evaluate-v2.js', 'evaluate-psqt.js',
    'evaluate-strategic.js', 'evaluate-passage.js', 'evaluate-blockade.js', 'evaluate-pattern.js', 'evaluator-loader.js',
    'config/eval-v2-params.json', 'config/search-config.json', 'config/search-parameter-space.json',
    'search-params.js', 'position.js', 'tt.js', 'search.js',
    'notation.js', 'pdn.js', 'book.js', 'nnue.js', 'parallel.js', 'hub-protocol.js',
    'tablebase.js', 'tablebase-set.js', 'parallel-worker.js', 'parallel-state.js', 'engine.js', 'protocol.js', 'play-cli.js',
    'lidraughts.js', 'lidraughts-worker.js', 'config/lidraughts.json', 'release-gates.js',
];

function parseArgs(argv) {
    const options = { output: defaultOutput, gates: path.join(projectRoot, 'release-gates.json'), smoke: true };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--output') options.output = path.resolve(projectRoot, argv[++i]);
        else if (argv[i] === '--gates') options.gates = path.resolve(projectRoot, argv[++i]);
        else if (argv[i] === '--extended') {
            options.gates = path.join(projectRoot, 'release-gates.large.json');
            options.requireTablebase = true;
        }
        else if (argv[i] === '--no-smoke') options.smoke = false;
        else throw new Error(`Unknown argument: ${argv[i]}`);
    }
    return options;
}

function assertSafeOutput(output) {
    const resolved = path.resolve(output), relative = path.relative(distRoot, resolved);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
        throw new Error(`Release output must be a child of ${distRoot}`);
    if (relative.split(path.sep)[0].toLowerCase() === 'archive')
        throw new Error('Release output cannot replace archived files');
    return resolved;
}

function copy(source, destination) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
}

function writeRuntimeDocs(output) {
    for (const filename of runtimeDocs) {
        const source = fs.readFileSync(path.join(projectRoot, 'docs', filename), 'utf8');
        // Links between bundled guides work offline. Links to source-only
        // reports, code and fixtures point back to the repository.
        const markdown = source.replace(/\]\(([^)]+)\)/g, (link, target) => {
            if (/^(?:[a-z]+:|[\/#])/i.test(target)) return link;
            const [file] = target.split('#');
            if (runtimeDocs.includes(file)) return link;
            return `](${sourceRepository}${path.posix.normalize('docs/' + target)})`;
        });
        fs.writeFileSync(path.join(output, filename), markdown);
    }
}

function copyGatedAsset(gate, kind, output) {
    if (!gate.enabled) return { ...gate, enabled: false, file: '' };
    const source = path.isAbsolute(gate.file) ? gate.file : path.resolve(projectRoot, gate.file);
    if (!fs.statSync(source).isFile()) throw new Error(`${kind} gate points to a non-file: ${source}`);
    if (gate.sha256 && hashFile(source).sha256 !== gate.sha256)
        throw new Error(`${kind} gate SHA-256 does not match: ${source}`);
    const filename = kind === 'book' ? 'book.json' : 'eval.json';
    const relative = path.posix.join('assets', filename);
    copy(source, path.join(output, relative));
    return { ...gate, file: relative };
}

function copyTablebaseAsset(gate, output) {
    if (!gate.enabled) return { ...gate, enabled: false, file: '' };
    const source = path.isAbsolute(gate.file) ? gate.file : path.resolve(projectRoot, gate.file);
    if (gate.sha256 && hashFile(source).sha256 !== gate.sha256)
        throw new Error(`tablebase gate SHA-256 does not match: ${source}`);
    if (gate.kind !== 'set-v2') throw new Error('Release tablebases require a compact catalog');
    const manifest = parseManifest(JSON.parse(fs.readFileSync(source, 'utf8')), source);
    if (manifest.shards.some(shard => shard.format !== COMPACT_FORMAT))
        throw new Error('Release tablebases require compact-v3 shards. Convert the source catalog first.');
    const shards = manifest.shards.map((shard, index) => {
        const shardSource = path.resolve(path.dirname(source), shard.file);
        const sourceHash = hashFile(shardSource);
        if (!shard.sha256 || sourceHash.bytes !== shard.bytes || sourceHash.sha256 !== shard.sha256)
            throw new Error(`tablebase shard SHA-256 does not match: ${shardSource}`);
        const filename = `${String(index).padStart(2, '0')}-${path.basename(shard.file)}`;
        const relative = path.posix.join('tablebases', filename);
        copy(shardSource, path.join(output, 'assets', relative));
        return { ...shard, file: relative };
    });
    const relative = path.posix.join('assets', 'tablebases.json');
    fs.mkdirSync(path.join(output, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(output, relative), JSON.stringify({ ...manifest, shards }, null, 2) + '\n');
    return { ...gate, file: relative, sha256: hashFile(path.join(output, relative)).sha256 };
}

function releasePackage(sourcePackage) {
    return {
        name: sourcePackage.name,
        version: sourcePackage.version,
        description: 'Fast Russian draughts engine for Node.js with a library API and Hub/UCI-style protocol',
        license: sourcePackage.license || 'UNLICENSED',
        main: './index.js',
        types: './index.d.ts',
        exports: { '.': { types: './index.d.ts', require: './index.js', default: './index.js' },
            './package.json': './package.json' },
        bin: { 'russian-draughts-engine': './bin/russian-draughts-engine.js',
            'russian-draughts-play': './bin/russian-draughts-play.js',
            'russian-draughts-lidraughts': './lidraughts.js' },
        files: ['*.js', '*.json', '*.d.ts', '*.md', 'bin', 'assets', 'config', 'integrations'],
        scripts: { start: 'node protocol.js', play: 'node play-cli.js',
            'lidraughts:bot': 'node lidraughts.js',
            'lidraughts:upgrade': 'node lidraughts.js --upgrade', verify: 'node verify-release.js' },
        engines: sourcePackage.engines || { node: '>=20' },
        keywords: ['draughts', 'checkers', 'russian-draughts', 'engine', 'game-ai'],
    };
}

function hashFile(filename) {
    const hash = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    try {
        let count;
        while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
            hash.update(buffer.subarray(0, count)); bytes += count;
        }
    } finally { fs.closeSync(fd); }
    return { bytes, sha256: hash.digest('hex') };
}

function walk(dir, prefix = '') {
    const result = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const relative = path.posix.join(prefix, entry.name), absolute = path.join(dir, entry.name);
        if (entry.isDirectory()) result.push(...walk(absolute, relative));
        else result.push(relative);
    }
    return result;
}

function featureDocument(gates) {
    const line = (name, gate) => `| ${name} | ${gate.enabled ? 'enabled' : 'disabled'} | ${gate.gate || 'no gate note'} |`;
    return `# Возможности сборки\n\nЭтот файл создан build script из проверенного \`release-gates.json\`.\n\n`
        + `| Опция | Статус | Основание |\n|---|---|---|\n${line('BookFile', gates.book)}\n`
        + `${line('EvalFile', gates.eval)}\n${line('TablebaseFile', gates.tablebase)}\n${line('Threads', gates.threads)}\n\n`
        + `Отключённые опции не объявляются протоколом и не могут быть включены через \`setoption\`.\n`;
}

function build(options) {
    const output = assertSafeOutput(options.output);
    const sourceGates = loadReleaseGates(options.gates || path.join(projectRoot, 'release-gates.json'));
    if (options.requireTablebase) {
        const gate = sourceGates.tablebase;
        if (!gate.enabled || gate.kind !== 'set-v2' || !gate.file || !fs.existsSync(path.resolve(projectRoot, gate.file)))
            throw new Error('A verified tablebase is required. Run npm run release:gates:large first.');
    }
    // The exact, validated child path is intentionally rebuilt from scratch.
    fs.rmSync(output, { recursive: true, force: true });
    fs.mkdirSync(output, { recursive: true });

    for (const file of runtimeFiles) copy(path.join(projectRoot, file), path.join(output, file));
    const readme = fs.readFileSync(path.join(projectRoot, 'packaging', 'README.md'), 'utf8');
    fs.writeFileSync(path.join(output, 'README.md'), readme.replace(/^# .+/, title => title + ' v' + require('../package.json').version));
    copy(path.join(projectRoot, 'packaging', 'INTEGRATION.md'), path.join(output, 'INTEGRATION.md'));
    writeRuntimeDocs(output);
    copy(path.join(projectRoot, 'integrations', 'lidraughts', 'config.yml.example'),
        path.join(output, 'integrations', 'lidraughts', 'config.yml.example'));
    copy(path.join(projectRoot, 'packaging', 'verify-release.js'), path.join(output, 'verify-release.js'));
    copy(path.join(projectRoot, 'packaging', 'cli.js'), path.join(output, 'bin', 'russian-draughts-engine.js'));
    copy(path.join(projectRoot, 'packaging', 'play-cli.js'), path.join(output, 'bin', 'russian-draughts-play.js'));
    fs.chmodSync(path.join(output, 'bin', 'russian-draughts-engine.js'), 0o755);
    fs.chmodSync(path.join(output, 'bin', 'russian-draughts-play.js'), 0o755);
    fs.chmodSync(path.join(output, 'lidraughts.js'), 0o755);

    const sourcePackage = JSON.parse(fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
    fs.writeFileSync(path.join(output, 'package.json'), JSON.stringify(releasePackage(sourcePackage), null, 2) + '\n');

    const gates = { ...sourceGates,
        book: copyGatedAsset(sourceGates.book, 'book', output),
        eval: copyGatedAsset(sourceGates.eval, 'eval', output),
        tablebase: copyTablebaseAsset(sourceGates.tablebase, output),
        threads: { ...sourceGates.threads } };
    fs.writeFileSync(path.join(output, 'release-gates.json'), JSON.stringify(gates, null, 2) + '\n');
    fs.writeFileSync(path.join(output, 'FEATURES.md'), featureDocument(gates));

    const files = {};
    for (const file of walk(output).filter(file => file !== 'manifest.json').sort())
        files[file] = hashFile(path.join(output, file));
    const buildId = crypto.createHash('sha256').update(JSON.stringify(files)).digest('hex');
    const manifest = { format: 'js-russian-draughts-release-v1', name: sourcePackage.name,
        version: sourcePackage.version, buildId, node: sourcePackage.engines?.node || '>=20',
        gates: { book: gates.book.enabled, eval: gates.eval.enabled,
            tablebase: gates.tablebase.enabled, threads: gates.threads.enabled }, files };
    fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return { output, manifest };
}

function main() {
    const options = parseArgs(process.argv.slice(2)), result = build(options);
    if (options.smoke) {
        const smoke = spawnSync(process.execPath, [path.join(projectRoot, 'tools', 'smoke-release.js'), result.output],
            { cwd: projectRoot, encoding: 'utf8' });
        if (smoke.stdout) process.stdout.write(smoke.stdout);
        if (smoke.status !== 0) throw new Error(smoke.stderr || `Release smoke test exited ${smoke.status}`);
    }
    console.log(JSON.stringify({ output: result.output, version: result.manifest.version,
        buildId: result.manifest.buildId, files: Object.keys(result.manifest.files).length,
        gates: result.manifest.gates }, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { build, parseArgs, assertSafeOutput, runtimeFiles, copyTablebaseAsset };
