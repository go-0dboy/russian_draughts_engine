'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseManifest, COMPACT_FORMAT, denseSlotCount } = require('../tablebase-set.js');
const { RULES_REVISION } = require('../tablebase.js');
const { MAX_PIECES } = require('./tablebase-resources.js');
const projectRoot = path.resolve(__dirname, '..');

function args(argv) {
    const result = {};
    for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) result[argv[i].slice(2)] = argv[++i];
    return result;
}
function read(file) {
    if (!file || !fs.existsSync(file)) return null;
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (_) { return null; }
}
function hashFile(filename) {
    const hash = crypto.createHash('sha256'), fd = fs.openSync(filename, 'r'), buffer = Buffer.allocUnsafe(1024 * 1024);
    try { let count; while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, count)); }
    finally { fs.closeSync(fd); }
    return hash.digest('hex');
}
function accepted(report) { return report?.format === 'js-russian-draughts-sprt-v2'
    && report.rulesRevision === RULES_REVISION
    && report.openingSplit?.mode === 'validation' && report.sprt?.status === 'accepted-h1'; }

function preferLargerTablebase(gates, preferred) {
    if (preferred?.tablebase?.enabled
        && preferred.tablebase.maxPieces > (gates?.tablebase?.maxPieces || 0))
        return { ...gates, tablebase: preferred.tablebase };
    return gates;
}

function projectAssetPath(file) {
    const relative = path.relative(projectRoot, file);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..') return file;
    return relative.split(path.sep).join('/');
}

