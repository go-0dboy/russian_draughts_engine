'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const { Engine }=require('../engine');
function horizon(fen, enabled, depth=0) {
    const e=new Engine({book:false,tablebase:false,hashMb:1,searchOptions:{quietOffer:enabled}});
    e.setPosition(fen);
    const s=e.searcher, before=e.fen();
    const score=s._negamax(e.position,depth,-1000000,1000000,0,true,0);
    assert.equal(e.fen(),before);
    return {score,count:s.offersSearched,pv:s._getPv(0)};
}
test('offers require one reply capturing the moved piece',()=>{
    assert.equal(horizon('W:Wc3:Be5',true).count,1);
    assert.equal(horizon('W:Wc3:Be5,c5',true).count,1);
    assert.equal(horizon('W:Wc3,g3:Be5,f4',true).count,0);
});
test('one quiet layer only and losing offers cannot replace static score',()=>{
    const fen='W:Wc3:Be5';
    const base=horizon(fen,false);
    assert.equal(base.count,0);
    assert.deepEqual(horizon(fen,true,-1),base);
    assert.equal(horizon(fen,true).score,base.score);
});
test('offer PV includes forced recapture, restores board and ends at next quiet node',()=>{
    const e=new Engine({book:false,tablebase:false,hashMb:1,searchOptions:{quietOffer:true}});
    const fen='W:Wc3,b2,a1:Bg7,e5';
    e.setPosition(fen);
    const s=e.searcher;
    // Isolate tree traversal from future changes to evaluation weights.
    s._staticEval=p=>p.sideToMove===1?-123:0;
    assert.equal(s._negamax(e.position,0,-1000000,1000000,0,true,0),123);
    assert.equal(e.fen(),fen);
    const {formatPdnMove}=require('../notation');
    const line=s._getPv(0).map(({lo,hi})=>{
        const text=formatPdnMove(e.position,lo,hi);
        e.position.doMove64(lo,hi);
        return text;
    });
    assert.deepEqual(line,['c3-d4','e5:c3','b2:d4']);
    assert.equal(s.offersSearched,1);
});
