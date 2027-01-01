'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {Engine}=require('../engine');
const {run,normalize}=require('../tools/parallel-match');
const model='models/eval-strategic-domain-v1.json';
function engine(searchOptions){
    return new Engine({hashMb:4,evalFile:model,tablebase:false,book:false,searchOptions});
}
const oracle=[
    ['startpos',[599,0,-6,34726],[533,0,11,11373]],
    ['W:Wc3,e3:Bb4,f4',[1429,65536,0,707],[1429,65536,0,393]],
    ['W:WKc3,Kg3:BKa7,Ke7',[917,0,2,92221],[917,0,2,42390]]
];
test('auto preserves historical signatures with root ordering disabled',()=>{
    for(const profile of ['auto','fixed','timed']){
        const e=engine({profile,rootPvFirst:false});
        for(const [fen,fixed,timed] of oracle) for(const timeMs of [Infinity,60000]){
            e.setPosition(fen);
            e.searcher.clear();
            const r=e.search({depth:8,timeMs});
            const isTimed=profile==='timed'||(profile==='auto'&&isFinite(timeMs));
            assert.deepEqual([r.moveLo,r.moveHi,r.score,r.nodes],isTimed?timed:fixed);
            assert.equal(Number.isFinite(e.searcher.deadline),Number.isFinite(timeMs));
        }
    }
    assert.throws(()=>engine({profile:'typo'}),/profile/);
});
test('each active search control changes the tree independently',()=>{
    const nodes=opts=>engine({profile:'fixed',...opts}).search({depth:8}).nodes;
    const original=nodes({});
    for(const opts of [{maxExtensions:0},{lmrMinDepth:3},{lmrMoveIndex:3}])
        assert.notEqual(nodes(opts),original);
});

test('the timed search orders the previous PV move first and starts each root without it', () => {
    const e = engine();
    const s = e.searcher, root = s._root;
    const hints = [];
    s._root = function (position, depth, alpha, beta, lo, hi) {
        hints.push([depth, lo, hi]);
        return root.call(this, position, depth, alpha, beta, lo, hi);
    };
    const first = e.search({ depth: 1, timeMs: 60000 });
    e.search({ depth: 2, timeMs: 60000 });
    assert.deepEqual(hints, [[1, 0, 0], [1, 0, 0], [2, first.moveLo, first.moveHi]]);
    hints.length = 0;
    const fixed = e.search({ depth: 2 });
    assert.equal(fixed.depth, 2);
    assert.deepEqual(hints, [[1, 0, 0], [2, 0, 0]]);
});

test('aspiration switches directly to a full window for a forced win or loss', () => {
    const { VALUE_INFINITE } = require('../types');
    const { VALUE_TABLEBASE } = require('../tablebase');
    for (const sign of [-1, 1]) {
        const e = engine({ aspirationEnabled: true, aspirationMinDepth: 2, aspirationInitialWindow: 24 });
        const windows = [];
        e.searcher._root = (_position, depth, alpha, beta) => {
            if (depth === 2) windows.push([alpha, beta]);
            return { moveLo: 1, moveHi: 0, score: depth === 1 ? 0 : sign * (VALUE_TABLEBASE - 10) };
        };
        const result = e.search({ depth: 2 });
        assert.deepEqual(windows, [[-24, 24], [-VALUE_INFINITE, VALUE_INFINITE]]);
        assert.equal(result.depth, 2);
        assert.equal(result.score, sign * (VALUE_TABLEBASE - 10));
    }
});

test('expired aspiration search returns the last completed iteration', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    for (const score of [-40, 40]) {
        const e = engine({ aspirationEnabled: true, aspirationMinDepth: 2, aspirationInitialWindow: 24 });
        now = 0;
        const calls = [], info = [];
        e.searcher._root = (_position, depth) => {
            calls.push(depth);
            if (depth === 1) return { moveLo: 1, moveHi: 0, score: 0 };
            now = 50;
            return { moveLo: 2, moveHi: 0, score };
        };
        const result = e.search({ depth: 3, timeMs: 50, onInfo: r => info.push(r.depth) });
        assert.deepEqual(calls, [1, 2]);
        assert.deepEqual(info, [1]);
        assert.equal(result.depth, 1);
        assert.equal(result.moveLo, 1);
        assert.equal(result.score, 0);
    }
});

test('a late root move change extends the deadline once within the supplied cap', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const e = engine();
    for (const [unstableTimeMs, flipAt, expectedDepth, expectedDeadline] of [
        [undefined, 5, 6, 100],
        [150, 5, 8, 150],
        [150, 4, 6, 100],
    ]) {
        now = 0;
        e.searcher._root = (_position, depth) => {
            now += 10;
            if (depth === 5) now += 40;
            const moveLo = depth >= flipAt ? (depth >= 7 ? 3 : 2) : 1;
            return { score: 0, moveLo, moveHi: 0 };
        };
        const result = e.searcher.search(e.position, { depth: 8, timeMs: 100, unstableTimeMs });
        assert.equal(result.depth, expectedDepth);
        assert.equal(e.searcher.deadline, expectedDeadline);
        assert.equal(Boolean(result.timeExtended), expectedDeadline === 150);
    }
});
test('different policies follow players through color swap, worker and resume',async t=>{
    const outputDir=fs.mkdtempSync(path.join(os.tmpdir(),'policy-'));
    t.after(()=>fs.rmSync(outputDir,{recursive:true,force:true}));
    const options={outputDir,depth:5,maxPly:4,threads:1,hashMb:2,timeMs:1000,
        pairWorkers:2,tablebase:false,warmDepth:0,maxGames:2,resume:true,
        openingsData:[{fen:engine().fen(),sourceGame:1}],
        baselineSearch:{profile:'fixed'},candidateSearch:{profile:'timed',timedLmrMoveIndex:5}};
    assert.throws(()=>normalize({...options,candidateSearch:{typo:3}}));
    await run(options);
    const {pair}=JSON.parse(fs.readFileSync(path.join(outputDir,'pair-000000.json')));
    for(const game of pair.games){
        for(const player of ['baseline','candidate']){
            const m=game.moves.find(m=>m.player===player&&!m.forced);
            const b=player==='baseline';
            assert.equal(m.policy.profile,b?'fixed':'timed');
            assert.equal(m.policy.moveIndex,b?4:5);
            assert.equal(m.policy.maxExtensions,b?1:0);
            assert.ok(Number.isFinite(m.policy.ttHits));
        }
    }
    await run(options);
    await assert.rejects(run({...options,candidateSearch:{profile:'fixed'}}),/Incompatible/);
});

test('timed LMR counters track reduced re-searches and reset for each root',()=>{
    const signatures=[];
    for(const k of [3,4]){
        const e=engine({profile:'timed',timedLmrMinDepth:k,timedLmrMoveIndex:k});
        const s=e.searcher;
        const r=e.search({depth:10});
        assert.deepEqual([s.activeLmrMinDepth,s.activeLmrMoveIndex,s.activeMaxExtensions],[k,k,0]);
        assert.ok(s.lmrReductions>0 && s.lmrResearches>0 && s.lmrResearches<=s.lmrReductions);
        signatures.push([r.nodes,s.lmrReductions,s.lmrResearches]);
        s.searchRootMove(e.position,r.moveLo,r.moveHi,1);
        assert.deepEqual([s.lmrReductions,s.lmrResearches],[0,0]);
        e.search({depth:1});
        assert.deepEqual([s.lmrReductions,s.lmrResearches],[0,0]);
    }
    assert.notEqual(signatures[0][0],signatures[1][0]);
    assert.notEqual(signatures[0][1],signatures[1][1]);
});
