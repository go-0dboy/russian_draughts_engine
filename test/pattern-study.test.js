'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {errors,select,finalist,summary}=require('../tools/pattern-study');

test('archive score is white-relative and 50 is inclusive',()=>{
    const rows=[{fen:'W:Wc3:Bf6',score:50},{fen:'B:Wc3:Bf6',score:-100}];
    assert.deepEqual(errors(rows,()=>100),{n:2,large:1,rate:.5,mae:25});
});

test('rank by count then MAE with no promotion on ties',()=>{
    const base={large:3,mae:40}, X5={large:2,mae:43};
    assert.equal(finalist({base,X5,F6:{large:3,mae:30}}),'X5');
    assert.equal(finalist({base,X5,F6:{large:2,mae:42}}),'F6');
    assert.equal(finalist({base,X5,F6:X5}),null);
    assert.equal(finalist({base,X5:base,F6:{large:4,mae:20}}),null);
});

test('opening selection is deterministic, excludes forced moves and duplicate families',()=>{
    const rows=[{family:'a',fen:'W:Wc3:Bb4'},{family:'b',fen:'W:Wc3:Bf6'},
        {family:'b',fen:'W:We3:Bf6'},{family:'c',fen:'W:Wg3:Bb6'}];
    const sample=select(rows,2);
    assert.deepEqual(sample,select(rows.reverse(),2));
    assert.deepEqual(new Set(sample.map(x=>x.family)),new Set(['b','c']));
});

test('paired losses require agreement at both depths and overruns are paired',()=>{
    const m=(lo,ms,check)=>({move:[lo,0],ms,check,nodes:100,depth:10});
    const rows=[{base:m(1,385,[0,0]),X5:m(2,386,[-50,-50])},
        {base:m(1,390,[0,0]),X5:m(2,390,[60,49])},
        {base:m(1,200,[0,0]),X5:m(2,200,[50,70])},
        {base:m(1,200),X5:m(1,200)}];
    const s=summary(rows,'X5');
    assert.deepEqual([s.changed,s.worse,s.better,s.severe,s.newSevere],[3,1,1,2,1]);
    assert.equal(s.nps,400000/1176);
});
