'use strict';
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { Engine } = require('../engine');
const { parsePosition, formatPosition } = require('../notation');
const { move64ToString } = require('../movegen');
const { moves } = require('./promotion-suite');
const { digest, validateGame, orderedReport } = require('./parallel-match');

function pick(game) {
    const player = game.points === 1 ? 'baseline' : 'candidate';
    const clip = n => Math.max(-500, Math.min(500, n));
    let best;
    for (const [i,m] of game.moves.entries()) {
        if (m.player !== player || m.forced) continue;
        // Compare successive decisions of the loser, skipping forced replies.
        const next = game.moves.slice(i+1).find(x => x.player === player && !x.forced);
        const drop = clip(m.score) - (next ? clip(next.score) : -500);
        if (!best || drop > best.drop) best = { player, i, drop, played: m.move,
            score: m.score, depth: m.depth, lo: m.lo, hi: m.hi };
    }
    return best;
}

function decisions(game, previous) {
    const anchor = pick(game);
    if (!anchor) return [];
    const rows = [];
    for (let i=anchor.i; i>=0 && rows.length<=previous; i--) {
        const m=game.moves[i];
        if (m.forced || m.player!==anchor.player) continue;
        rows.push({player:m.player,i,anchor:anchor.i,back:rows.length,played:m.move,
            score:m.score,depth:m.depth,lo:m.lo,hi:m.hi,reviewDepth:m.depth+3});
    }
    return rows;
}

function collect(dir, previous=0) {
    const read = name => JSON.parse(fs.readFileSync(dir+'/'+name+'.json'));
    const m = read('campaign'), r = read('report'), cases = [], pairs = [];
    assert.equal(digest(m.identityData), m.identity);
    assert.equal(digest(m.openings), m.openingsSha256);
    const o = {...m.identityData.parameters, maxGames:r.maxGames};
    for (let i=0; i<r.completedPairs; i++) {
        const t = read('pair-'+String(i).padStart(6,'0'));
        assert.equal(t.identity,m.identity);
        assert.equal(t.sha256,digest(t.pair));
        assert.equal(t.pair.index,i);
        assert.equal(t.pair.games.length,2);
        pairs.push(t.pair);
        for (const [reverse,g] of t.pair.games.entries()) {
            validateGame(g,m.openings[i],reverse,o);
            if (g.points === 0.5) continue;
            for (const x of previous ? decisions(g,previous) : [pick(g)].filter(Boolean)) cases.push({pair:i, reverse, ...x, opening:g.opening,
                prefix:g.moves.slice(0,x.i).map(m=>[m.lo,m.hi])});
        }
    }
    assert.deepEqual({...orderedReport(pairs,o),identity:m.identity,format:m.format},r);
    return { identity:m.identity, cases, losses:r.wins+r.losses };
}

function review(engine,x,depth) {
    const p = parsePosition(x.opening);
    for (const [lo,hi] of x.prefix) p.doMove64(lo,hi);
    const lines = moves(p).map(m=>{
        engine.searcher.clear();
        const values = [];
        for (let d=1; d<=depth; d++) {
            const r = engine.searcher.searchRootMove(p,m.lo,m.hi,d);
            assert.ok(r.completed && r.exact);
            if (d === depth-2 || d === depth) values.push({score:r.score,
                pv:r.pv.map(a=>move64ToString(a.lo,a.hi))});
        }
        return {move:m.text,lo:m.lo,hi:m.hi,values};
    });
    return {...x,fen:formatPosition(p),lines,...compare(lines,x)};
}
function compare(lines,x) {
    const played = lines.find(m=>m.lo===x.lo && m.hi===x.hi);
    const ranked = lines.map(m=>({...m,gaps:m.values.map((v,j)=>v.score-played.values[j].score)}))
        .sort((a,b)=>b.gaps[1]-a.gaps[1]);
    const best = ranked[0];
    return {best:best.move,gaps:best.gaps,stable:best.gaps.every(v=>v>=50)};
}

