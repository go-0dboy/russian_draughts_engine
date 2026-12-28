'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {dir,eligible,reserved,split}=require('./pattern-corpus');
const {key}=require('./promotion-suite');
const {sha256}=require('./sprt-match');
const {parsePosition}=require('../notation');
const {createStrategicEvaluator}=require('../evaluate-strategic');
const {FORMAT,geometry,indices,createPatternEvaluator}=require('../evaluate-pattern');
const base=require('../models/eval-strategic-domain-v1.json');
const read=f=>JSON.parse(fs.readFileSync(f));

function verify() {
    const manifest=read(dir+'/manifest.json');
    for(const [file,hash] of Object.entries(manifest.inputs)) assert.equal(sha256(file),hash);
    const seen=reserved(), games=new Map(), train=[];
    for(const part of ['train','validation']) {
        const m=manifest[part];
        assert.equal(sha256(m.file),m.sha256);
        const rows=fs.readFileSync(m.file,'utf8').trim().split('\n').map(JSON.parse);
        assert.equal(rows.length,m.positions);
        for(const x of rows) {
            const k=key(x.fen);
            assert(!seen.has(k));
            seen.add(k);
            assert.equal(split(x.family),part);
            if(games.has(x.game)) assert.equal(games.get(x.game),x.family);
            games.set(x.game,x.family);
            assert(eligible(parsePosition(x.fen)));
            assert(x.depth===9 && Number.isFinite(x.score) && Math.abs(x.score)<3000);
            if(part==='train') train.push(x);
        }
    }
    assert(train.length>0 && train.length<=100000);
    return train;
}

function fit(rows,name) {
    const g=geometry(name), evaluate=createStrategicEvaluator(base);
    const residual=new Float64Array(rows.length);
    const columns=Array.from({length:g.size},()=>[]);
    const ids=new Uint16Array(g.windows.length*2);
    for(const [i,row] of rows.entries()) {
        const p=parsePosition(row.fen);
        residual[i]=Math.max(-150,Math.min(150,row.score-(p.sideToMove?-1:1)*evaluate(p)));
        const counts=new Map();
        indices(p,g,ids);
        for(let j=0;j<ids.length;j++) {
            const id=ids[j];
            counts.set(id,(counts.get(id)||0)+(j%2?-1:1));
        }
        for(const [id,count] of counts) if(count) columns[id].push(i,count);
    }
    const weights=new Float64Array(g.size);
    for(let epoch=0;epoch<20;epoch++) {
        for(const [id,c] of columns.entries()) {
            let numerator=0, denominator=100;
            for(let j=0;j<c.length;j+=2) {
                const x=c[j+1];
                numerator+=x*(residual[c[j]]+x*weights[id]);
                denominator+=x*x;
            }
            const next=numerator/denominator, delta=next-weights[id];
            for(let j=0;j<c.length;j+=2) residual[c[j]]-=delta*c[j+1];
            weights[id]=next;
        }
    }
    return Array.from(weights,x=>Math.round(x*16));
}

function main() {
    const rows=verify();
    const training={manifest:sha256(dir+'/manifest.json'),samples:rows.length,node:process.version,
        ridge:100,clip:150,epochs:20,trainer:sha256(__filename),runtime:sha256('evaluate-pattern.js')};
    for(const name of ['X5','F6']) {
        const file='models/eval-pattern-'+name+'-v1.json';
        if(fs.existsSync(file)) {
            assert.deepEqual(read(file).training,training);
            continue;
        }
        const model={format:FORMAT,geometry:name,base,scale:16,training,weights:fit(rows,name)};
        createPatternEvaluator(model);
        fs.writeFileSync(file,JSON.stringify(model)+'\n',{flag:'wx'});
        console.log(file,sha256(file),model.weights.filter(Boolean).length);
    }
}
if(require.main===module) main();
module.exports={verify,fit};
