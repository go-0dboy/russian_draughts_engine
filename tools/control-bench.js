'use strict';
const {Engine}=require('../engine');
const {cases}=require('../test/control-v1.json');
const assert=require('node:assert/strict');
const depth=Number(process.argv[2]||8);
assert.ok(Number.isInteger(depth)&&depth>0&&depth<=64);
for(const enabled of [false,true]){
    const e=new Engine({book:false,hashMb:4,searchOptions:{profile:'timed'},
        ...(enabled?{tablebaseFile:'tablebases/endgames-compact/tablebases.json'}:{tablebase:false})});
    if(enabled) assert.equal(e.tablebase.maxPieces,4);
    const groups={};
    for(const x of cases){
        e.setPosition(x.fen);
        e.searcher.clear();
        const r=e.search({depth});
        const m=x.lines.find(y=>y.lo===r.moveLo&&y.hi===r.moveHi);
        assert.ok(m);
        const g=groups[x.kind]??={total:0,losses:0,unlabelled:0};
        g.total++;
        if(x.wdl===null) g.unlabelled++;
        else if(m.wdl<x.wdl) g.losses++;
    }
    console.log({enabled,depth,groups});
}
