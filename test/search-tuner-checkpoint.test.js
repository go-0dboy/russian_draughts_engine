'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { compatible, checkpointIdentity, incompatibilities, sha256Stream, codeSha256, parseArgs } = require('../tools/tune-search-spsa.js');
const options = { games: 200, timeMs: 250, groups: ['history'], seed: 1,
    gain: 3, workers: 4, skipForcedSearch: true };
const hashes = ['baseline', 'eval', 'pdn', 'code'];

test('legacy checkpoint cannot silently resume with another experiment', () => {
    const options = { games: 200, timeMs: 250, groups: ['history'], seed: 1,
        gain: 3, workers: 4, skipForcedSearch: true };
    const state = { format: 'js-russian-draughts-search-spsa-state-v1',
        baselineSha256: 'baseline', evalSha256: 'eval', ...options };
    assert.equal(compatible(state, { ...options, seed: 999 }, 'baseline', 'eval', 'pdn'), false);
});

test('checkpoint identity checks every experimental input and reports the mismatch', () => {
    const state = checkpointIdentity(options, ...hashes);
    assert.equal(compatible(state, options, ...hashes), true);
    for (const [field, value] of Object.entries({ seed: 2, gain: 4, games: 202,
        timeMs: 251, groups: ['lmr'], workers: 2, skipForcedSearch: false })) {
        const changed = { ...options, [field]: value };
        assert.equal(compatible(state, changed, ...hashes), false, field);
        assert.deepEqual(incompatibilities(state, changed, ...hashes),
            [field === 'workers' ? 'harnessWorkers' : field]);
    }
    for (let index = 0; index < hashes.length; index++) {
        const changed = [...hashes]; changed[index] += '-changed';
        assert.equal(compatible(state, options, ...changed), false);
    }
    for (const field of Object.keys(state)) {
        const incomplete = { ...state }; delete incomplete[field];
        assert.equal(compatible(incomplete, options, ...hashes), false, field);
    }
    assert.equal(compatible(state, options, ...hashes.slice(0, 2)), false);
});

test('relocation and extending total iterations do not change experiment identity', () => {
    const state = checkpointIdentity(options, ...hashes);
    assert.equal(compatible(state, { ...options, iterations: 160, resume: true,
        pdn: '/new/copy.pdn', baseline: '/new/base.json', evalFile: '/new/eval.json',
        outputDir: '/new/output' }, ...hashes), true);
});

test('dataset fingerprint detects content changes, not filename changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuner-hash-'));
    const first = path.join(dir, 'a.pdn'), second = path.join(dir, 'b.pdn');
    const data = Buffer.alloc(200000, 42);
    fs.writeFileSync(first, data); fs.writeFileSync(second, data);
    assert.equal(await sha256Stream(first), crypto.createHash('sha256').update(data).digest('hex'));
    assert.equal(await sha256Stream(first), await sha256Stream(second));
    fs.appendFileSync(second, '\n');
    assert.notEqual(await sha256Stream(first), await sha256Stream(second));
    await assert.rejects(sha256Stream(path.join(dir, 'missing.pdn')), /ENOENT/);
});

test('CLI refuses legacy resume and accidental overwrite without touching results', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuner-resume-'));
    const output = path.join(dir, 'output'); fs.mkdirSync(output);
    const pdn = path.join(dir, 'input.pdn'); fs.writeFileSync(pdn, '*\n');
    const stateFile = path.join(output, 'state.json');
    const original = JSON.stringify({ format: 'js-russian-draughts-search-spsa-state-v1', completedIterations: 6 });
    fs.writeFileSync(stateFile, original);
    const candidate = path.join(output, 'candidate.json'); fs.writeFileSync(candidate, 'preserve me');
    const args = [require.resolve('../tools/tune-search-spsa.js'), '--pdn', pdn, '--output-dir', output];
    for (const extra of [[], ['--resume']]) {
        const result = spawnSync(process.execPath, [...args, ...extra], {
            cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000 });
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, extra.length ? /incompatible:.*pdnSha256/ : /not empty/);
        assert.equal(fs.readFileSync(stateFile, 'utf8'), original);
        assert.equal(fs.readFileSync(candidate, 'utf8'), 'preserve me');
        assert.deepEqual(fs.readdirSync(output).sort(), ['candidate.json', 'state.json']);
    }
});

