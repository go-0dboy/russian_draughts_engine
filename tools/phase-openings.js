'use strict';
const fs = require('node:fs');
const { sha256 } = require('./sprt-match');
const model = require('../models/eval-strategic-phase-v1.json');
const file = 'data/nnue/dataset-v2.train.jsonl';
if (sha256(file) !== model.training.train) throw Error('Training set changed');
const excluded = new Set(fs.readFileSync(file,'utf8').trim().split('\n').map(line => JSON.parse(line).fen));
fs.writeFileSync('reports/phase-exclude.json',JSON.stringify([...excluded]));
console.log(excluded.size);
