'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildBook } = require('../book.js');

async function main() {
    const input = path.resolve(process.argv[2] || 'data/pdn/russian2012.pdn');
    const output = path.resolve(process.argv[3] || 'books/book.json');
    const maxPly = Number(process.argv[4]) || 20;
    const minGames = Number(process.argv[5]) || 3;
    const split = process.argv[6] || 'train';
    const lateFromPly = process.argv[7] == null ? maxPly : Number(process.argv[7]);
    const lateMinGames = process.argv[8] == null ? minGames : Number(process.argv[8]);
    if (!['all', 'train', 'validation'].includes(split)) throw new Error('split must be all, train, or validation');
    const book = await buildBook(input, { maxPly, minGames, lateFromPly, lateMinGames,
        split, validationModulo: 10, validationFold: 0 });
    const temp = output + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(book));
    fs.renameSync(temp, output);
    console.log(`book: ${Object.keys(book.positions).length} positions, ${book.accepted}/${book.eligible} eligible games (${split}) -> ${output}`);
}
main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
