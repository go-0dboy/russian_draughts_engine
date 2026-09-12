'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function identity(options, workers) {
    const fields = ['kind', 'candidateSha256', 'baselineSha256', 'evalSha256', 'depth',
        'timeMs', 'maxGames', 'openingPly', 'maxPly', 'seed', 'openingSplit',
        'skipForcedSearch', 'elo0', 'elo1', 'alpha', 'beta', 'checkpointContext'];
    return digest({ format: 'dynamic-pair-queue-v1', workers, node: process.version,
        platform: process.platform, arch: process.arch,
        options: Object.fromEntries(fields.map(key => [key, options[key] ?? null])),
        openings: options.openingsData });
}

function validatePair(report, index, options) {
    if (!report || !Array.isArray(report.games) || report.games.length !== 2)
        throw new Error(`Invalid completed pair ${index}`);
    let wins = 0, draws = 0, losses = 0;
    for (let reverse = 0; reverse < 2; reverse++) {
        const game = report.games[reverse];
        if (game.candidateColor !== (reverse ? 'black' : 'white') || ![0, 0.5, 1].includes(game.points)
            || game.openingSourceGame !== options.openingsData[index].sourceGame)
            throw new Error(`Invalid color/result/source in pair ${index}`);
        if (game.points === 1) wins++; else if (game.points === 0) losses++; else draws++;
    }
    if (report.wins !== wins || report.draws !== draws || report.losses !== losses)
        throw new Error(`Invalid totals in pair ${index}`);
    for (const key of ['baseline', 'candidate']) for (const field of ['searches', 'nodes', 'ms'])
        if (!Number.isFinite(report.speed?.[key]?.[field]) || report.speed[key][field] < 0)
            throw new Error(`Invalid speed in pair ${index}`);
}

function loadPairs(filename, expected, options) {
    const pairs = new Array(options.openingsData.length).fill(null);
    if (!filename || !fs.existsSync(filename)) return pairs;
    const saved = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (saved.format !== 'js-russian-draughts-pairs-v1' || saved.identity !== expected || !Array.isArray(saved.pairs))
        throw new Error('Pair checkpoint is incompatible; existing file was not changed');
    for (const item of saved.pairs) {
        if (!Number.isInteger(item.index) || item.index < 0 || item.index >= pairs.length || pairs[item.index]
            || item.sha256 !== digest(item.report)) throw new Error('Corrupt or duplicate pair checkpoint');
        validatePair(item.report, item.index, options);
        pairs[item.index] = item.report;
    }
    return pairs;
}

function savePairs(filename, expected, pairs) {
    if (!filename) return;
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    const data = { format: 'js-russian-draughts-pairs-v1', identity: expected,
        pairs: pairs.flatMap((report, index) => report ? [{ index, report, sha256: digest(report) }] : []) };
    const temp = `${filename}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(data) + '\n');
    fs.renameSync(temp, filename);
}

module.exports = { identity, loadPairs, savePairs, validatePair };
