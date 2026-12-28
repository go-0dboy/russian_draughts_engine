'use strict';
const fs=require('node:fs');
const assert=require('node:assert/strict');
const os=require('node:os');
const {sha256}=require('../sprt-match');
const {parsePosition,move64ToString}=require('../../notation');
const gen=require('../../movegen');
const {Searcher}=require('../../search');
const original=gen.generateAllMoves;
const dir='reports/6-3/';
const binary=dir+'kings.wasm';
const {memory,generate,init}=new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(binary))).exports;
const buffer=new Int32Array(memory.buffer,init(),512);

function wasm(board,color,out){
    const b=board.b;
    if(b[0]|b[2]) return original(board,color,out);
    const n=generate(b[1+color*2],b[3-color*2]);
    out.count=n;
    for(let i=0;i<n;i++){
        out.lo[i]=buffer[i];
        out.hi[i]=buffer[256+i];
    }
}

// Only the isolated copy of search.js captures the experimental generator.
function alternate(){
    const path=require.resolve('../../search'), saved=require.cache[path];
    try{
        delete require.cache[path];
        gen.generateAllMoves=wasm;
        return require(path).Searcher;
    }finally{
        gen.generateAllMoves=original;
        require.cache[path]=saved;
    }
}
function verify(){
    const js=new gen.MoveList(), alt=new gen.MoveList();
    let boards=0,moves=0,captures=0;
    function check(w,b){
        const p={b:new Uint32Array([0,w,0,b])};
        boards++;
        for(let side=0;side<2;side++){
            original(p,side,js);
            wasm(p,side,alt);
            assert.equal(alt.count,js.count);
            for(let i=0;i<js.count;i++){
                assert.equal(alt.lo[i],js.lo[i]);
                assert.equal(alt.hi[i],js.hi[i]);
                moves++;
                if(js.hi[i]) captures++;
            }
        }
    }
    for(let i=0;i<32;i++) for(let j=0;j<32;j++) if(i!==j) check(1<<i,1<<j);
    let seed=27122026;
    const random=n=>Math.floor(((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296)*n);
    for(let t=0;t<20000;t++){
        let w=0,b=0;
        const n=2+random(11), white=1+random(n-1);
        for(let i=0;i<n;i++){
            let bit;
            do {bit=1<<random(32);} while(bit&(w|b));
            if(i<white) w|=bit; else b|=bit;
        }
        check(w,b);
    }
    return {boards,moves,captures};
}
function main(){
    const checks=verify();
    console.log(checks);
    if(process.argv.includes('--verify')) return;
    const ref='docs/evidence/6-1-result.json';
    const {before}=JSON.parse(fs.readFileSync(ref));
    const {fen,depth,hashMb}=before.input;
    const files=[...Object.keys(before.input.hashes),ref,binary,'tools/wasm/kings.cpp','tools/wasm/build.sh','tools/wasm/bench.js'];
    const identity=()=>({fen,depth,hashMb,node:process.version,cpu:os.cpus()[0].model,arch:process.arch,platform:process.platform,
        hashes:Object.fromEntries(files.map(f=>[f,sha256(f)]))});
    const input=identity();
    for(const [file,hash] of Object.entries(before.input.hashes)) assert.equal(input.hashes[file],hash,file);
    const engines={js:new Searcher(hashMb),wasm:new (alternate())(hashMb)};
    const times={js:[],wasm:[]};
    const save=(name,data)=>fs.writeFileSync(dir+name+'.json',JSON.stringify(data,null,2),{flag:'wx'});
    save('input',input);
    for(let i=-2;i<5;i++){
        for(const name of i%2?['wasm','js']:['js','wasm']){
            const s=engines[name];
            s.clear();
            const p=parsePosition(fen);
            const start=performance.now();
            const r=s.search(p,{depth});
            const ms=performance.now()-start;
            const signature={move:move64ToString(r.moveLo,r.moveHi),pv:r.pv,depth:r.depth,score:r.score,nodes:r.nodes,qnodes:r.qnodes};
            assert.deepEqual(signature,before.signature);
            if(i>=0) times[name].push(ms);
        }
    }
    assert.deepEqual(identity(),input);
    const median={js:times.js.toSorted((a,b)=>a-b)[2],wasm:times.wasm.toSorted((a,b)=>a-b)[2]};
    const speedup=median.js/median.wasm;
    save('report',{input,checks,signature:before.signature,times,median,speedup,passed:speedup>=1.1});
    console.log({times,median,speedup});
}
if(require.main===module) main();
