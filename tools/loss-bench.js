'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const { formatPosition } = require('../notation');
const { promising } = require('./verify-losses');

function bench(file,depth,evalFile,searchFile) {
    assert.ok(Number.isInteger(depth) && depth>0 && depth<=64);
    const engine=new Engine({book:false,hashMb:16,evalFile,
        searchOptions:searchFile ? JSON.parse(fs.readFileSync(searchFile)) : {},
        tablebaseFile:'tablebases/endgames-compact/tablebases.json'});
    assert.equal(engine.tablebase?.maxPieces,4);
    const rows=fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(s=>JSON.parse(s));
    assert.ok(rows.length,'No examples yet');
    let matched=0, repeated=0, nodes=0, gap=0;
    for(const x of rows) {
        assert.ok(promising(x) && x.reviewDepth===x.depth+3);
        engine.setPosition(x.opening);
        for(const [lo,hi] of x.prefix) engine.position.doMove64(lo,hi);
        assert.equal(formatPosition(engine.position),x.fen);
        engine.searcher.clear();
        const r=engine.search({depth});
        const line=x.lines.find(m=>m.lo===r.moveLo && m.hi===r.moveHi);
        assert.ok(line);
        const delta=Math.max(...x.lines.map(m=>m.values[1].score))-line.values[1].score;
        if (!delta) matched++;
        if (r.moveLo===x.lo && r.moveHi===x.hi) repeated++;
        gap+=Math.min(500,delta);
        nodes+=r.nodes;
    }
    return {file,depth,evalFile,searchFile,count:rows.length,matched,repeated,meanClippedGap:gap/rows.length,nodes};
}
if(require.main===module) {
    const [file,d='12',model='models/eval-strategic-domain-v1.json',search]=process.argv.slice(2);
    console.log(bench(file,Number(d),model,search));
}
module.exports={bench};
