'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Engine}=require('../engine');
const {moves}=require('../tools/promotion-suite');
const {ParallelSearcher}=require('../parallel');
const {VALUE_MATE}=require('../types');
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

test('immobility on the last reversible ply wins in single, root and lazy search', async () => {
    const fen = 'W:WKf6,b2,g1:BKa1';
    for (const tablebase of [false, true]) {
        const e = new Engine({ book: false, hashMb: 2, ...(tablebase ? { tablebaseFile } : { tablebase: false }) });
        try {
            e.setPosition(fen);
            e.position.reversiblePly = 29;
            assert.ok(e.legalMoves().includes('f6-c3'));
            const quiet = moves(e.position).find(move => move.text === 'f6-d8');
            const drawn = e.searcher.searchRootMove(e.position, quiet.lo, quiet.hi, 4);
            assert.equal(drawn.score, 0);
            const opposite = 'B:WKh8:BKc3,g7,b8';
            for (const [position, move] of [[fen, 'f6-c3'], [opposite, 'c3-f6']]) {
                e.setPosition(position);
                e.position.reversiblePly = 29;
                const results = [e.search({ depth: 4 })];
                for (const mode of ['root', 'lazy'])
                    results.push(await e.searchParallel({ mode, threads: 2, depth: 4 }));
                for (const result of results) {
                    assert.equal(result.bestMove, move);
                    assert.equal(result.score, VALUE_MATE - 1);
                }
                assert.equal(e.position.reversiblePly, 29);
                assert.ok(e.makeMove(move));
                assert.equal(e.position.reversiblePly, 30);
                assert.equal(e.status().reason, 'no legal moves');
            }
        } finally { await e.close(); }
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
