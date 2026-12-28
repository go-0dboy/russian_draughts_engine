'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {dirname}=require('node:path');
const {digest,validateGame}=require('./parallel-match');
const {decisions}=require('./review-losses');
const {key}=require('./promotion-suite');
const {readGames,replayGame}=require('../pdn');
const {whiteResult}=require('../book');
const {formatPosition,parsePosition}=require('../notation');
const {MoveList,generateAllMoves}=require('../movegen');
const {check}=require('./check-loss-review');
const {sha256}=require('./sprt-match');
const out='reports/mixed-v1', deep='reports/loss-review-5ab1c292ba726107';
const campaign='reports/blockade-server-20261226/reports/blockade-confirm';
const corpus='data/pdn/russian2012.pdn';
const read=f=>JSON.parse(fs.readFileSync(f));
const split=id=>parseInt(digest(id).slice(0,8),16)%5===0?'validation':'train';
async function build(){
    check(deep,campaign);
    const used=new Set(),excluded=new Set(),groups=new Map(),rows=[],archives=[];
    function add(x){
        const k=key(x.fen);
        if(used.has(k)) return false;
        used.add(k);
        rows.push(x);
        return true;
    }
    for(const part of ['train','validation']){
        for(const line of fs.readFileSync(deep+'/'+part+'.jsonl','utf8').trim().split('\n').filter(Boolean)){
            const x=JSON.parse(line), group=key(x.opening);
            groups.set(group,part);
            const best=Math.max(...x.lines.map(m=>m.values[1].score));
            assert.ok(add({kind:'deep',part,fen:x.fen,opening:x.opening,prefix:x.prefix,pair:x.pair,
                targets:x.lines.filter(m=>m.values[1].score===best).map(m=>[m.lo,m.hi])}));
        }
    }
    for(const x of read(deep+'/report.json').results) used.add(key(x.fen));
    for(const file of [...fs.globSync('reports/**/campaign.json')].sort()){
        const m=read(file), dir=dirname(file);
        if(!m.openings || !m.identityData) continue;
        const r=read(dir+'/report.json');
        assert.equal(m.identity,digest(m.identityData));
        assert.equal(r.identity,m.identity);
        assert.equal(m.openingsSha256,digest(m.openings));
        const start=rows.length;
        for(let i=0;i<r.completedPairs;i++){
            const t=read(dir+'/pair-'+String(i).padStart(6,'0')+'.json');
            assert.equal(t.identity,m.identity);
            assert.equal(t.sha256,digest(t.pair));
            assert.equal(t.pair.index,i);
            assert.equal(t.pair.games.length,2);
            const opening=m.openings[i],group=key(opening.fen);
            excluded.add(opening.sourceGame);
            for(const [reverse,g] of t.pair.games.entries()){
                validateGame(g,opening,reverse,m.identityData.parameters);
                if(g.points===0.5) continue;
                for(const x of decisions(g,5)){
                    const p=parsePosition(g.opening);
                    const prefix=g.moves.slice(0,x.i).map(m=>[m.lo,m.hi]);
                    for(const move of prefix) p.doMove64(...move);
                    add({kind:'pending',part:groups.get(group)||split(group),fen:formatPosition(p),
                        file,pair:i,reverse,opening:g.opening,prefix,...x});
                }
            }
        }
        archives.push({file,identity:m.identity,games:r.completedPairs*2,added:rows.length-start});
    }
    console.log('archives',archives.length,'games',archives.reduce((n,a)=>n+a.games,0),'rows',rows.length);
    const list=new MoveList(),pool=[];
    let gameId=0;
    for await(const game of readGames(corpus)){
        gameId++;
        const result=whiteResult(game.result);
        if(!result || excluded.has(gameId) || game.headers.FEN) continue;
        const batch=[];
        const replay=replayGame(game,(p,m,i)=>{
            if(i<14 || i>=game.moves.length-2 || (p.sideToMove===0)!==(result===1)) return;
            generateAllMoves(p,p.sideToMove,list);
            if(list.count>1) batch.push({kind:'pdn',fen:formatPosition(p),gameId,ply:i+1,targets:[[m.lo,m.hi]]});
        });
        if(!replay.ok || !batch.length) continue;
        const rank=digest(game.moves);
        pool.push({rank,row:batch[parseInt(rank.slice(0,8),16)%batch.length]});
    }
    let count=0;
    for(const {rank,row} of pool.sort((a,b)=>a.rank.localeCompare(b.rank))){
        if(add({...row,part:split(rank)}) && ++count===10000) break;
    }
    fs.mkdirSync(out,{recursive:true});
    const files={};
    for(const kind of ['pending','pdn','deep']) for(const part of ['train','validation']){
        const name=kind+'-'+part+'.jsonl',file=out+'/'+name;
        const selected=rows.filter(x=>x.kind===kind && x.part===part);
        fs.writeFileSync(file,selected.map(x=>JSON.stringify(x)+'\n').join(''));
        files[name]={count:selected.length,sha256:sha256(file)};
        console.log(name,selected.length);
    }
    fs.writeFileSync(out+'/manifest.json',JSON.stringify({archives,gameId,corpus:sha256(corpus),files},null,2));
}
if(require.main===module) build().catch(e=>{console.error(e);process.exitCode=1;});