test('tuner rejects nonfinite controls and keeps the safe preset unchanged', () => {
    for (const flag of ['--gain', '--time-ms', '--games', '--seed'])
        assert.throws(() => parseArgs([flag, 'Infinity']), /finite/);
    const preset = require('../package.json').scripts['search:tune:safe'];
    assert.match(preset, /--iterations 80/); assert.match(preset, /--games 200/);
    assert.match(preset, /--time-ms 250/); assert.match(preset, /--workers 4/);
});

test('standard tuning commands share the new campaign and never target legacy results', () => {
    const scripts = require('../package.json').scripts;
    const safe = scripts['search:tune:safe'].split(/\s+/);
    const parsed = parseArgs(safe.slice(2));
    const directory = 'tuning/search-spsa-pairs-v1';
    const candidate = `${directory}/candidate.json`;
    const report = 'reports/sprt-search-spsa-pairs-v1.json';
    assert.equal(parsed.outputDir, path.resolve(directory));
    assert.equal(parseArgs([]).outputDir, parsed.outputDir);
    assert.equal(parsed.resume, true);
    const validate = scripts['search:tune:validate'].split(/\s+/);
    const promote = scripts['search:tune:promote'].split(/\s+/);
    assert.equal(validate[3], candidate);
    assert.equal(validate[7], report);
    assert.equal(promote[2], report);
    assert.equal(promote[3], candidate);
    const experimental = parseArgs(scripts['search:tune:experimental'].split(/\s+/).slice(2));
    assert.equal(experimental.baseline, path.resolve(candidate));
    assert.equal(experimental.outputDir, path.resolve('tuning/search-spsa-experimental-pairs-v1'));
    for (const name of ['safe', 'validate', 'promote', 'experimental'])
        assert.doesNotMatch(scripts[`search:tune:${name}`], /(?:tuning\/search-spsa-v1|reports\/sprt-search-spsa-v1\.json)/);
});

test('CLI accepts a verified completed checkpoint without rerunning games', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuner-verified-'));
    const pdn = path.join(dir, 'input.pdn'); fs.writeFileSync(pdn, '*\n');
    const output = path.join(dir, 'output'); fs.mkdirSync(output);
    const args = ['--pdn', pdn, '--output-dir', output, '--resume', '--iterations', '1'];
    const parsed = parseArgs(args);
    const state = { ...checkpointIdentity(parsed, await sha256Stream(parsed.baseline),
        await sha256Stream(parsed.evalFile), await sha256Stream(pdn), codeSha256()),
        completedIterations: 1, trials: [{ iteration: 1 }],
        theta: require('../search-params.js').resolveSearchParameters({}) };
    const stateFile = path.join(output, 'state.json');
    const original = JSON.stringify(state); fs.writeFileSync(stateFile, original);
    const result = spawnSync(process.execPath, [require.resolve('../tools/tune-search-spsa.js'), ...args],
        { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).completedIterations, 1);
    assert.ok(JSON.parse(result.stdout).next.includes(`reports/sprt-${path.basename(output)}.json`));
    assert.equal(fs.readFileSync(stateFile, 'utf8'), original);
    assert.ok(fs.existsSync(path.join(output, 'candidate.json')));
    // Changing data at the same path must stop before rewriting the candidate.
    const candidate = fs.readFileSync(path.join(output, 'candidate.json'), 'utf8');
    fs.appendFileSync(pdn, '\n');
    const mismatch = spawnSync(process.execPath, [require.resolve('../tools/tune-search-spsa.js'), ...args],
        { cwd: path.resolve(__dirname, '..'), encoding: 'utf8', timeout: 10000 });
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /incompatible: pdnSha256/);
    assert.equal(fs.readFileSync(path.join(output, 'candidate.json'), 'utf8'), candidate);
});
