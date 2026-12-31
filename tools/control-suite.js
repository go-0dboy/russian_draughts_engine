'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Position } = require('../position');
const { formatPosition, parsePosition } = require('../notation');
const { TablebaseSet } = require('../tablebase-set');
const { moves, after } = require('./promotion-suite');
const { readGames, replayGame } = require('../pdn');
const { extract } = require('../evaluate-blockade');
const { sha256 } = require('./sprt-match');
const { positionKey } = require('../book');
const { MoveList, generateAllMoves } = require('../movegen');
const manifest='tablebases/endgames-compact/tablebases.json';
const output='test/control-v1.json';
const quotas={capture:60,transition:60,promotion:60,sacrifice:60,kings:60,blockade:40};
const seed=20261227;
function rotate(p){
    const q=new Position();
    q.clear();
    for(let i=0;i<32;i++){
        const piece=p.getPiece(i);
        if(piece) q.setPiece(31-i,((piece-1)^2)+1);
    }
    q.setSideToMove(1-p.sideToMove);
    return q;
}
function classify(p,kind,tb){
    const legal=moves(p);
    if(legal.length<2) return;
    if(kind==='blockade'){
        const groups=[];
        extract(p,{},groups);
        if(legal[0].hi || !groups.some(g=>!g.safe&&!g.capture&&g.size>=3)) return;
        return {wdl:null,lines:legal.map(({lo,hi})=>({lo,hi,wdl:null}))};
    }
    if((kind==='capture'||kind==='transition')!==Boolean(legal[0].hi)) return;
    const lines=[];
    for(const m of legal){
        const q=after(p,m),probe=tb.probeScore(q);
        if(!probe) return;
        const replies=kind==='sacrifice'?moves(q):[];
        const offer=replies.length>0 && replies.every(r=>r.hi & (1<<m.to));
        lines.push({lo:m.lo,hi:m.hi,wdl:-probe.wdl||0,offer});
    }
    const wdl=Math.max(...lines.map(l=>l.wdl));
    if(lines.every(l=>l.wdl===wdl)) return;
    if(kind==='sacrifice' && !lines.some(l=>l.offer && l.wdl===wdl)) return;
    if(kind==='promotion' && !lines.some((l,i)=>legal[i].promo && l.wdl===wdl)) return;
    if(kind!=='transition'){
        const root=tb.probeScore(p);
        if(!root) return;
        assert.equal(root.wdl,wdl);
    }
    return {wdl,lines:lines.map(({lo,hi,wdl})=>({lo,hi,wdl}))};
}
function generate(tb){
    let state=seed;
    const rand=n=>Math.floor(((state=(Math.imul(1664525,state)+1013904223)>>>0)/4294967296)*n);
    const pool=[],seen=new Set(),list=new MoveList(),p=new Position();
    for(const [kind,count] of Object.entries(quotas)){
        let found=0;
        for(let trial=0;trial<150000 && found<count*2;trial++){
            p.clear();
            const n=kind==='transition'?5:kind==='blockade'?10:4;
            const side=found%2;
            p.setSideToMove(side);
            for(let j=0;j<n;j++){
                let s;
                const color=j<(n===5?2:n/2)?side:1-side;
                const king=kind==='kings'||(kind!=='blockade' && rand(4)===0);
                do {s=rand(32);} while(p.getPiece(s)||(!king && (s>>2)===(color?7:0)));
                p.setPiece(s,1+2*color+Number(king));
            }
            generateAllMoves(p,side,list);
            if(list.count<2) continue;
            if(kind==='blockade'){
                const groups=[];
                extract(p,{},groups);
                if(!groups.some(g=>!g.safe&&!g.capture&&g.size>=3)) continue;
            }
            const result=classify(p,kind,tb);
            if(!result) continue;
            const keys=[positionKey(p),positionKey(rotate(p))];
            if(keys.some(k=>seen.has(k))) continue;
            keys.forEach(k=>seen.add(k));
            pool.push({kind,fen:formatPosition(p),side,keys,...result});
            found++;
        }
        console.log(kind,found);
    }
    return pool;
}
async function build(){
    const tb=TablebaseSet.load(manifest);
    const pool=generate(tb);
    tb.close();
    const excluded=new Set(),wanted=new Set(pool.flatMap(x=>x.keys)),sources={};
    const record=p=>{const k=positionKey(p);if(wanted.has(k))excluded.add(k);};
    const corpus='data/pdn/russian2012.pdn';
    let games=0;
    for await(const g of readGames(corpus)){
        const r=replayGame(g,record);
        assert.ok(r.ok);
        record(r.position);
        games++;
    }
    sources[corpus]=sha256(corpus);
    const book='books/book-extended-candidate.json';
    sources[book]=sha256(book);
    for(const k of Object.keys(JSON.parse(fs.readFileSync(book)).positions)) excluded.add(k);
    const files=[...fs.globSync(['data/nnue/*.jsonl','data/policy/*.jsonl','reports/mixed-v?/*.jsonl',
        'data/training/*/*.jsonl','test/*.json'])].filter(f=>f!==output).sort();
    for(const file of files){
        sources[file]=sha256(file);
        const text=fs.readFileSync(file,'utf8');
        for(const m of text.matchAll(/"fen"\s*:\s*"([^"]+)"/g)) record(parsePosition(m[1]));
    }
    const archives=JSON.parse(fs.readFileSync('reports/mixed-v1/manifest.json')).archives;
    for(const {file,games} of archives) for(let i=0;i<games/2;i++){
        const pair=file.replace('campaign.json','pair-'+String(i).padStart(6,'0')+'.json');
        for(const game of JSON.parse(fs.readFileSync(pair)).pair.games){
            const q=parsePosition(game.opening);record(q);
            for(const m of game.moves){q.doMove64(m.lo,m.hi);record(q);}
        }
    }
    const cases=[];
    for(const [kind,n] of Object.entries(quotas)) for(const side of [0,1]){
        const selected=pool.filter(x=>x.kind===kind && x.side===side && !x.keys.some(k=>excluded.has(k))).slice(0,n/2);
        assert.equal(selected.length,n/2,kind);
        for(const {keys,...row} of selected) cases.push(row);
    }
    const data={seed,games,archives,manifest:sha256(manifest),sources,cases};
    fs.writeFileSync(output,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
    console.log(cases.length,sha256(output));
}
if(require.main===module) build().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={rotate,quotas,classify};
