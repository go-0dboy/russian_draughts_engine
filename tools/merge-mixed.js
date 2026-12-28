'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {check}=require('./check-loss-review');
const {key}=require('./promotion-suite');
const {sha256}=require('./sprt-match');
const src='reports/mixed-v1', dst='reports/mixed-v2';
const review='reports/loss-review-970470d04864bbd4';
const read=f=>fs.readFileSync(f,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
function merge(){
    check(review,src,'mixed');
    const old=JSON.parse(fs.readFileSync(src+'/manifest.json'));
    const files={},seen=new Set(),groups=new Map();
    fs.mkdirSync(dst,{recursive:true});
    for(const part of ['train','validation']) for(const kind of ['pdn','deep']){
        const name=kind+'-'+part+'.jsonl',file=src+'/'+name;
        assert.equal(sha256(file),old.files[name].sha256);
        const rows=read(file);
        if(kind==='deep') for(const x of read(review+'/'+part+'.jsonl')){
            const best=Math.max(...x.lines.map(l=>l.values[1].score));
            rows.push({kind,part,fen:x.fen,opening:x.opening,prefix:x.prefix,pair:x.pair,
                source:x.file,targets:x.lines.filter(l=>l.values[1].score===best).map(l=>[l.lo,l.hi])});
        }
        for(const x of rows){
            assert.equal(x.part,part);
            const id=key(x.fen);
            assert.ok(!seen.has(id));
            seen.add(id);
            const group=x.opening?key(x.opening):x.gameId;
            assert.equal(groups.get(group)||part,part);
            groups.set(group,part);
        }
        fs.writeFileSync(dst+'/'+name,rows.map(x=>JSON.stringify(x)+'\n').join(''));
        files[name]={count:rows.length,sha256:sha256(dst+'/'+name)};
        console.log(name,rows.length);
    }
    fs.writeFileSync(dst+'/manifest.json',JSON.stringify({files,source:sha256(src+'/manifest.json'),
        review:sha256(review+'/report.json')},null,2));
}
merge();
