'use strict';
const fs = require('node:fs');
const { digest } = require('./parallel-match');
const previous = JSON.parse(fs.readFileSync('reports/selective-server-20261226/reports/selective-v1/campaign.json', 'utf8'));
const excluded = new Set(JSON.parse(fs.readFileSync('reports/selective-exclude.json', 'utf8')));
if (digest(previous.openings) !== previous.openingsSha256 || previous.openings.length !== 500)
    throw Error('Unexpected previous campaign');
for (const x of previous.openings) excluded.add(x.fen);
if (excluded.size !== 1497) throw Error('Unexpected exclusion count');
fs.writeFileSync('reports/tt-exclude.json', JSON.stringify([...excluded]));
