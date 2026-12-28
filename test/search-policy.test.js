'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {Engine}=require('../engine');
const {run,normalize}=require('../tools/parallel-match');
const model='models/eval-strategic-domain-v1.json';
function engine(searchOptions){
    return new Engine({hashMb:4,evalFile:model,tablebase:false,book:false,searchOptions});
}
const oracle=[
    ['startpos',[599,0,-6,34726],[533,0,11,11373]],
    ['W:Wc3,e3:Bb4,f4',[1429,65536,0,707],[1429,65536,0,393]],
    ['W:WKc3,Kg3:BKa7,Ke7',[917,0,2,92221],[917,0,2,42390]]
];
test('auto preserves both historical signatures and explicit policy ignores clock selection',()=>{
    for(const profile of ['auto','fixed','timed']){
        const e=engine({profile});
        for(const [fen,fixed,timed] of oracle) for(const timeMs of [Infinity,60000]){
            e.setPosition(fen);
            e.searcher.clear();
            const r=e.search({depth:8,timeMs});
            const isTimed=profile==='timed'||(profile==='auto'&&isFinite(timeMs));
            assert.deepEqual([r.moveLo,r.moveHi,r.score,r.nodes],isTimed?timed:fixed);
            assert.equal(Number.isFinite(e.searcher.deadline),Number.isFinite(timeMs));
        }
    }
    assert.throws(()=>engine({profile:'typo'}),/profile/);
});
test('each active search control changes the tree independently',()=>{
    const nodes=opts=>engine({profile:'fixed',...opts}).search({depth:8}).nodes;
    const original=nodes({});
    for(const opts of [{maxExtensions:0},{lmrMinDepth:3},{lmrMoveIndex:3}])
        assert.notEqual(nodes(opts),original);
});
test('different policies follow players through color swap, worker and resume',async t=>{
    const outputDir=fs.mkdtempSync(path.join(os.tmpdir(),'policy-'));
    t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
    const options={outputDir,depth:5,maxPly:4,threads:1,hashMb:2,timeMs:1000,
        pairWorkers:2,tablebase:false,warmDepth:0,maxGames:2,resume:true,
        openingsData:[{fen:engine().fen(),sourceGame:1}],
        baselineSearch:{profile:'fixed'},candidateSearch:{profile:'timed',timedLmrMoveIndex:5}};
    assert.throws(()=>normalize({...options,candidateSearch:{typo:3}}));
    await run(options);
    const {pair}=JSON.parse(fs.readFileSync(path.join(outputDir,'pair-000000.json')));
    for(const game of pair.games){
        for(const player of ['baseline','candidate']){
            const m=game.moves.find(m=>m.player===player&&!m.forced);
            const b=player==='baseline';
            assert.equal(m.policy.profile,b?'fixed':'timed');
            assert.equal(m.policy.moveIndex,b?4:5);
            assert.equal(m.policy.maxExtensions,b?1:0);
            assert.ok(Number.isFinite(m.policy.ttHits));
        }
    }
    await run(options);
    await assert.rejects(run({...options,candidateSearch:{profile:'fixed'}}),/Incompatible/);
});

test('timed LMR counters track reduced re-searches and reset for each root',()=>{
    const signatures=[];
    for(const k of [3,4]){
        const e=engine({profile:'timed',timedLmrMinDepth:k,timedLmrMoveIndex:k});
        const s=e.searcher;
        const r=e.search({depth:10});
        assert.deepEqual([s.activeLmrMinDepth,s.activeLmrMoveIndex,s.activeMaxExtensions],[k,k,0]);
        assert.ok(s.lmrReductions>0 && s.lmrResearches>0 && s.lmrResearches<=s.lmrReductions);
        signatures.push([r.nodes,s.lmrReductions,s.lmrResearches]);
        s.searchRootMove(e.position,r.moveLo,r.moveHi,1);
        assert.deepEqual([s.lmrReductions,s.lmrResearches],[0,0]);
        e.search({depth:1});
        assert.deepEqual([s.lmrReductions,s.lmrResearches],[0,0]);
    }
    assert.notEqual(signatures[0][0],signatures[1][0]);
    assert.notEqual(signatures[0][1],signatures[1][1]);
});
