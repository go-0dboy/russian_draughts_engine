'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { resolveSearchParameters } = require('../search-params.js');
const { loadReleaseGates } = require('../release-gates.js');
const { RULES_REVISION } = require('../tablebase.js');

function sha256(filename) { return crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex'); }

function promote(reportFile, candidateFile, targetFile) {
    const report = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
    const targetHash = sha256(targetFile), candidateHash = sha256(candidateFile);
    if (report.format !== 'js-russian-draughts-sprt-v2' || report.kind !== 'search')
        throw new Error('Search promotion requires a search SPRT v2 report');
    if (report.sprt?.status !== 'accepted-h1') throw new Error(`Search gate is closed: ${report.sprt?.status || 'missing status'}`);
    if (report.rulesRevision !== RULES_REVISION || report.openingSplit?.mode !== 'validation')
        throw new Error('Search promotion requires a validation match under the current rules');
    const evalGate = loadReleaseGates().eval;
    if (evalGate.enabled && report.evalSha256 !== sha256(path.resolve(__dirname, '..', evalGate.file)))
        throw new Error('Active evaluation does not match the search SPRT report');
    if (!(report.timeMs >= 50)) throw new Error('Search promotion requires a fixed-time match of at least 50 ms/move');
    if (report.candidateSha256 !== candidateHash) throw new Error('Candidate SHA-256 does not match the SPRT report');
    if (report.baselineSha256 !== targetHash) throw new Error('Active search config is not the tested baseline');
    const baselineNps = report.speed?.baseline?.nps || 0, candidateNps = report.speed?.candidate?.nps || 0;
    if (!baselineNps || candidateNps / baselineNps < 0.5)
        throw new Error(`Search speed gate is closed: candidate/baseline=${baselineNps ? (candidateNps / baselineNps).toFixed(3) : 'unknown'}`);
    const params = resolveSearchParameters(JSON.parse(fs.readFileSync(candidateFile, 'utf8')));
    const promoted = { format: 'js-russian-draughts-search-v4', version: 4, ...params };
    const temp = targetFile + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(promoted, null, 2) + '\n'); fs.renameSync(temp, targetFile);
    return { target: targetFile, sha256: sha256(targetFile), games: report.sprt.games,
        score: report.sprt.score, llr: report.sprt.llr, speedRatio: candidateNps / baselineNps };
}

function main() {
    const report = path.resolve(process.argv[2] || 'reports/sprt-search-spsa-v1.json');
    const candidate = path.resolve(process.argv[3] || 'tuning/search-spsa-v1/candidate.json');
    const target = path.resolve(process.argv[4] || 'config/search-config.json');
    console.log(JSON.stringify(promote(report, candidate, target), null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { promote };