function build(options) {
    const bookReport = read(options.bookReport), evalReport = read(options.evalReport), parallel = read(options.parallelReport);
    const tablebaseReport = read(options.tablebaseReport);
    const validation = read(options.validationReport), tactical = read(options.tacticalReport);
    const bookFile = options.bookFile && path.resolve(options.bookFile);
    const evalFile = options.evalFile && path.resolve(options.evalFile);
    const evalBaselineFile = options.evalBaselineFile && path.resolve(options.evalBaselineFile);
    const tablebaseFile = options.tablebaseFile && path.resolve(options.tablebaseFile);
    const bookData = bookFile && fs.existsSync(bookFile) ? read(bookFile) : null;
    const bookPass = accepted(bookReport) && bookReport.kind === 'book' && bookFile && fs.existsSync(bookFile)
        && bookReport.candidate === path.basename(bookFile)
        && bookReport.candidateSha256 === hashFile(bookFile)
        && bookData?.rulesRevision === RULES_REVISION
        && bookData?.trainingSplit?.mode === 'train'
        && bookData.trainingSplit.validationModulo === bookReport.openingSplit.validationModulo
        && bookData.trainingSplit.validationFold === bookReport.openingSplit.validationFold;
    const nnueValidationPass = validation?.format === 'js-russian-draughts-nnue-validation-v1'
        && validation.rulesRevision === RULES_REVISION
        && validation.positions >= 1000 && validation.model && evalFile
        && path.basename(validation.model) === path.basename(evalFile)
        && validation.improvementVsZero > 0 && validation.improvementVsClassical > 0;
    const psqtValidationPass = validation?.format === 'js-russian-draughts-psqt-validation-v1'
        && validation.rulesRevision === RULES_REVISION && validation.samples >= 1000 && validation.model && evalFile
        && path.basename(validation.model) === path.basename(evalFile)
        && validation.improvement?.mse > 0 && validation.improvement?.mae > 0;
    const strategicValidationPass = validation?.format === 'js-russian-draughts-strategic-validation-v1'
        && validation.rulesRevision === RULES_REVISION && validation.model && evalFile
        && path.basename(validation.model) === path.basename(evalFile)
        && validation.targets?.samples >= 1000
        && validation.targets.improvement?.mse > 0
        && validation.targets.improvement?.mae > -0.01
        && validation.policy?.positions >= 10000 && validation.policy?.visits >= 10000
        && validation.policy.relativeImprovement > 0;
    const validationPass = nnueValidationPass || psqtValidationPass || strategicValidationPass;
    const tacticalPass = tactical?.format === 'js-russian-draughts-tactical-report-v1'
        && tactical.rulesRevision === RULES_REVISION && tactical.ok === true
        && tactical.evalFile === path.basename(evalFile);
    const evalData = evalFile && fs.existsSync(evalFile) ? read(evalFile) : null;
    const evalSha256 = evalData ? hashFile(evalFile) : null;
    const strategicSpeedPass = evalData?.format === 'js-russian-draughts-strategic-v1'
        && evalReport?.speed?.candidate?.nps >= 250000
        && evalReport.speed.candidate.nps >= evalReport.speed.baseline.nps * 0.35;
    const evalSpeedPass = strategicSpeedPass
        || evalReport?.speed?.candidate?.nps >= evalReport?.speed?.baseline?.nps * 0.95;
    const evalBaselinePass = !evalBaselineFile || fs.existsSync(evalBaselineFile)
        && evalReport?.baseline === path.basename(evalBaselineFile)
        && evalReport?.baselineSha256 === hashFile(evalBaselineFile);
    const evalTimePass = !options.evalTimeMs || evalReport?.timeMs === options.evalTimeMs
        && evalReport.openingSplit?.uniquePositions === true && evalReport.skipForcedSearch === true
        && evalReport.sprt?.games % 2 === 0;
    const evalPass = accepted(evalReport) && evalReport.kind === 'eval' && evalFile && fs.existsSync(evalFile)
        && evalData?.rulesRevision === RULES_REVISION
        && evalReport.candidate === path.basename(evalFile)
        && evalReport.candidateSha256 === evalSha256
        && validation?.modelSha256 === evalSha256 && tactical?.evalSha256 === evalSha256
        && validationPass && tacticalPass && evalSpeedPass && evalBaselinePass && evalTimePass;
    const threadsPass = parallel?.format === 'js-russian-draughts-parallel-gate-v3'
        && parallel.rulesRevision === RULES_REVISION
        && parallel.mode === 'root-work-stealing' && parallel.passed === true
        && Number.isInteger(parallel.runs) && parallel.runs >= 3
        && parallel.configuration?.book === false
        && Number.isFinite(parallel.minimumSpeedup) && parallel.minimumSpeedup >= 1.05
        && [11, 12, 13].every(depth => parallel.records?.some(record => record.depth === depth
            && record.completed === true && record.sameMove === true && record.sameScore === true
            && Number.isFinite(record.speedup) && record.speedup >= 1.05));
    const tablebaseHash = tablebaseFile && fs.existsSync(tablebaseFile) ? hashFile(tablebaseFile) : '';
    const legacyTablebasePass = tablebaseReport?.format === 'js-russian-draughts-tablebase-verification-v1'
        && tablebaseReport.rulesRevision === RULES_REVISION
        && tablebaseReport.valid === true && tablebaseReport.maxPieces >= 2
        && tablebaseReport.positions > 0 && tablebaseReport.edges > 0
        && tablebaseFile && path.basename(tablebaseFile) === tablebaseReport.file
        && tablebaseReport.sha256 === tablebaseHash;
    let setTablebasePass = false;
    if (tablebaseReport?.format === 'js-russian-draughts-tablebase-set-verification-v2'
        && tablebaseReport.rulesRevision === RULES_REVISION
        && tablebaseReport.valid === true && tablebaseReport.maxPieces >= 2
        && tablebaseReport.positions > 0 && tablebaseReport.edges > 0 && tablebaseFile
        && path.basename(tablebaseFile) === tablebaseReport.manifest
        && tablebaseReport.manifestSha256 === tablebaseHash) {
        let manifest = null;
        try { manifest = parseManifest(read(tablebaseFile), tablebaseFile); } catch (_) {}
        const reportEntries = Array.isArray(tablebaseReport.shards) ? tablebaseReport.shards.filter(Boolean) : [];
        const reportShards = new Map(reportEntries.map(shard => [shard.file, shard]));
        const verification = tablebaseReport.verification;
        const equivalencePass = verification === undefined || (
            verification?.method === 'dense-equivalence-v1'
            && /^[a-f0-9]{64}$/.test(verification.sourceReportSha256)
            && /^[a-f0-9]{64}$/.test(verification.sourceManifestSha256)
            && verification.sourceManifestSha256 === manifest?.sourceManifestSha256
            && Number.isSafeInteger(verification.comparedSlots)
            && verification.comparedSlots === [...reportShards.values()].reduce((sum, shard) => sum + shard.slots, 0)
            && manifest.shards.every(shard => shard.format === COMPACT_FORMAT && Number.isInteger(shard.pieces)
                && shard.pieces >= 1 && shard.pieces <= MAX_PIECES && /^[a-f0-9]{64}$/.test(shard.sourceSha256)
                && reportShards.get(shard.file)?.slots === denseSlotCount(shard.pieces)));
        const coverage = new Set();
        for (const shard of manifest?.shards || []) {
            const min = shard.minPieces || shard.pieces, max = shard.maxPieces || shard.pieces;
            for (let pieces = min; pieces <= max; pieces++) coverage.add(pieces);
        }
        setTablebasePass = equivalencePass && manifest?.format === 'js-russian-draughts-tablebase-set-v2'
            && manifest.maxPieces === tablebaseReport.maxPieces && manifest.shards.length > 0
            && reportShards.size === manifest.shards.length
            && Array.from({ length: manifest.maxPieces }, (_, index) => index + 1)
                .every(pieces => coverage.has(pieces))
            && manifest.shards.every(shard => {
                const report = reportShards.get(shard.file);
                const filename = path.resolve(path.dirname(tablebaseFile), shard.file);
                return report && fs.existsSync(filename) && report.sha256 === shard.sha256
                    && report.bytes === shard.bytes && fs.statSync(filename).size === shard.bytes
                    && hashFile(filename) === shard.sha256;
            });
    }
    const tablebasePass = legacyTablebasePass || setTablebasePass;
    return { format: 'js-russian-draughts-release-gates-v1', generatedAt: new Date().toISOString(),
        book: { enabled: Boolean(bookPass), file: bookPass ? bookFile : '',
            sha256: bookPass ? hashFile(bookFile) : '',
            gate: bookPass ? 'SPRT accepted H1' : 'closed: requires accepted book SPRT' },
        eval: { enabled: Boolean(evalPass), file: evalPass ? evalFile : '',
            sha256: evalPass ? hashFile(evalFile) : '',
            gate: evalPass ? `holdout + tactical + ${strategicValidationPass ? 'strategic >=0.35x and >=250k' : '>=0.95x'} NPS + SPRT accepted H1`
                : 'closed: requires holdout gains, tactical pass, format-specific speed floor, and accepted eval SPRT' },
        tablebase: { enabled: Boolean(tablebasePass), file: tablebasePass ? tablebaseFile : '',
            sha256: tablebasePass ? tablebaseHash : '',
            kind: setTablebasePass ? 'set-v2' : legacyTablebasePass ? 'legacy-v1' : '',
            maxPieces: tablebasePass ? tablebaseReport.maxPieces : 0,
            gate: tablebasePass
                ? `${tablebaseReport.verification ? 'verified dense WDL/DTM and full compact equivalence' : 'exhaustive WDL/DTM verification'} through ${tablebaseReport.maxPieces} pieces: ${tablebaseReport.positions} positions, ${tablebaseReport.edges} edges`
                : 'closed: requires exhaustive WDL/DTM verification and matching SHA-256' },
        threads: { enabled: Boolean(threadsPass), default: threadsPass ? Math.min(4, parallel.threads) : 1,
            max: 32, mode: 'root', gate: threadsPass
                ? `depths 11-13, minimum ${parallel.minimumSpeedup.toFixed(3)}x`
                : 'closed: requires v3 matched configuration, completed depths 11-13, same moves/scores, and >=1.05x' } };
}

