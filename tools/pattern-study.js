'use strict';
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {Engine} = require('../engine');
const {parsePosition} = require('../notation');
const {MoveList,generateAllMoves} = require('../movegen');
const {createClassicalEvaluator} = require('../evaluator-loader');
const {sha256} = require('./sprt-match');
const {verify} = require('./train-patterns');
const {run: tactical} = require('./tactical');
const dir='reports/4-2';
const manifest='data/training/pattern-v1/manifest.json';
const tb='tablebases/endgames-compact/tablebases.json';
const models={base:'models/eval-strategic-domain-v1.json',X5:'models/eval-pattern-X5-v1.json',F6:'models/eval-pattern-F6-v1.json'};
const names=Object.keys(models);
const read=file=>JSON.parse(fs.readFileSync(file));
const digest=text=>createHash('sha256').update(text).digest('hex');

function checkpoint(id,compute) {
    const path=dir+'/'+id+'.json';
    if(!fs.existsSync(path)){
        const data=compute();
        fs.writeFileSync(path+'.tmp',JSON.stringify(data));
        fs.renameSync(path+'.tmp',path);
    }
    return read(path);
}

function select(rows,n) {
    const seen=new Set(), sample=[], list=new MoveList();
    const sorted=rows.map(x=>({...x,hash:digest(x.fen)})).sort((a,b)=>a.hash<b.hash?-1:a.hash>b.hash?1:0);
    for(const x of sorted){
        if(seen.has(x.family)) continue;
        const p=parsePosition(x.fen);
        generateAllMoves(p,p.sideToMove,list);
        if(list.count<2) continue;
        seen.add(x.family);
        sample.push(x);
        if(sample.length===n) break;
    }
    assert.equal(sample.length,n);
    return sample;
}

function errors(rows,evaluate) {
    let large=0, total=0;
    for(const x of rows){
        const p=parsePosition(x.fen);
        const delta=Math.abs((p.sideToMove?-1:1)*evaluate(p)-x.score);
        assert(Number.isFinite(delta));
        if(delta>=50) large++;
        total+=delta;
    }
    return {n:rows.length,large,rate:large/rows.length,mae:total/rows.length};
}

function finalist(metrics) {
    const compare=(a,b)=>metrics[a].large-metrics[b].large || metrics[a].mae-metrics[b].mae;
    const [a,b]=['X5','F6'].sort(compare);
    return compare(a,b)<0 && compare(a,'base')<0 ? a : null;
}

function player(name,bases,lmr=true) {
    const e=new Engine({book:false,hashMb:4,evalFile:models[name],searchOptions:{profile:'timed',lmr},
        ...(bases?{tablebaseFile:tb}:{tablebase:false})});
    if(bases) assert.equal(e.tablebase.maxPieces,4);
    e.search({depth:8});
    return e;
}

function measure(e,x,bases) {
    e.setPosition(x.fen);
    e.searcher.clear();
    const start=performance.now();
    const r=e.search(bases?{depth:64,timeMs:250}:{depth:8});
    const ms=performance.now()-start;
    const s=e.searcher;
    assert.deepEqual([s.activeLmrMinDepth,s.activeLmrMoveIndex,s.activeMaxExtensions],[3,3,0]);
    const list=new MoveList();
    generateAllMoves(e.position,e.position.sideToMove,list);
    assert(Array.from({length:list.count},(_,i)=>i).some(i=>list.lo[i]===r.moveLo&&list.hi[i]===r.moveHi));
    const line=x.lines?.find(m=>m.lo===r.moveLo&&m.hi===r.moveHi);
    if(x.lines) assert(line);
    return {move:[r.moveLo,r.moveHi],depth:r.depth,score:r.score,ms,nodes:r.nodes,loss:line?.wdl<x.wdl};
}

function compareMoves(rows) {
    const e=player('base',true,false);
    for(const [i,row] of rows.entries()){
        const scores=new Map();
        for(const name of ['X5','F6']){
            if(row.base.move.join()===row[name].move.join()) continue;
            for(const side of ['base',name]){
                const m=row[side], key=m.move.join();
                if(!scores.has(key)) scores.set(key,[10,12].map(d=>checkpoint('check-'+i+'-'+key+'-'+d,()=>{
                    e.setPosition(row.fen);
                    e.searcher.clear();
                    const r=e.searcher.searchRootMove(e.position,...m.move,d);
                    assert(r.exact && !e.searcher.lmr);
                    return r.score;
                })));
                m.check=scores.get(key);
            }
        }
    }
}

