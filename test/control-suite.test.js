'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {parsePosition}=require('../notation');
const {moves,key}=require('../tools/promotion-suite');
const {quotas}=require('../tools/control-suite');
const {sha256}=require('../tools/sprt-match');
const {TablebaseSet}=require('../tablebase-set');
const data=require('./control-v1.json');
const manifest='tablebases/endgames-large/tablebases.json';
test('control v1 is frozen, unique under rotation and balanced',()=>{
    assert.equal(sha256('test/control-v1.json'),'54439bf3307c124152ddc30c14a8767f5e068e9d7c26144e0a320c5be3d08bf7');
    assert.equal(new Set(data.cases.map(x=>key(x.fen))).size,340);
    for(const [kind,n] of Object.entries(quotas)) for(const side of [0,1])
        assert.equal(data.cases.filter(x=>x.kind===kind && x.side===side).length,n/2);
    for(const x of data.cases){
        const p=parsePosition(x.fen);
        assert.equal(p.sideToMove,x.side);
        assert.ok(x.lines.length>=2);
        assert.deepEqual(moves(p).map(m=>[m.lo,m.hi]),x.lines.map(m=>[m.lo,m.hi]));
        if(x.kind==='blockade') assert.ok(x.wdl===null && x.lines.every(m=>m.wdl===null));
        else assert.ok(x.lines.some(m=>m.wdl!==x.wdl));
    }
});
test('control v1 verifies every labelled move and five-piece transitions',{
    skip:!fs.existsSync(manifest)||require('../'+manifest).shards.some(x=>!fs.existsSync('tablebases/endgames-large/'+x.file))
},()=>{
    assert.equal(sha256(manifest),data.manifest);
    const tb=TablebaseSet.load(manifest);
    let count=0,four=0;
    try{
        for(const x of data.cases){
            if(x.wdl===null) continue;
            const p=parsePosition(x.fen);
            if(x.kind==='transition') assert.equal(p.pieceCount[0]+p.pieceCount[1],5);
            else assert.equal(tb.probeScore(p).wdl,x.wdl);
            for(const m of x.lines){
                p.doMove64(m.lo,m.hi);
                const child=tb.probeScore(p);
                assert.equal(-child.wdl||0,m.wdl);
                if(x.kind==='transition' && child.pieces===4) four++;
                p.undoMove();
            }
            assert.equal(Math.max(...x.lines.map(m=>m.wdl)),x.wdl);
            count++;
        }
        assert.equal(count,300);
        assert.ok(four>=55);
    }finally{tb.close();}
});