function main() {
    const cli = args(process.argv.slice(2)), output = path.resolve(cli.output || 'release-gates.json');
    const options = { bookReport: cli['book-report'] && path.resolve(cli['book-report']),
        evalReport: cli['eval-report'] && path.resolve(cli['eval-report']),
        validationReport: cli['validation-report'] && path.resolve(cli['validation-report']),
        tacticalReport: cli['tactical-report'] && path.resolve(cli['tactical-report']),
        evalBaselineFile: cli['eval-baseline-file'],
        evalTimeMs: cli['eval-time-ms'] === undefined ? undefined : Number(cli['eval-time-ms']),
        parallelReport: cli['parallel-report'] && path.resolve(cli['parallel-report']),
        tablebaseReport: cli['tablebase-report'] && path.resolve(cli['tablebase-report']),
        bookFile: cli['book-file'], evalFile: cli['eval-file'], tablebaseFile: cli['tablebase-file'] };
    if (options.evalTimeMs !== undefined && !(Number.isFinite(options.evalTimeMs) && options.evalTimeMs > 0))
        throw new RangeError('--eval-time-ms must be finite and positive');
    let gates = build(options);
    if (cli['prefer-tablebase-report'] && cli['prefer-tablebase-file']) {
        const preferred = build({ ...options,
            tablebaseReport: path.resolve(cli['prefer-tablebase-report']),
            tablebaseFile: cli['prefer-tablebase-file'] });
        gates = preferLargerTablebase(gates, preferred);
    }
    for (const gate of [gates.book, gates.eval, gates.tablebase]) {
        if (gate.file) gate.file = projectAssetPath(gate.file);
    }
    const temp = output + '.tmp'; fs.writeFileSync(temp, JSON.stringify(gates, null, 2) + '\n'); fs.renameSync(temp, output);
    console.log(JSON.stringify(gates, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { build, accepted, preferLargerTablebase, projectAssetPath };
