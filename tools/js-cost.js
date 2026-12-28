'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {Searcher}=require('../search');
const {parsePosition,move64ToString}=require('../notation');
const {sha256}=require('./sprt-match');
const os=require('node:os');
const path='reports/6-1/';
const stage=process.argv[2];
assert(['profile','before','after'].includes(stage));
const fen='W:WKc3,Kg3:BKa7,Ke7', depth=12, hashMb=32;
const files=[...fs.readdirSync('.').filter(f=>f.endsWith('.js')).sort(),'tools/js-cost.js','config/search-config.json','config/eval-params.json'];
const identity=()=>({fen,depth,hashMb,node:process.version,cpu:os.cpus()[0].model,arch:process.arch,platform:process.platform,
    hashes:Object.fromEntries(files.map(f=>[f,sha256(f)]))});
const input=identity();
fs.mkdirSync(path,{recursive:true});
fs.writeFileSync(path+stage+'-input.json',JSON.stringify(input),{flag:'wx'});
const s=new Searcher(hashMb),times=[];
let signature;
for(let i=-2;i<(stage==='profile'?1:5);i++){
    s.clear();
    const p=parsePosition(fen);
    const t=performance.now();
    const r=s.search(p,{depth});
    const ms=performance.now()-t;
    const sig={move:move64ToString(r.moveLo,r.moveHi),pv:r.pv,depth:r.depth,score:r.score,nodes:r.nodes,qnodes:r.qnodes};
    signature??=sig;
    assert.deepEqual(sig,signature);
    if(i>=0) times.push(ms);
}
assert.deepEqual(input,identity());
const median=times.toSorted((a,b)=>a-b)[times.length>>1];
const report={input,signature,times,median};
if(stage==='after'){
    const old=JSON.parse(fs.readFileSync(path+'before.json'));
    assert.deepEqual(signature,old.signature);
    report.changed=files.filter(f=>input.hashes[f]!==old.input.hashes[f]);
    report.speedup=old.median/median;
}
fs.writeFileSync(path+stage+'.json',JSON.stringify(report,null,2),{flag:'wx'});
console.log(signature.move,signature.nodes,times,median,report.speedup);
