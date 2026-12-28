'use strict';
const fs=require('node:fs');
const {bench}=require('./loss-bench');
const {check}=require('./check-loss-review');
const base=require('../config/search-config.json');
const model='models/eval-strategic-domain-v1.json';
const profiles={base,later:{...base,lmrMoveIndex:5},shallower:{...base,lmrBaseReduction:1},
    narrow:{...base,aspirationInitialWindow:16},wide:{...base,aspirationInitialWindow:36}};
function better(a,b){
    return a.meanClippedGap<b.meanClippedGap && a.matched>=b.matched && a.repeated<=b.repeated;
}
function main(){
    const [dir='reports/loss-review-5ab1c292ba726107',match='reports/blockade-server-20261226/reports/blockade-confirm']=process.argv.slice(2);
    check(dir,match);
    const out=dir+'/tuning';
    fs.mkdirSync(out,{recursive:true});
    function run(name,split){
        const file=out+'/'+name+'.json';
        fs.writeFileSync(file,JSON.stringify(profiles[name],null,2)+'\n');
        const r=bench(dir+'/'+split+'.jsonl',12,model,file);
        console.log(split,name,r.matched,r.repeated,r.meanClippedGap,r.nodes);
        return r;
    }
    const train={},validation={};
    let winner='base';
    for(const name of Object.keys(profiles)){
        train[name]=run(name,'train');
        if(better(train[name],train.base) && train[name].meanClippedGap<train[winner].meanClippedGap) winner=name;
    }
    validation.base=run('base','validation');
    if(winner!=='base') validation[winner]=run(winner,'validation');
    const improved=better(validation[winner],validation.base);
    console.log({winner,improved});
    fs.writeFileSync(out+'/report.json',JSON.stringify({train,winner,validation,improved},null,2));
}
if(require.main===module) main();
module.exports={better};
