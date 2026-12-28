'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {geometry,indices,FORMAT}=require('../evaluate-pattern');
const {createClassicalEvaluator}=require('../evaluator-loader');
const base=require('../models/eval-strategic-domain-v1.json');
const {parsePosition}=require('../notation');
const {Engine}=require('../engine');
const {Position}=require('../position');
const {dir}=require('../tools/pattern-corpus');
const {verify}=require('../tools/train-patterns');
const {squareRow,squareCol}=require('../types');
const sample='W:Wa1,c3,d4,g3:Bb6,d6,f6,h8';
function rotate(p) {
    const q=new Position(); q.clear();
    for(let s=0;s<32;s++) {
        const x=p.getPiece(s);
        if(x) q.setPiece(31-s,((x-1)^2)+1);
    }
    q.setSideToMove(1-p.sideToMove);
    return q;
}
for(const [name,count] of [['X5',18],['F6',12]]) {
    test(name+' complete geometry and colour rotation',()=>{
        const g=geometry(name), p=parsePosition(sample);
        assert.equal(g.windows.length,count);
        for(const {squares} of g.windows) {
            assert.equal(new Set(squares).size,Number(name[1]));
            const origin=squares[0];
            for(const s of squares.slice(1)) {
                const dr=squareRow(s)-squareRow(origin),dc=Math.abs(squareCol(s)-squareCol(origin));
                assert(name==='X5'?Math.abs(dr)===1&&dc===1:dr===-1&&dc===1||dr===-2&&(dc===0||dc===2));
            }
        }
        const a=indices(p,g,[]), b=indices(rotate(p),g,[]);
        for(let i=0;i<a.length;i++) assert.equal(a[i],b[i^1]);
    });
    test(name+' weights bounded, kings bypass and zero correction preserves base',()=>{
        const g=geometry(name), p=parsePosition(sample);
        const m={format:FORMAT,geometry:name,base,weights:Array(g.size).fill(0),scale:16};
        const baseline=createClassicalEvaluator(base);
        assert.equal(createClassicalEvaluator(m)(p),baseline(p));
        m.weights[indices(p,g,[])[0]]=32767;
        const evalFn=createClassicalEvaluator(m);
        assert(Math.abs(evalFn(p)-baseline(p))<=60);
        const king=parsePosition('W:WKa1,c3,d4,g3:Bb6,d6,f6,h8');
        assert.equal(evalFn(king),baseline(king));
        m.weights[0]=32768;
        assert.throws(()=>createClassicalEvaluator(m),/weights/);
    });
    const evalFile='models/eval-pattern-'+name+'-v1.json';
    test(name+' loads through Engine and restores evaluation after search',{skip:!fs.existsSync(evalFile)},()=>{
        const e=new Engine({evalFile,book:false,tablebase:false,hashMb:1});
        e.setPosition(sample);
        const score=e.classicalEvaluator(e.position);
        const baseline=createClassicalEvaluator(base);
        assert.notEqual(score,baseline(e.position));
        const q=rotate(e.position);
        assert.equal(score-baseline(e.position),e.classicalEvaluator(q)-baseline(q));
        assert.ok(e.search({depth:5}).nodes>0);
        assert.equal(e.classicalEvaluator(e.position),score);
        const m=JSON.parse(fs.readFileSync(evalFile));
        assert(m.weights.some(Boolean));
        assert.deepEqual(m.base,base);
    });
}
test('pattern corpus integrity, reserved positions and family split',{skip:!fs.existsSync(dir+'/manifest.json')},()=>{
    assert.equal(verify().length,13838);
});
