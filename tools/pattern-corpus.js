'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readGames,replayGame} = require('../pdn');
const {formatPosition,parsePosition} = require('../notation');
const {hasCapture} = require('../movegen');
const {popcount} = require('../bitboard');
const {key} = require('./promotion-suite');
const {sha256} = require('./sprt-match');
const {RULES_REVISION} = require('../tablebase');
const dir = 'data/training/pattern-v1';
const pdn = 'data/pdn/russian2012.pdn';
const labels = 'data/nnue/dataset-v2.pdn-train.jsonl';
const controls = ['test/control-v1.json','test/quiet-combinations.json'];
const read = f => JSON.parse(fs.readFileSync(f));
function split(family) {
    return createHash('sha256').update(family).digest()[0]<51?'validation':'train';
}
function eligible(p) {
    return !(p.b[1]|p.b[3]) && popcount(p.b[0]|p.b[2])>=5 && !hasCapture(p,p.sideToMove);
}
function reserved() {
    return new Set(controls.flatMap(f=>read(f).cases.map(x=>key(x.fen))));
}
async function build() {
    const excluded=reserved(), wanted=new Map(), rows=new Map();
    assert.equal(sha256(pdn),read(controls[1]).pdnSha256);
    const lines=fs.readFileSync(labels,'utf8').trim().split('\n');
    assert.equal(lines.length,40000);
    for (const line of lines) {
        const x=JSON.parse(line);
        assert.equal(x.rulesRevision,RULES_REVISION);
        assert.equal(x.source,'pdn');
        if (x.depth!==9 || !Number.isFinite(x.score) || Math.abs(x.score)>=3000) continue;
        const p=parsePosition(x.fen);
        if (!eligible(p) || excluded.has(key(x.fen))) continue;
        const group=wanted.get(x.fen) || [];
        group.push(x);
        wanted.set(x.fen,group);
    }
    let games=0, valid=0;
    for await (const game of readGames(pdn)) {
        const id=games++;
        if (id%7!==3 || id%10===0 || game.headers.FEN) continue;
        let family;
        const found=[];
        const replay=replayGame(game,(p,move,ply)=>{
            if (ply===8) family=formatPosition(p);
            if (ply<16 || ply%8) return;
            const fen=formatPosition(p);
            if (wanted.has(fen)) found.push({fen,game:id,ply,family});
        });
        if (!replay.ok) continue;
        valid++;
        for (const x of found) {
            const k=key(x.fen);
            if (rows.has(k)) {
                if (rows.get(k)?.family!==family) rows.set(k,null);
                continue;
            }
            const scores=wanted.get(x.fen);
            if (scores.some(t=>t.score!==scores[0].score)) { rows.set(k,null); continue; }
            rows.set(k,{...x,score:scores[0].score,depth:9,rulesRevision:RULES_REVISION});
        }
    }
    const manifest={format:'pattern-corpus-v1',games,valid,eligibleFens:wanted.size,
        inputs:Object.fromEntries([pdn,labels,...controls,'tools/pattern-corpus.js'].map(f=>[f,sha256(f)]))};
    fs.mkdirSync(dir,{recursive:true});
    for (const part of ['train','validation']) {
        const data=[...rows.values()].filter(x=>x && split(x.family)===part);
        assert.ok(data.length);
        const file=dir+'/'+part+'.jsonl';
        fs.writeFileSync(file,data.map(x=>JSON.stringify(x)).join('\n')+'\n',{flag:'wx'});
        manifest[part]={file,sha256:sha256(file),positions:data.length,
            games:new Set(data.map(x=>x.game)).size,families:new Set(data.map(x=>x.family)).size};
    }
    fs.writeFileSync(dir+'/manifest.json',JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
    console.log(manifest);
}
if(require.main===module) build().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={dir,eligible,reserved,split};
