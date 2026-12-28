'use strict';
const {squareCol,squareRow} = require('./types');
const {createStrategicEvaluator,validateParams} = require('./evaluate-strategic');
const FORMAT='js-russian-draughts-pattern-v1';
const shapes={
    X5:[[0,0],[-1,-1],[-1,1],[1,-1],[1,1]],
    F6:[[0,0],[-1,-1],[-1,1],[-2,-2],[-2,0],[-2,2]]
};

function geometry(name) {
    if (!Object.hasOwn(shapes,name)) throw Error('Unknown pattern geometry');
    const offsets=shapes[name], stride=3**offsets.length, windows=[];
    for(let s=0;s<32;s++) {
        const row=squareRow(s), col=squareCol(s);
        const squares=offsets.map(([dr,dc])=>{
            const r=row+dr,c=col+dc;
            return r<0||r>=8||c<0||c>=8 ? -1 : r*4+(c>>1);
        });
        if(!squares.includes(-1)) windows.push({base:(row>>1)*stride,squares});
    }
    return {windows,size:4*stride};
}

// Emit alternating white and black indices. Rotation also exchanges colours.
function indices(p,g,out) {
    const w=p.b[0], b=p.b[2];
    let n=0;
    for(const window of g.windows) {
        let a=0,d=0;
        for(const s of window.squares) {
            a=3*a+((w>>>s)&1)+2*((b>>>s)&1);
            d=3*d+((b>>>(31-s))&1)+2*((w>>>(31-s))&1);
        }
        out[n++]=window.base+a;
        out[n++]=window.base+d;
    }
    return out;
}

function createPatternEvaluator(model) {
    const g=geometry(model.geometry);
    if(model.format!==FORMAT || model.scale!==16 || !Array.isArray(model.weights)
        || model.weights.length!==g.size || !model.weights.every(v=>Number.isInteger(v)&&v>=-32768&&v<=32767))
        throw Error('Invalid pattern weights');
    const base=createStrategicEvaluator(validateParams(model.base));
    const weights=Int16Array.from(model.weights), ids=new Uint16Array(2*g.windows.length);
    function evaluate(p) {
        const score=base(p);
        if(p.b[1]|p.b[3]) return score;
        indices(p,g,ids);
        let sum=0;
        for(let i=0;i<ids.length;i+=2) sum+=weights[ids[i]]-weights[ids[i+1]];
        const extra=Math.sign(sum)*Math.min(60,Math.round(Math.abs(sum)/16));
        return score+(p.sideToMove?-extra:extra);
    }
    evaluate.incrementalPieceSquare=base.incrementalPieceSquare;
    return evaluate;
}
module.exports={FORMAT,geometry,indices,createPatternEvaluator};
