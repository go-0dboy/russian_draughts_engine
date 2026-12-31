'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const {Engine}=require('../engine');
const {parsePosition,formatPosition}=require('../notation');
const {generateAllMoves,MoveList}=require('../movegen');
const {quantize}=require('./quantize-nnue');
const {sha256}=require('./sprt-match');
const {NnueEvaluator,NnuePosition}=require('../nnue');

const source='models/nnue/nnue-candidate-v2-2.json';
const base='models/eval-strategic-domain-v1.json';
const sampleFile='docs/evidence/4-2-input.json';
const tb='tablebases/endgames-compact/tablebases.json';
const read=f=>JSON.parse(fs.readFileSync(f));
const makeModel=()=>quantize(read(source),4096,4096,source);

// Independent reference: no bit scans, activeFeatures or incremental deltas.
function verifyPosition(p,e) {
    const m=e.data,h=m.hidden;
    const acc=[...m.hiddenBias,...m.hiddenBias];
    for(let s=0;s<32;s++){
        const piece=p.getPiece(s);
        if(!piece) continue;
        for(let side=0;side<2;side++){
            const role=(piece-1)^(side*2);
            const a=(role*32+(side?31-s:s))*h, b=(128+role)*h;
            for(let j=0;j<h;j++) acc[side*h+j]+=m.inputWeights[a+j]+m.inputWeights[b+j];
        }
    }
    for(let i=0;i<acc.length;i++) assert.equal(p.nnueAccumulator[i],acc[i]);
    let sum=BigInt(m.outputBias);
    for(let j=0;j<h;j++){
        const clipped=Math.min(m.inputScale,Math.max(0,acc[p.sideToMove*h+j]));
        sum+=BigInt(clipped)*BigInt(m.outputWeights[j]);
    }
    assert(Number.isSafeInteger(Number(sum)));
    const expected=Math.round(1200*Math.tanh(Number(sum)/(m.inputScale*m.outputScale)));
    assert.equal(e.evaluate(p),expected);
    assert.equal(e.evaluate({b:p.b,sideToMove:p.sideToMove}),expected);
    assert.deepEqual(e.accumulator,p.nnueAccumulator);
}

function audit(model) {
    const e=new NnueEvaluator(model), list=new MoveList();
    assert(e.quantized && e.sideRelative && e.inputWeights instanceof Int16Array);
    const counts={positions:0,moves:0,quiet:0,captures:0,multi:0,promotions:0,circle:0,undo:0};
    function check(p){verifyPosition(p,e);counts.positions++;}
    function play(p,i){
        const lo=list.lo[i],hi=list.hi[i];
        counts.moves++;
        if(hi) counts.captures++; else counts.quiet++;
        if(hi&(hi-1)) counts.multi++;
        if(lo&2048) counts.promotions++;
        if((lo&31)===((lo>>>5)&31)) counts.circle++;
        p.doMove64(lo,hi);
        check(p);
    }
    function undo(p){p.undoMove();counts.undo++;check(p);}
    const suite=[...read('test/control-v1.json').cases,...read('test/tactical.json').cases,
        {fen:'W:Wc3:Bd4,f4,d2,f2'},{fen:'W:Wb6:Bc7,f6'}];
    for(const {fen} of suite){
        const p=NnuePosition.from(parsePosition(fen),e);
        check(p);
        generateAllMoves(p,p.sideToMove,list);
        for(let i=0;i<list.count;i++){play(p,i);undo(p);}
    }
    let seed=27122026;
    for(let game=0;game<16;game++){
        const p=new NnuePosition(e);
        p.initializePosition();
        const fen=formatPosition(p);
        for(let i=0;i<100;i++){
            generateAllMoves(p,p.sideToMove,list);
            if(!list.count) break;
            seed=(Math.imul(1664525,seed)+1013904223)>>>0;
            play(p,seed%list.count);
        }
        while(p.historyPly()) undo(p);
        assert.equal(formatPosition(p),fen);
    }
    assert(Object.values(counts).every(n=>n>0));
    assert.equal(counts.moves,counts.undo);
    return counts;
}

