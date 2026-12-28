'use strict';
const fs = require('node:fs');
const { readGames, replayGame } = require('../pdn');
const { formatPosition } = require('../notation');
const { move64ToString } = require('../movegen');
const { extract } = require('../evaluate-blockade');
const { key } = require('./promotion-suite');
const { sha256 } = require('./sprt-match');

async function main() {
    const corpus = 'data/pdn/russian2012.pdn';
    const cases = [], seen = new Set(), counts = {};
    const extended = process.argv.includes('--extended');
    const quota = extended ? 50 : 10;
    const old = extended ? require('../test/blockade.json').cases : [];
    const previous = new Set(old.map(x => x.gameId));
    const excluded = new Set();
    if (extended) {
        const file = 'data/nnue/dataset-v2.train.jsonl';
        if (sha256(file) !== require('../models/eval-blockade-v1.json').training.train)
            throw Error('Training set changed');
        for (const line of fs.readFileSync(file,'utf8').trim().split('\n')) {
            const fen = JSON.parse(line).fen;
            excluded.add(fen);
            seen.add(key(fen));
        }
        for (const row of old) seen.add(key(row.fen));
    }
    let gameId = 0;
    for await (const game of readGames(corpus)) {
        if (++gameId % 10 !== 1 || game.headers.FEN) continue;
        const batch = [];
        let opening;
        const replay = replayGame(game,(p,m,ply)=>{
            if (extended && ply === 8) opening = formatPosition(p);
            if (previous.has(gameId) || (extended && ply < 8)) return;
            const details = [];
            extract(p,{},details);
            for (const g of details) {
                if (g.color !== p.sideToMove || g.size < 4 || g.cost > 2) continue;
                if (g.capture ? !(m.hi && (g.group & (1 << (m.lo & 31)))) : m.hi) continue;
                const kind = g.capture ? 'capture' : g.safe ? 'oneExit' : 'locked';
                const category = kind + g.color;
                if (counts[category] >= quota) continue;
                batch.push({ gameId, ply: ply+1, kind, fen: formatPosition(p),
                    played: move64ToString(m.lo,m.hi), ...g });
            }
        });
        if (!replay.ok) continue;
        if (previous.has(gameId) && opening) excluded.add(opening);
        batch.sort((a,b)=>Number(a.kind !== 'locked')-Number(b.kind !== 'locked') || b.size-a.size);
        for (const row of batch) {
            const id = key(row.fen);
            if (seen.has(id)) continue;
            seen.add(id);
            const category = row.kind + row.color;
            counts[category] = (counts[category] || 0) + 1;
            if (opening) excluded.add(opening);
            cases.push(row);
            break;
        }
        if (cases.length === quota * 6 && gameId >= Math.max(0,...previous)) break;
    }
    console.log(counts);
    if (cases.length !== quota * 6) throw Error('Insufficient cases');
    if (extended) {
        fs.mkdirSync('reports',{recursive:true});
        fs.writeFileSync('reports/blockade-exclude.json',JSON.stringify([...excluded]));
    }
    fs.writeFileSync(extended ? 'reports/blockade-extended.json' : 'test/blockade.json', JSON.stringify({ pdnSha256: sha256(corpus), cases },null,2)+'\n');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
