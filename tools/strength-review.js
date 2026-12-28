'use strict';

// Read-only diagnostics for the December strength review. Requires local 1–4 tables.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Engine } = require('../engine');
const { parsePosition, findLegalMove, formatPdnMove, formatPosition } = require('../notation');
const { MoveList } = require('../movegen');
const { moves } = require('./promotion-suite');

function examples() {
    const e = new Engine({ book: false, hashMb: 4 });
    assert.equal(e.tablebase?.maxPieces, 4);
    const start = 'B:WKb8,Ke7:BKc1,Kh2';
    const prefix = ['h2-g1','b8-a7','g1-h2'];
    e.setPosition(start, prefix);
    const position = e.fen();
    const root = e.tablebase.probeScore(e.position);
    const choices = moves(e.position).map(m => {
        e.position.doMove64(m.lo, m.hi);
        const child = e.tablebase.probeScore(e.position);
        e.position.undoMove();
        return { move:m.text, wdl:child ? -child.wdl || 0 : null };
    });
    const result = e.search({depth:12});
    e.makeMove('a7-b8');
    const repeat = { count:e.position.repetitionCount(), status:e.status(), child:e.tablebase.probeScore(e.position) };
    const line = [];
    for (let i=0; i<3; i++) {
        const r = e.search({depth:4});
        const pdn = formatPdnMove(e.position,r.moveLo,r.moveHi);
        const copy = new Engine({book:false,hashMb:1,tablebase:false});
        copy.setPosition(e.fen());
        line.push({bestMove:r.bestMove,pdn,accepted:copy.makeMove(r.bestMove)});
        assert.ok(e.makeMove(pdn));
    }
    const outcome = e.status();
    const cycle = [...prefix,'a7-b8'];
    e.setPosition(start,[...cycle,...cycle]);
    const before = e.status();
    e.loadEval('models/eval-strategic-domain-v1.json');
    return {position,root,choices,choice:result.bestMove,score:result.score,repeat,line,outcome,
        reload:{before,after:e.status()}};
}

function profileAudit() {
    const profiles = {fixed:{},noExtensions:{maxExtensions:0},earlyLMR:{lmrMoveIndex:3,lmrMinDepth:3},timed:{}};
    const engines = Object.entries(profiles).map(([name,searchOptions])=>
        [name,new Engine({book:false,hashMb:4,searchOptions})]);
    const stats = {};
    for (const [set,limit] of [['deep-train',160],['deep-validation',50],['pdn-validation',200]]) {
        const data=fs.readFileSync('reports/mixed-v2/'+set+'.jsonl','utf8').trim().split('\n').slice(0,limit).map(JSON.parse);
        assert.equal(data.length,limit);
        const totals=stats[set]={};
        for (const x of data) {
            let reference;
            for (const [name,e] of engines) {
                e.setPosition(x.opening || x.fen);
                for (const move of x.prefix || []) e.position.doMove64(...move);
                assert.equal(formatPosition(e.position),x.fen);
                e.searcher.clear();
                const r=e.search(name==='timed'?{depth:10,timeMs:60000}:{depth:10});
                assert.ok(r.timeMs<60000);
                reference ??= r;
                const t=totals[name] ??= {hits:0,changed:0,nodes:0,earlyStops:0};
                t.changed+=Number(r.moveLo!==reference.moveLo || r.moveHi!==reference.moveHi);
                t.hits+=Number(x.targets.some(([lo,hi])=>lo===r.moveLo && hi===r.moveHi));
                t.nodes+=r.nodes;
                t.earlyStops+=Number(r.depth<10);
            }
        }
        console.log(set,totals);
    }
    return stats;
}

function archiveAudit() {
    const {archives}=JSON.parse(fs.readFileSync('reports/mixed-v1/manifest.json'));
    const e=new Engine({book:false,hashMb:1});
    assert.equal(e.tablebase?.maxPieces,4);
    const list=new MoveList();
    const stats={games:0,plies:0,multiple:0,rejected:0,wrong:0,pdnErrors:0,
        repeated:0,probed:0,decisive:0};
    for (const {file,games} of archives) for(let i=0;i<games/2;i++){
        const path=file.replace('campaign.json','pair-'+String(i).padStart(6,'0')+'.json');
        const {pair}=JSON.parse(fs.readFileSync(path));
        for(const game of pair.games){
            stats.games++;
            const p=parsePosition(game.opening);
            for(const m of game.moves){
                stats.plies++;
                if(m.hi & (m.hi-1)){
                    stats.multiple++;
                    const parsed=findLegalMove(p,m.move,list);
                    if(!parsed) stats.rejected++;
                    else if(parsed.lo!==m.lo || parsed.hi!==m.hi) stats.wrong++;
                    const pdn=findLegalMove(p,formatPdnMove(p,m.lo,m.hi),list);
                    if(!pdn || pdn.lo!==m.lo || pdn.hi!==m.hi) stats.pdnErrors++;
                }
                p.doMove64(m.lo,m.hi);
                if(p.repetitionCount()!==2) continue;
                stats.repeated++;
                const hit=e.tablebase.probeScore(p);
                if(!hit) continue;
                stats.probed++;
                if(hit.wdl) stats.decisive++;
            }
        }
    }
    return stats;
}

if (require.main === module) {
    if (process.argv.includes('--archives')) console.log(archiveAudit());
    console.log(JSON.stringify(examples(),null,2));
    if (process.argv.includes('--profiles')) profileAudit();
}
module.exports={examples,profileAudit};
