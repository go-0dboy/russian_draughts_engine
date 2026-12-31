'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const path=require('node:path');
const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads');
const {Engine}=require('../engine');
const {formatPosition}=require('../notation');
const {sha256}=require('./sprt-match');
const base=require('../models/eval-strategic-domain-v1.json');
const search=require('../config/search-config.json');
const dir=workerData?.dir || process.argv[3] || 'reports/mixed-v1';
function score(hits){
    const rate=a=>a.reduce((s,v)=>s+v,0)/a.length;
    return 0.8*rate(hits.pdn)+0.2*rate(hits.deep);
}
function eligible(a,b){
    return score(a)>score(b) && ['pdn','deep'].every(k=>a[k].reduce((s,v,i)=>s+v-b[k][i],0)>=0);
}
function run({folder,part,limit,depth}){
    const engine=new Engine({book:false,hashMb:2,evalFile:path.resolve(folder,'eval.json'),
        searchOptions:JSON.parse(fs.readFileSync(folder+'/search.json')),tablebaseFile:'tablebases/endgames-compact/tablebases.json'});
    assert.equal(engine.tablebase?.maxPieces,4);
    const manifest=JSON.parse(fs.readFileSync(dir+'/manifest.json'));
    const hits={};
    for(const kind of ['pdn','deep']){
        const name=kind+'-'+part+'.jsonl',file=dir+'/'+name;
        assert.equal(sha256(file),manifest.files[name].sha256);
        const rows=fs.readFileSync(file,'utf8').trim().split('\n').map(s=>JSON.parse(s));
        hits[kind]=rows.slice(0,kind==='pdn'?limit:rows.length).map(x=>{
            assert.equal(x.part,part);
            assert.equal(x.kind,kind);
            engine.setPosition(x.opening||x.fen);
            for(const m of x.prefix||[]) engine.position.doMove64(...m);
            assert.equal(formatPosition(engine.position),x.fen);
            engine.searcher.clear();
            const r=engine.search({depth});
            return Number(x.targets.some(([lo,hi])=>lo===r.moveLo && hi===r.moveHi));
        });
    }
    return hits;
}
async function main(){
    const depth=Number(process.argv[2]||6);
    assert.ok(Number.isInteger(depth)&&depth>=3&&depth<=20);
    const root=dir+'/tune-'+depth;
    const names=[];
    for(const scale of [1,0.75,1.25]) for(const window of [24,16,36]){
        const name=scale+'-'+window, folder=root+'/'+name;
        names.push(name);
        const weights={...base.weights};
        for(const k of ['centerMen','centerControl','passedProgress','promotionThreat']) weights[k]*=scale;
        fs.mkdirSync(folder,{recursive:true});
        fs.writeFileSync(folder+'/eval.json',JSON.stringify({...base,weights}));
        fs.writeFileSync(folder+'/search.json',JSON.stringify({...search,aspirationInitialWindow:window}));
    }
    const baseline=names[0];
    assert.equal(search.aspirationInitialWindow,24);
    async function stage(label,list,part,limit){
        const queue=list.slice(),out={};
        await Promise.all(Array.from({length:Math.min(3,list.length)},async()=>{
            while(queue.length){
                const name=queue.shift();
                const result=await new Promise((resolve,reject)=>{
                    const w=new Worker(__filename,{workerData:{dir,folder:root+'/'+name,part,limit,depth}});
                    w.once('error',reject);
                    w.once('message',resolve);
                    w.once('exit',code=>reject(Error('Worker stopped '+code)));
                });
                out[name]=result;
                console.log(label,name,...['pdn','deep'].map(k=>result[k].filter(Boolean).length+'/'+result[k].length));
            }
        }));
        fs.writeFileSync(root+'/'+label+'.json',JSON.stringify(out));
        return list.filter(n=>eligible(out[n],out[baseline])).sort((a,b)=>score(out[b])-score(out[a]));
    }
    const shortlist=await stage('screen',names,'train',512);
    const finalists=await stage('train',[baseline,...shortlist.slice(0,2)],'train',Infinity);
    const passed=await stage('validation',[baseline,...finalists.slice(0,1)],'validation',Infinity);
    const report={depth,shortlist,finalists,matchCandidate:passed[0]||null};
    fs.writeFileSync(root+'/report.json',JSON.stringify(report,null,2));
    console.log(report);
}
if(!isMainThread && require.main===module) parentPort.postMessage(run(workerData));
else if(require.main===module) main().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={eligible,score};
