'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {Worker,isMainThread,parentPort,workerData}=require('node:worker_threads');
const {Engine}=require('../engine');
const {FEATURE_NAMES}=require('../evaluate-strategic');
const {formatPosition}=require('../notation');
const {score,eligible}=require('./mixed-tune');
const {digest,run}=require('./parallel-match');
const {collectOpenings}=require('./depth-match');
const {sha256}=require('./sprt-match');
const base=require('../models/eval-strategic-domain-v1.json');
const src='reports/mixed-v2';
const read=file=>JSON.parse(fs.readFileSync(file));
function save(file,data){
    fs.writeFileSync(file+'.tmp',JSON.stringify(data)+'\n');
    fs.renameSync(file+'.tmp',file);
}
function singles(){
    const models={base};
    for(const k of FEATURE_NAMES) for(const factor of [0.75,1.25]){
        const name=k+'-'+factor;
        models[name]={...base,weights:{...base.weights,[k]:base.weights[k]*factor}};
    }
    return models;
}
function combine(models,ranked){
    const weights={...base.weights},used=new Set(),names=[];
    for(const name of ranked){
        const k=FEATURE_NAMES.find(f=>models[name].weights[f]!==base.weights[f]);
        if(!k || used.has(k)) continue;
        used.add(k);
        weights[k]=models[name].weights[k];
        if(used.size>1){
            const id='mix-'+used.size;
            models[id]={...base,weights:{...weights}};
            names.push(id);
        }
    }
    return names;
}
function load(){
    const data={},manifest=read(src+'/manifest.json');
    for(const part of ['train','validation']){
        data[part]={};
        for(const kind of ['pdn','deep']){
            const name=kind+'-'+part+'.jsonl',file=src+'/'+name;
            assert.equal(sha256(file),manifest.files[name].sha256);
            data[part][kind]=fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
            assert.equal(data[part][kind].length,manifest.files[name].count);
        }
    }
    return data;
}
function worker(){
    const data=load(),engine=new Engine({book:false,hashMb:4,tablebaseFile:'tablebases/endgames-compact/tablebases.json'});
    assert.equal(engine.tablebase?.maxPieces,4);
    let current;
    parentPort.on('message',({file,part,kind,start,end,depth})=>{
        if(current!==file){engine.loadEval(file);current=file;}
        const hits=data[part][kind].slice(start,end).map(x=>{
            engine.setPosition(x.opening||x.fen);
            for(const m of x.prefix||[]) engine.position.doMove64(...m);
            assert.equal(formatPosition(engine.position),x.fen);
            engine.searcher.clear();
            const r=engine.search({depth});
            return Number(x.targets.some(([lo,hi])=>lo===r.moveLo && hi===r.moveHi));
        });
        parentPort.postMessage(hits);
    });
}
async function main(){
    const smoke=process.argv.includes('--smoke'),data=load(),models=singles();
    const files=[...fs.readdirSync('.').filter(f=>f.endsWith('.js')).sort(),'tools/weight-campaign.js',
        'tools/mixed-tune.js','config/search-config.json','tablebases/endgames-compact/tablebases.json',src+'/manifest.json'];
    const id=digest([smoke,process.version,base,files.map(sha256)]);
    const root='reports/weights-'+id.slice(0,16);
    fs.mkdirSync(root,{recursive:true});
    console.log(root);
    const pool=Array.from({length:smoke?2:4},()=>new Worker(__filename,{workerData:{weights:true}}));
    async function stage(label,names,part,depth,limit){
        if(smoke) depth=3;
        const tasks=[],results={};
        for(const name of names){
            const file=root+'/'+name+'.json';
            if(fs.existsSync(file)) assert.deepEqual(read(file),models[name]);
            else save(file,models[name]);
            results[name]={};
            for(const kind of ['deep','pdn']){
                const n=Math.min(data[part][kind].length,smoke?3:kind==='deep'?Infinity:limit);
                results[name][kind]=Array(n).fill(null);
                for(let start=0;start<n;start+=32){
                    const end=Math.min(n,start+32);
                    const job={file,part,kind,start,end,depth};
                    const path=root+'/'+digest([id,models[name].weights,job])+'.batch';
                    const accept=hits=>{
                        assert.ok(hits.length===end-start && hits.every(v=>v===0||v===1));
                        results[name][kind].splice(start,hits.length,...hits);
                    };
                    if(fs.existsSync(path)){
                        const {hits,hash}=read(path);
                        assert.equal(hash,digest([path,hits]));
                        accept(hits);
                    } else tasks.push({job,path,accept});
                }
            }
        }
        const total=tasks.length;
        let done=0;
        console.log(label,'pending batches',tasks.length);
        await Promise.all(pool.map(async w=>{
            while(tasks.length){
                const {job,path,accept}=tasks.shift();
                const hits=await new Promise((resolve,reject)=>{
                    w.once('error',reject);
                    w.once('message',v=>{w.off('error',reject);resolve(v);});
                    w.postMessage(job);
                });
                accept(hits);
                save(path,{hits,hash:digest([path,hits])});
                console.log(label,++done,'/',total,job.file,job.kind,job.end);
            }
        }));
        save(root+'/'+label+'.json',results);
        return results;
    }
    const rank=r=>Object.keys(r).filter(k=>k!=='base').sort((a,b)=>score(r[b])-score(r[a]));
    let winner;
    try{
        const first=await stage('single',Object.keys(models),'train',8,512);
        const changes=rank(first).filter(n=>score(first[n])>score(first.base));
        const mixes=combine(models,changes);
        const all={...first,...await stage('combined',mixes,'train',8,512)};
        const next=await stage('depth10',['base',...rank(all).slice(0,4)],'train',10,2048);
        const last=await stage('depth12',['base',...rank(next).slice(0,2)],'train',12,Infinity);
        winner=rank(last).find(n=>eligible(last[n],last.base));
        if(winner){
            const checks=[];
            for(const depth of [8,10,12]){
                const r=await stage('holdout'+depth,['base',winner],'validation',depth,Infinity);
                checks.push(eligible(r[winner],r.base));
            }
            if(!checks.every(Boolean)) winner=null;
        }
        save(root+'/selection.json',{id,changes,mixes,winner:winner||null,smoke});
        console.log('selection',winner||'none');
    }finally{await Promise.all(pool.map(w=>w.terminate()));}
    if(!winner || smoke || !process.argv.includes('--match')) return;
    const excluded=new Set(),games=new Set();
    for(const part of Object.values(data)) for(const x of [...part.deep,...part.pdn]){
        excluded.add(x.fen);
        if(x.opening) excluded.add(x.opening);
        if(x.gameId) games.add(x.gameId);
    }
    const openings=await collectOpenings('data/pdn/russian2012.pdn',500,8,20261231,
        {mode:'validation',validationModulo:10,validationFold:0,uniquePositions:true,excludedFens:[...excluded]});
    const openingsData=openings.filter(x=>!games.has(x.sourceGame)).slice(0,100);
    assert.equal(openingsData.length,100);
    const report=await run({threads:1,pairWorkers:4,maxGames:200,timeMs:250,resume:true,
        outputDir:root+'/match',candidateEvalFile:root+'/'+winner+'.json',openingsData,
        onProgress:p=>{if(p.phase!=='move') console.log('match',p.games||p.phase);}});
    console.log(report);
}
if(!isMainThread && workerData?.weights) worker();
else if(require.main===module) main().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={singles,combine};