const model = 'models/eval-strategic-domain-v1.json', tb = 'tablebases/endgames-compact/tablebases.json';
function loadMixed(dir) {
    const {sha256}=require('./sprt-match');
    const manifest=JSON.parse(fs.readFileSync(dir+'/manifest.json'));
    const cases=[];
    for (const part of ['train','validation']) {
        const name='pending-'+part+'.jsonl', file=dir+'/'+name;
        assert.equal(sha256(file),manifest.files[name].sha256);
        for (const line of fs.readFileSync(file,'utf8').split('\n').filter(Boolean)) {
            const x=JSON.parse(line);
            assert.ok(x.kind==='pending' && x.part===part && x.reviewDepth===x.depth+3);
            cases.push(x);
        }
    }
    const losses=new Set(cases.map(x=>[x.file,x.pair,x.reverse].join(':'))).size;
    return {identity:digest(manifest),cases,losses};
}
async function main() {
    const [dir='reports/blockade-server-20261226/reports/blockade-confirm',d='14',w='3'] = process.argv.slice(2);
    const mixed=d==='mixed';
    const adaptive=mixed || d==='adaptive';
    const previous=adaptive ? Number(process.argv[5] || 5) : 0;
    assert.ok(!adaptive || Number.isInteger(previous) && previous>=5 && previous<=10);
    const depth=adaptive ? null : Number(d), workers=Number(w);
    assert.ok(adaptive || Number.isInteger(depth) && depth>=3 && depth<=64);
    assert.ok(Number.isInteger(workers) && workers>=1 && workers<=32);
    const {identity,cases,losses}=mixed ? loadMixed(dir) : collect(dir,previous);
    if (adaptive) cases.sort((a,b)=>a.reviewDepth-b.reviewDepth || a.back-b.back);
    const files = [...fs.readdirSync('.').filter(f=>f.endsWith('.js')).sort(), __filename,require.resolve('./verify-losses'), model,tb,'config/search-config.json'];
    const key=digest([identity,depth,process.version,files.map(f=>digest(fs.readFileSync(f,'utf8'))),cases]);
    const out='reports/loss-review-'+key.slice(0,16);
    fs.mkdirSync(out,{recursive:true});
    console.log(out, cases.length,'/',losses,'losses');
    const results = [], queue=[];
    for (const [i,x] of cases.entries()) {
        const file=out+'/'+i+'.json';
        if (!fs.existsSync(file)) { queue.push({x,file}); continue; }
        const t=JSON.parse(fs.readFileSync(file));
        assert.equal(t.hash,digest([key,i,t.row]));
        results.push(t.row);
    }
    console.log('resumed',results.length,'pending',queue.length);
    function exportRows() {
        if (!adaptive) return;
        const {promising}=require('./verify-losses');
        const selected=results.filter(promising);
        for (const split of ['train','validation']) {
            const rows=selected.filter(x=>mixed ? x.part===split : (x.pair%5===0)===(split==='validation'));
            fs.writeFileSync(out+'/'+split+'.jsonl.tmp',rows.map(x=>JSON.stringify(x)+'\n').join(''));
            fs.renameSync(out+'/'+split+'.jsonl.tmp',out+'/'+split+'.jsonl');
        }
    }
    exportRows();
    const pool=[];
    try {
        await Promise.all(Array.from({length:Math.min(workers,queue.length)},()=>new Promise((resolve,reject)=>{
            const worker=new Worker(__filename,{workerData:depth});
            pool.push(worker);
            worker.on('error',reject);
            worker.on('exit',code=>{if(code) reject(Error('Worker exit '+code));});
            function next() {
                const job=queue.shift();
                if (!job) return resolve();
                worker.once('message',row=>{
                    try {
                        const hash=digest([key,cases.indexOf(job.x),row]);
                        fs.writeFileSync(job.file+'.tmp',JSON.stringify({hash,row}));
                        fs.renameSync(job.file+'.tmp',job.file);
                        results.push(row);
                        if (results.length%10===0) { exportRows(); console.log(results.length,'/',cases.length); }
                        next();
                    } catch(e) { reject(e); }
                });
                worker.postMessage(job.x);
            }
            next();
        })));
    } finally { await Promise.all(pool.map(w=>w.terminate())); }
    results.sort((a,b)=>a.pair-b.pair || a.reverse-b.reverse || a.i-b.i);
    for (const player of ['baseline','candidate']) {
        const rows=results.filter(x=>x.player===player);
        console.log(player,rows.length,'stable alternatives',rows.filter(x=>x.stable).length);
    }
    exportRows();
    fs.writeFileSync(out+'/report.json',JSON.stringify({identity,key,depth,model,losses,results}));
}
if (!isMainThread && require.main===module) {
    const e=new Engine({book:false,hashMb:16,evalFile:model,tablebaseFile:tb});
    assert.equal(e.tablebase?.maxPieces,4);
    parentPort.on('message',x=>parentPort.postMessage(review(e,x,workerData ?? x.reviewDepth)));
} else if (require.main===module) main().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={pick,compare,review,collect,decisions,loadMixed};
