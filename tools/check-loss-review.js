'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {collect,compare,loadMixed}=require('./review-losses');
const {promising}=require('./verify-losses');
const {digest}=require('./parallel-match');
const {moves,key}=require('./promotion-suite');
const {parsePosition,formatPosition}=require('../notation');
function check(dir,match,previous=5) {
    const read=f=>JSON.parse(fs.readFileSync(dir+'/'+f+'.json'));
    const mixed=previous==='mixed';
    const r=read('report'), {identity,cases}=mixed?loadMixed(match):collect(match,previous);
    assert.equal(r.identity,identity);
    cases.sort((a,b)=>a.reviewDepth-b.reviewDepth || a.back-b.back);
    const rows=cases.map((x,i)=>{
        const {hash,row}=read(i);
        assert.equal(hash,digest([r.key,i,row]));
        for(const k of Object.keys(x)) assert.deepEqual(row[k],x[k]);
        const p=parsePosition(x.opening);
        for(const [lo,hi] of x.prefix) p.doMove64(lo,hi);
        assert.equal(formatPosition(p),row.fen);
        const legal=moves(p);
        assert.equal(row.lines.length,legal.length);
        row.lines.forEach(({lo,hi,values},j)=>{
            assert.equal(lo,legal[j].lo);
            assert.equal(hi,legal[j].hi);
            assert.equal(values.length,2);
            assert.ok(values.every(v=>Number.isFinite(v.score)));
        });
        assert.deepEqual({...row,...compare(row.lines,x)},row);
        return row;
    }).sort((a,b)=>a.pair-b.pair || a.reverse-b.reverse || a.i-b.i);
    const bySource=(a,b)=>a.pair-b.pair || a.reverse-b.reverse || a.i-b.i || (a.file||'').localeCompare(b.file||'');
    assert.equal(rows.length,r.results.length);
    rows.sort(bySource);
    r.results.sort(bySource);
    for(let i=0;i<rows.length;i++) assert.equal(digest(rows[i]),digest(r.results[i]));
    const seen=new Set();
    for(const split of ['train','validation']){
        const selected=rows.filter(x=>promising(x) && (mixed?x.part===split:(x.pair%5===0)===(split==='validation')));
        assert.deepEqual(fs.readFileSync(dir+'/'+split+'.jsonl','utf8').split('\n').filter(Boolean).map(s=>JSON.parse(s)).sort(bySource),selected);
        for(const x of selected){
            const id=key(x.fen);
            assert.ok(!seen.has(id),'Duplicate position '+x.fen);
            seen.add(id);
        }
        console.log(split,selected.length,'pairs',new Set(selected.map(x=>[x.file,x.pair].join(":"))).size);
    }
    console.log('checked',rows.length,'earlier',rows.filter(x=>x.back && promising(x)).length);
}
if(require.main===module) check(...process.argv.slice(2));
module.exports={check};
