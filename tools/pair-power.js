'use strict';
// Illustrative power of the current stopping rule for independent opening pairs.
// Tilt the five observed frequencies to enforce a specified expected score.
const {PairedSequential}=require('./paired-sequential');
const {eloProbability}=require('../sprt');

function probabilities(elo, bins=[18,117,255,98,12]) { // Blockade confirm, 500 pairs
    let low=-5, high=5, p;
    for (let step=0;step<50;step++) {
        const tilt=(low+high)/2;
        const weights=bins.map((n,i)=>n*Math.exp(i*tilt));
        const total=weights.reduce((s,x)=>s+x,0);
        p=weights.map(v=>v/total);
        if (p.reduce((s,v,i)=>s+v*i/4,0)<eloProbability(elo)) low=tilt;
        else high=tilt;
    }
    return p;
}
function simulate(){
    let seed=27122026;
    for(const elo of [0,10,20,40]){
        const p=probabilities(elo);
        const counts={'accepted-h0':0,continue:0,'accepted-h1':0};
        for(let j=0;j<20000;j++){
            const pair=new PairedSequential();
            for(let i=0;i<500;i++){
                seed=(Math.imul(1664525,seed)+1013904223)>>>0;
                let v=seed/4294967296,idx=0;
                while(idx<4 && v>p[idx]) v-=p[idx++];
                // The test uses only the sum of the two scores.
                pair.add(Math.min(1,idx/2),Math.max(0,idx/2-1));
                if(pair.decision!=='continue') break;
            }
            counts[pair.decision]++;
        }
        console.log(elo,counts);
    }
}
if(require.main===module) simulate();
module.exports={probabilities};