function summary(rows,name) {
    const sum=f=>rows.reduce((s,r)=>s+Number(f(r[name],r.base)),0);
    const ms=sum(m=>m.ms), nodes=sum(m=>m.nodes);
    const loses=(a,b)=>a.move.join()!==b.move.join() && a.check.every((v,i)=>b.check[i]-v>=50);
    return {ms,nodes,nps:nodes*1000/ms,depth:sum(m=>m.depth)/rows.length,
        changed:sum((m,b)=>m.move.join()!==b.move.join()),worse:sum(loses),better:sum((m,b)=>loses(b,m)),
        severe:sum(m=>m.ms>385),newSevere:sum((m,b)=>m.ms>385&&b.ms<=385)};
}

function main() {
    fs.mkdirSync(dir,{recursive:true});
    assert.equal(sha256(manifest),sha256('docs/evidence/4-1-corpus.json'));
    verify();
    const validation=read(manifest).validation.file;
    const rows=fs.readFileSync(validation,'utf8').trim().split('\n').map(JSON.parse);
    const sample=select(rows,60);
    const files=[...fs.readdirSync('.').filter(f=>f.endsWith('.js')).sort(),...Object.values(models),
        'config/search-config.json','test/tactical.json','test/control-v1.json',manifest,validation,
        'tools/pattern-study.js','tools/tactical.js',tb,'tablebases/endgames-compact/endgames-3.jstb3','tablebases/endgames-compact/endgames-4.jstb3'];
    const identity=()=>({node:process.version,cpu:os.cpus()[0].model,arch:process.arch,os:process.platform,
        sample:sample.map(x=>x.fen),hashes:Object.fromEntries(files.map(f=>[f,sha256(f)]))});
    const input=identity();
    assert.deepEqual(checkpoint('4-2-input',()=>input),input);
    const metrics={};
    for(const name of names){
        const model=read(models[name]);
        if(name!=='base'){
            assert.deepEqual(model.base,read(models.base));
            assert.equal(model.training.manifest,sha256(manifest));
        }
        metrics[name]=errors(rows,createClassicalEvaluator(model));
    }
    const selected=finalist(metrics);
    const known=read('test/control-v1.json').cases.filter(x=>x.wdl!==null);
    assert.equal(known.length,300);
    const results={};
    for(const [group,suite] of Object.entries({timed:sample,wdl:known,noTB:known})){
        const bases=group!=='noTB';
        const players=Object.fromEntries(names.map(k=>[k,player(k,bases)]));
        results[group]=suite.map((x,i)=>{
            const row={fen:x.fen};
            for(let j=0;j<3;j++){
                const name=names[(i+j)%3];
                row[name]=checkpoint(group+i+'-'+name,()=>measure(players[name],x,bases));
            }
            if(i%30===0) console.error(group,i);
            return row;
        });
    }
    compareMoves(results.timed);
    const stats={};
    for(const name of names){
        const t=checkpoint('tactical-'+name,()=>tactical('test/tactical.json',models[name]));
        assert.equal(t.evalSha256,sha256(models[name]));
        stats[name]={...summary(results.timed,name),tactical:[t.passed,t.total],
            wdl:results.wdl.filter(x=>x[name].loss).length,
            noTB:results.noTB.filter(x=>x[name].loss).length,
            newNoTB:results.noTB.filter(x=>x[name].loss&&!x.base.loss).length};
    }
    const s=stats[selected];
    const eligible=!!s && s.tactical[0]===s.tactical[1] && !s.wdl && !s.newNoTB && !s.newSevere
        && s.worse<=s.better && s.nps>=stats.base.nps*.95;
    assert.deepEqual(identity(),input);
    const report={metrics,selected,stats,eligible};
    fs.writeFileSync(dir+'/report.json',JSON.stringify({...report,results},null,2));
    console.log(JSON.stringify(report));
}
if(require.main===module) main();
module.exports={errors,select,finalist,summary};
