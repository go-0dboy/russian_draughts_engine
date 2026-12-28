'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const engine = () => new Engine({book:false,tablebase:false,hashMb:1});
for(const [fen,line] of [
    ['W:WKa1:BKh6','a1-h8 h6-f8 h8-f6 f8-d6 f6-h8 d6-b8 h8-g7 b8-a7 g7-h8 a7-b6 h8-g7'],
    ['W:WKa1:BKb8,Kd8,Kf8','a1-h8 b8-a7 h8-e5 d8-e7 e5-h8 f8-h6 h8-e5 a7-b8 e5-h8 b8-c7 h8-g7']
]) test('five complete moves and undo '+fen,()=>{
    const e=engine();
    e.setPosition(fen);
    for(const [i,m] of line.split(' ').entries()){
        assert.ok(e.makeMove(m));
        assert.equal(e.status('local').over,i>=9);
        assert.equal(e.status().over,false);
    }
    e.position.undoMove();
    e.position.undoMove();
    assert.equal(e.status('local').over,false);
});
for(const [fen,n] of [
    ['W:WKa1,c3:BKh6,b6',60],
    ['W:WKa1,c3,e3:BKh6,b6,d6',120]
]) test('unchanged material clock '+n,()=>{
    const e=engine();
    const p=e.setPosition(fen);
    // Isolate the material counter from king-only and repetition clocks.
    for(const i of [n-1,n,n+1]){
        p._historyPly=i;
        p.reversiblePly=4;
        assert.equal(e.status('local').over,i>=n);
        assert.equal(e.status().over,false);
    }
    for(const field of ['_histPromo','_histCapturedCount']){
        p[field][1]=1;
        assert.equal(e.status('local').over,false);
        p[field][1]=0;
    }
});
test('diagonal entry resets the short clock, king-only draw still applies',()=>{
    const e=engine(),p=e.setPosition('W:WKa1:BKb8,Kd8,Kf8');
    p._historyPly=10;
    assert.equal(e.status('local').over,false);
    for(const n of [29,30,31]){
        p.reversiblePly=n;
        assert.equal(e.status('local').over,n>=30);
    }
    assert.throws(()=>e.status('invalid'),RangeError);
});
