'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Engine}=require('../engine');
const {moves}=require('../tools/promotion-suite');
const {ParallelSearcher}=require('../parallel');
const start='B:WKb8,Ke7:BKc1,Kh2';
const prefix=['h2-g1','b8-a7','g1-h2'];
const cycle=[...prefix,'a7-b8'];
const tablebaseFile='tablebases/endgames-compact/tablebases.json';

for(const tb of [false,true]) test('second occurrence is a loss, third is a draw, tables='+tb,()=>{
    const e=new Engine({book:false,hashMb:2,...(tb?{tablebaseFile}:{tablebase:false})});
    for(const prior of [[],cycle,[]]){
        e.setPosition(start,[...prior,...prefix]);
        const m=moves(e.position).find(x=>x.text==='a7-b8');
        const r=e.searcher.searchRootMove(e.position,m.lo,m.hi,4);
        if(prior.length) assert.equal(r.score,0);
        else assert.ok(r.score < -98000,String(r.score));
        e.makeMove(m.text);
        assert.equal(e.status().over,prior.length>0);
    }
});

test('draw preserved by cold, warm, root and lazy searches',async()=>{
    const e=new Engine({book:false,hashMb:2,tablebaseFile});
    e.setPosition(start,prefix);
    const safe=moves(e.position).filter(m=>{
        e.position.doMove64(m.lo,m.hi);
        const child=e.tablebase.probeScore(e.position);
        e.position.undoMove();
        return child.wdl===0;
    });
    assert.equal(safe.length,14);
    function check(r){
        assert.equal(r.score,0);
        assert.ok(safe.some(m=>m.lo===r.moveLo&&m.hi===r.moveHi),JSON.stringify(r));
    }
    check(e.search({depth:4}));
    check(e.search({depth:12,timeMs:250}));
    const pool=new ParallelSearcher({threads:2,hashMb:2,tablebaseFile});
    try{
        for(const fn of ['search','searchLazy']) check(await pool[fn](e.position,{depth:4}));
    }finally{await pool.close();}
});
