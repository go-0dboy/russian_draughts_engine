'use strict';
const { probabilities } = require('./pair-power');
const { PairedSequential } = require('./paired-sequential');

const archives = { blockade: [18,117,255,98,12], lazy: [11,140,225,106,18] };
const grid = [50,100,200,300,400,500,750,1000,1500,2000,2500];
const trials = 20000;

// Units are quarter points relative to a draw. Zero variance is inconclusive.
function passes(n, sum, squares) {
    const variance = n * squares - sum * sum;
    return variance > 0 && sum > 0 && sum * sum * (n - 1) > 1.75 ** 2 * variance;
}

function fixedDecision(bins, budget) {
    if (!Array.isArray(bins) || bins.length !== 5 || !bins.every(x => Number.isInteger(x) && x >= 0)
        || !grid.includes(budget)) throw Error('Invalid bins or budget');
    const n = bins.reduce((a,b) => a+b);
    if (n !== budget) throw Error('Expected exactly ' + budget + ' pairs');
    const sum = bins.reduce((s,v,i) => s + v*(i-2), 0);
    const squares = bins.reduce((s,v,i) => s + v*(i-2)**2, 0);
    return passes(n,sum,squares);
}

function simulate(p, random) {
    const cdf = p.map((_,i) => p.slice(0,i+1).reduce((a,b) => a+b));
    const increments = p.map((_,i) => {
        const test = new PairedSequential();
        test.add(Math.min(1,i/2), Math.max(0,i/2-1));
        return test.report();
    });
    const rows = grid.map(n => ({ n, sequential:0, fixed:0 }));
    for (let t=0; t<trials; t++) {
        let sum=0, squares=0, up=0, down=0, decision=0, count=0;
        for (const row of rows) {
            while (count < row.n) {
                count++;
                const u = random();
                const i = u<cdf[0]?0:u<cdf[1]?1:u<cdf[2]?2:u<cdf[3]?3:4;
                sum += i-2;
                squares += (i-2)**2;
                if (!decision) {
                    const step = increments[i];
                    up += step.logE0;
                    down += step.logE1;
                    if (up >= step.threshold0) decision=1;
                    else if (down >= step.threshold1) decision=-1;
                }
            }
            if (decision === 1) row.sequential++;
            if (passes(count,sum,squares)) row.fixed++;
        }
    }
    return rows;
}

function calibrate(seed=27122026) {
    let state=seed;
    const random=() => ((state=(Math.imul(1664525,state)+1013904223)>>>0)/4294967296);
    const results = {};
    for (const [name,bins] of Object.entries(archives)) {
        results[name]={};
        for (const elo of [0,10,20,40]) results[name][elo]=simulate(probabilities(elo,bins),random);
    }
    const report={seed,trials,archives,results,selected:null};
    for (const [i,n] of grid.entries()) {
        for (const method of ['sequential','fixed']) {
            if (Object.values(results).every(r => r[0][i][method]<=trials*.05 && r[20][i][method]>=trials*.8))
                return {...report, selected:{method,n}};
        }
    }
    return report;
}
if (require.main===module) console.log(JSON.stringify(calibrate(),null,2));
module.exports={fixedDecision};
