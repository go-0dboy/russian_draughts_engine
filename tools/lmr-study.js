'use strict';
const fs = require('node:fs');
const os = require('node:os');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Engine } = require('../engine');
const { MoveList, generateAllMoves } = require('../movegen');
const { cases } = require('../test/control-v1.json');
const offers = process.argv[2]==='--quiet-offer';
const study = offers?'3-2':'3-1';
const deep = offers?'test/quiet-combinations.json':'reports/mixed-v2/deep-validation.jsonl';
const model = 'models/eval-strategic-domain-v1.json';
const tb = 'tablebases/endgames-compact/tablebases.json';
const out = process.argv[offers?3:2] || 'reports/'+study;
const files = [...fs.readdirSync('.').filter(f=>f.endsWith('.js')), 'tools/lmr-study.js',
    'config/search-config.json','test/control-v1.json',deep,model,tb,'tablebases/endgames-compact/endgames-3.jstb3',
    'tablebases/endgames-compact/endgames-4.jstb3'];
function identity() {
    return { node:process.version, platform:os.platform(), arch:os.arch(), cpu:os.cpus()[0].model,
        hashes:Object.fromEntries(files.map(f=>[f,createHash('sha256').update(fs.readFileSync(f)).digest('hex')])) };
}
const input = identity();
function checkpoint(file, compute) {
    const path = out+'/'+file+'.json';
    if (!fs.existsSync(path)) {
        fs.writeFileSync(path+'.tmp',JSON.stringify(compute(),null,2));
        fs.renameSync(path+'.tmp',path);
    }
    return JSON.parse(fs.readFileSync(path));
}
fs.mkdirSync(out,{recursive:true});
assert.deepEqual(checkpoint(study+'-input',()=>input),input);
const unknown = offers?require('../test/quiet-combinations.json').cases:cases.filter(x=>x.wdl===null);
const known = cases.filter(x=>x.wdl!==null);
const archive = offers?[]:fs.readFileSync(deep,'utf8').trim().split('\n').map(JSON.parse);
assert.deepEqual([unknown.length,known.length,archive.length],offers?[60,300,0]:[40,300,50]);
const targets=[...unknown,...archive];
function engine(k, bases) {
    const threshold=offers?3:k||3;
    const e = new Engine({book:false,hashMb:4,evalFile:model,...(bases?{tablebaseFile:tb}:{tablebase:false}),
        searchOptions:{profile:'timed',lmr:k!==0,quietOffer:offers&&k===4,
            timedLmrMinDepth:threshold,timedLmrMoveIndex:threshold}});
    if (bases) assert.equal(e.tablebase.maxPieces,4);
    e.search({depth:8});
    return e;
}
function prepare(e,x) {
    e.setPosition(x.opening||x.fen);
    for (const move of x.prefix||[]) e.position.doMove64(...move);
    assert.equal(e.fen(),x.fen);
    e.searcher.clear();
}
function measure(e,x,k,bases) {
    prepare(e,x);
    const start=performance.now();
    const r=e.search(bases?{depth:64,timeMs:250}:{depth:8});
    const ms=performance.now()-start;
    const s=e.searcher;
    assert.deepEqual([s.activeLmrMinDepth,s.activeLmrMoveIndex,s.activeMaxExtensions],offers?[3,3,0]:[k,k,0]);
    assert.equal(s.quietOffer,offers&&k===4);
    const list=new MoveList();
    generateAllMoves(e.position,e.position.sideToMove,list);
    assert.ok(Array.from({length:list.count},(_,i)=>i).some(i=>list.lo[i]===r.moveLo&&list.hi[i]===r.moveHi));
    const line=x.lines?.find(y=>y.lo===r.moveLo&&y.hi===r.moveHi);
    if(x.lines) assert.ok(line);
    return {move:[r.moveLo,r.moveHi],depth:r.depth,nodes:r.nodes,ms,score:r.score,
        offers:r.forced?0:s.offersSearched,reductions:r.forced?0:s.lmrReductions,researches:r.forced?0:s.lmrResearches,
        loss:line?.wdl<x.wdl};
}
// Keys 3 and 4 identify the two arms of the original LMR study.
const arms=offers?{3:'timed 3/3',4:'timed 3/3 + quietOffer'}:{3:'timed 3/3',4:'timed 4/4'};
const rows=[];
for (const bases of [true,false]) {
    const engines={3:engine(3,bases),4:engine(4,bases)};
    const suite=bases?[...unknown,...archive,...known]:known;
    for (const [i,x] of suite.entries()) {
        const id=(bases?'timed':'depth8')+i;
        const group=!bases?'noTB':i<unknown.length?(offers?'quiet':'blockade'):i<targets.length?'deep':'wdl';
        const row={id,group,fen:x.fen};
        for (const k of i%2?[4,3]:[3,4]) row[k]=checkpoint(id+'-'+k,()=>measure(engines[k],x,k,bases));
        rows.push(row);
        if (i%25===0) console.error(id);
    }
}
const referee=engine(0,true);
for(const [i,row] of rows.slice(0,targets.length).entries()) {
    if (row[3].move.join()===row[4].move.join()) continue;
    const x=targets[i];
    row.checks=[10,12].map(d=>[3,4].map(k=>checkpoint(row.id+'-check-'+d+'-'+k,()=>{
        prepare(referee,x);
        const r=referee.searcher.searchRootMove(referee.position,...row[k].move,d);
        assert.ok(r.exact && !referee.searcher.lmr);
        return r.score;
    })));
    for(const k of [3,4]) row[k].loss=row.checks.every(([a,b])=>(k===3?b-a:a-b)>=50);
}
assert.deepEqual(identity(),input);
const summary={};
for(const group of new Set(rows.map(r=>r.group))) {
    const part=rows.filter(r=>r.group===group);
    const result=summary[group]={n:part.length,checked:part.filter(r=>r.checks).length};
    for(const k of [3,4]) {
        const sum=f=>part.reduce((s,r)=>s+Number(f(r[k])),0);
        result[k]={losses:sum(m=>m.loss),nodes:sum(m=>m.nodes),ms:sum(m=>m.ms),
            depth:sum(m=>m.depth)/part.length,reductions:sum(m=>m.reductions),
            offers:sum(m=>m.offers),researches:sum(m=>m.researches),severe:sum(m=>m.ms>385)};
    }
    result.newLosses=part.filter(r=>r[4].loss&&!r[3].loss).length;
}
fs.writeFileSync(out+'/result.json',JSON.stringify({arms,summary,rows},null,2));
console.log(summary);
