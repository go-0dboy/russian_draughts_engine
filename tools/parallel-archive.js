'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {digest,validateGame}=require('./parallel-match');
const {PairedSequential}=require('./paired-sequential');
const {sha256}=require('./sprt-match');

const hashes={};
function read(file){
    hashes[file]=sha256(file);
    return JSON.parse(fs.readFileSync(file));
}
function match(name){
    const dir='reports/parallel-matches/'+name+'-t2-250/';
    const c=read(dir+'campaign.json'), r=read(dir+'report.json');
    assert.equal(digest(c.identityData),c.identity);
    assert.equal(c.identity,r.identity);
    assert.equal(digest(c.openings),c.openingsSha256);
    assert.equal(c.openings.length,500);
    assert.equal(r.completedPairs,500);
    const o=c.identityData.parameters,test=new PairedSequential(o);
    assert.equal(o.timeMs,250);
    assert.equal(o.threads,2);
    const wdl=[0,0,0], severe={baseline:0,candidate:0}, checksums=[];
    for(const [index,opening] of c.openings.entries()){
        const file=dir+'pair-'+String(index).padStart(6,'0')+'.json';
        const {pair,identity,sha256:hash}=JSON.parse(fs.readFileSync(file));
        assert.equal(identity,c.identity);
        assert.equal(hash,digest(pair));
        checksums.push(hash);
        assert.equal(pair.index,index);
        assert.equal(pair.games.length,2);
        pair.games.forEach((game,side)=>{
            validateGame(game,opening,side===1,o);
            wdl[2-2*game.points]++;
            for(const m of game.moves) if(!m.forced && m.wallMs>385) severe[m.player]++;
        });
        test.add(...pair.games.map(g=>g.points));
    }
    assert.deepEqual(wdl,[r.wins,r.draws,r.losses]);
    const result=test.report();
    assert.deepEqual(result.pentanomial,r.pairedSequential.pentanomial);
    assert.equal(result.status,r.pairedSequential.status);
    for(const k of Object.keys(severe)) assert.equal(severe[k],r.stats[k].severeOverruns);
    return {name,mode:o.mode,baseline:o.baselineLazy?'lazy':'single',sharedGeneration:!!o.lazySharedGeneration,
        openings:c.openingsSha256,pairDigest:digest(checksums),unique:new Set(c.openings.map(x=>x.fen)).size,
        wdl,score:(wdl[0]+wdl[1]*.5)/1000,severe,status:result.status};
}
function gate(r){
    assert.deepEqual(r.records.map(x=>x.depth),[11,12,13]);
    return r.records.map(row=>{
        const a=row.samples;
        assert(a.length>=3);
        const median=k=>a.map(x=>x[k].ms).sort((x,y)=>x-y)[Math.floor(a.length/2)];
        const speedup=median('single')/median('parallel');
        assert(Math.abs(speedup-row.speedup)<1e-8);
        const complete=a.every(x=>x.single.depth===row.depth&&x.parallel.depth===row.depth);
        const sameMove=a.every(x=>x.single.move===x.parallel.move);
        const sameScore=a.every(x=>x.single.score===x.parallel.score);
        assert.deepEqual([complete,sameMove,sameScore],[row.completed,row.sameMove,row.sameScore]);
        return {depth:row.depth,runs:a.length,speedup,complete,sameMove,sameScore,
            pass:complete&&sameMove&&sameScore&&speedup>=1.05};
    });
}
function audit(){
    const root=read('reports/parallel-gate-v3.json'), records=gate(root);
    assert.equal(records.every(r=>r.pass),root.passed);
    const tactical=read('reports/parallel-tactical-v2.json');
    const modes={};
    for(const mode of ['root','lazy']){
        const rows=tactical.records.filter(x=>x.mode===mode);
        assert.equal(rows.length,11);
        modes[mode]={tactical:rows.filter(x=>x.legal&&x.passed).length,diagnostic:[]};
    }
    for(const file of ['deep','4threads']){
        const d=read('reports/parallel-diagnosis-'+file+'-2026-09-12.json');
        for(const mode of Object.keys(modes)){
            const a=d.records.filter(x=>x.profile==='active'&&x.mode===mode);
            modes[mode].diagnostic.push({threads:d.threads,depths:[...new Set(a.map(x=>x.depth))],
                trials:a.length,moveDifferences:a.filter(x=>x.reference.bestMove!==x.candidate.bestMove).length,
                scoreDifferences:a.filter(x=>x.reference.score!==x.candidate.score).length});
        }
    }
    const matches=['root','lazy','lazy-generation-unique'].map(match);
    const threads=read('release-gates.json').threads;
    return {hashes,rootThreads:root.threads,records,modes,matches,threads};
}
if(require.main===module) console.log(JSON.stringify(audit(),null,2));
module.exports={gate,audit};
