'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {NnueEvaluator,NnuePosition} = require('../nnue');
const {makeModel,verifyPosition,audit} = require('../tools/nnue-cost');
const {parsePosition,playMoves} = require('../notation');
const {generateAllMoves,MoveList} = require('../movegen');

test('compact q2 agrees with full integer reference through move and undo',()=>{
    const counts=audit(makeModel());
    assert.equal(counts.moves,counts.undo);
    assert(counts.multi && counts.circle && counts.promotions);
});

test('compact frames handle inherited history and reused sibling slots',()=>{
    const e=new NnueEvaluator(makeModel());
    const original=parsePosition('W:Wc3,e3:Be5,g5');
    playMoves(original,['c3-d4','e5:c3']);
    const p=NnuePosition.from(original,e);
    const list=new MoveList();
    for(let i=2;i>=0;i--){
        verifyPosition(p,e);
        generateAllMoves(p,p.sideToMove,list);
        for(let j=0;j<list.count;j++){
            p.doMove64(list.lo[j],list.hi[j]);
            verifyPosition(p,e);
            p.undoMove();
            verifyPosition(p,e);
        }
        if(i) p.undoMove();
    }
    p.initializePosition();
    verifyPosition(p,e);
});

test('combined role and square weights do not wrap at Int16 boundaries',()=>{
    const m=makeModel();
    m.inputWeights.fill(32767);
    m.inputWeights[0]=-32768;
    m.inputWeights[128*m.hidden]=-32768;
    const e=new NnueEvaluator(m);
    assert.equal(e.folded[0],-65536);
    assert.equal(e.folded[1],65534);
    const p=new NnuePosition(e);
    p.initializePosition();
    verifyPosition(p,e);
});
