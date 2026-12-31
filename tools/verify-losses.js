'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');

// Only prioritize alternatives that might actually save the game.
function promising(x) {
    return x.stable && winner(x).values.every(v => v.score >= -50);
}
function winner(x) {
    return x.lines.reduce((a,b)=>a.values[1].score>=b.values[1].score?a:b);
}
function main() {
    const { review } = require('./review-losses');
    const file=process.argv[2];
    const input=JSON.parse(fs.readFileSync(file));
    const depth=Number(process.argv[3] || 18);
    assert.ok(Number.isInteger(depth) && depth>input.depth && depth<=64);
    const engine=new Engine({book:false,hashMb:16,evalFile:input.model,
        tablebaseFile:'tablebases/endgames-compact/tablebases.json'});
    assert.equal(engine.tablebase?.maxPieces,4);
    const results=[];
    for (const x of input.results.filter(promising)) {
        const row=review(engine,x,depth);
        const same=winner(row).lo===winner(x).lo && winner(row).hi===winner(x).hi && promising(row);
        results.push({...row,same});
        console.log(x.player,x.pair,x.played,row.best,row.gaps,same);
    }
    fs.writeFileSync(file+'.depth-'+depth+'.json',JSON.stringify({key:input.key,depth,results}));
}
if(require.main===module) main();
module.exports={promising};