function main(round){
    assert(['before','after'].includes(round));
    const dir='reports/5-1-'+round;
    fs.mkdirSync(dir,{recursive:true});
    function checkpoint(id,fn){
        const path=dir+'/'+id+'.json';
        if(!fs.existsSync(path)){
            fs.writeFileSync(path+'.tmp',JSON.stringify(fn()));
            fs.renameSync(path+'.tmp',path);
        }
        return read(path);
    }
    const model=checkpoint('q32',makeModel);
    assert.equal(JSON.stringify(model),JSON.stringify(makeModel()));
    assert.equal(model.hidden,32);
    const files=[...fs.readdirSync('.').filter(f=>f.endsWith('.js')).sort(),sampleFile,source,base,
        'tools/nnue-cost.js','tools/quantize-nnue.js','config/search-config.json','test/control-v1.json',
        'test/tactical.json',tb,'tablebases/endgames-compact/endgames-3.jstb3','tablebases/endgames-compact/endgames-4.jstb3'];
    const identity=()=>({cpu:os.cpus()[0].model,arch:process.arch,platform:process.platform,node:process.version,
        model:sha256(dir+'/q32.json'),hashes:Object.fromEntries(files.map(f=>[f,sha256(f)]))});
    const input=identity();
    assert.deepEqual(checkpoint('input',()=>input),input);
    const checks=audit(model);
    const {sample}=read(sampleFile);
    assert.equal(new Set(sample).size,60);
    const players={};
    for(const name of ['base','q32']){
        const e=new Engine({hashMb:4,book:false,tablebaseFile:tb,evalFile:base,searchOptions:{profile:'timed'}});
        if(name==='q32') e.loadNnue(dir+'/q32.json');
        assert.equal(e.tablebase.maxPieces,4);
        e.search({depth:8});
        players[name]=e;
    }
    const rows=sample.map((fen,i)=>{
        const row={fen};
        for(const name of i%2?['q32','base']:['base','q32']){
            row[name]=checkpoint(i+'-'+name,()=>{
                const e=players[name];
                e.setPosition(fen);
                e.searcher.clear();
                const start=performance.now();
                const r=e.search({depth:64,timeMs:250});
                const ms=performance.now()-start;
                assert(r.nodes>0 && !r.forced);
                const s=e.searcher;
                assert.deepEqual([s.activeLmrMinDepth,s.activeLmrMoveIndex,s.activeMaxExtensions],[3,3,0]);
                assert.equal(e.fen(),fen);
                if(e.nnue) verifyPosition(e.position,e.nnue);
                const list=new MoveList();
                generateAllMoves(e.position,e.position.sideToMove,list);
                assert(Array.from({length:list.count},(_,j)=>j).some(j=>list.lo[j]===r.moveLo&&list.hi[j]===r.moveHi));
                return {ms,nodes:r.nodes,depth:r.depth,move:[r.moveLo,r.moveHi],score:r.score};
            });
        }
        return row;
    });
    const stats={};
    for(const name of Object.keys(players)){
        const sum=f=>rows.reduce((s,row)=>s+f(row[name]),0);
        const ms=sum(x=>x.ms),nodes=sum(x=>x.nodes);
        stats[name]={nodes,ms,nps:nodes*1000/ms,depth:sum(x=>x.depth)/rows.length,severe:sum(x=>Number(x.ms>385))};
    }
    const ratio=stats.q32.nps/stats.base.nps;
    const report={round,input,checks,stats,ratio,speedPass:ratio>=.95};
    assert.deepEqual(identity(),input);
    fs.writeFileSync(dir+'/report.json',JSON.stringify({...report,rows},null,2));
    console.log({checks,stats,ratio});
}
if(require.main===module) main(process.argv[2]);
module.exports={verifyPosition,audit,makeModel};
