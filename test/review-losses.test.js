'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {pick,compare,review}=require('../tools/review-losses');
const {Engine}=require('../engine');
const {parsePosition}=require('../notation');
const {moves}=require('../tools/promotion-suite');

test('loss selection follows the losing side and ignores forced scores',()=>{
    for(const points of [0,1]){
        const player=points?'baseline':'candidate';
        const choices=[100,0,-450].map(score=>({player,score}));
        const game={points,moves:[choices[0],{player,forced:true,score:-99999},
            {player:points?'candidate':'baseline',score:500},choices[1],choices[2]]};
        assert.equal(pick(game).i,3);
        assert.equal(pick(game).player,player);
    }
});
test('an alternative must beat the actual encoded move at both depths',()=>{
    const line=(hi,a,b)=>({lo:1,hi,move:String(hi),values:[{score:a},{score:b}]});
    const played=line(1,-20,-30);
    assert.equal(compare([played,line(2,29,30)],played).stable,false);
    assert.equal(compare([played,line(2,30,20)],played).stable,true);
});
test('review evaluates all legal moves with scores from the moving side',()=>{
    const opening='W:Wc3,e3:Bd4';
    const legal=moves(parsePosition(opening));
    assert.equal(legal.length,2);
    const e=new Engine({book:false,tablebase:false,hashMb:1});
    const row=review(e,{opening,prefix:[],lo:legal[0].lo,hi:legal[0].hi},4);
    assert.equal(row.lines.length,2);
    for(const l of row.lines) for(const v of l.values){
        assert.ok(v.score>99000);
        assert.equal(v.pv[0],l.move);
    }
});
test('deep verification skips alternatives still evaluated as clearly lost',()=>{
    const {promising}=require('../tools/verify-losses');
    const x={stable:true,lines:[{values:[{score:-200},{score:-250}]},
        {values:[{score:-51},{score:0}]}]};
    assert.equal(promising(x),false);
    x.lines[1].values[0].score=-50;
    assert.equal(promising(x),true);
});
test('adaptive review selects preceding decisions, excluding opponents and forced moves',()=>{
    const {decisions}=require('../tools/review-losses');
    const moves=Array.from({length:20},(_,i)=>({player:i%2?'candidate':'baseline',
        forced:i===14,score:i===18?-400:0,depth:i+1}));
    const rows=decisions({points:1,moves},5);
    assert.deepEqual(rows.map(x=>x.i),[16,12,10,8,6,4]);
    assert.ok(rows.every(x=>x.reviewDepth-2>x.depth && x.anchor===16));
});
test('loss tuner requires lower regret without fewer hits or more repeats',()=>{
    const {better}=require('../tools/tune-losses');
    const base={matched:4,repeated:2,meanClippedGap:50};
    const improved={...base,meanClippedGap:40};
    assert.ok(better(improved,base));
    assert.ok(!better(base,base));
    assert.ok(!better({...improved,matched:3},base));
    assert.ok(!better({...improved,repeated:3},base));
});
