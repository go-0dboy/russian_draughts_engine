'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const { NnuePosition } = require('../nnue');
const { parsePosition } = require('../notation');
const model = 'models/eval-strategic-domain-v1.json';
const net = 'models/nnue/candidate-v2.q.json';
const start = 'B:WKb8,Ke7:BKc1,Kh2';
const cycle = ['h2-g1','b8-a7','g1-h2','a7-b8'];
function state(e) {
    const p = e.position;
    assert.ok(p.isConsistent());
    if (e.nnue) {
        const fresh = NnuePosition.from(parsePosition(e.fen()),e.nnue);
        assert.deepEqual(p.nnueAccumulator,fresh.nnueAccumulator);
    }
    return [e.fen(),p.key,p.keyHi,p.historyPly(),p.reversiblePly,p.repetitionCount(),e.status()];
}
test('reloading classical and neural evaluation preserves threefold and undo',()=>{
    const e = new Engine({book:false,tablebase:false});
    e.setPosition(start,[...cycle,...cycle]);
    const expected = state(e);
    assert.ok(e.status().over);
    for (const file of [model,net,net,model]) {
        e.loadEval(file);
        assert.deepEqual(state(e),expected);
        e.position.undoMove();
        assert.equal(e.status().over,false);
        assert.ok(e.makeMove('a7-b8'));
        assert.deepEqual(state(e),expected);
    }
});
test('NNUE undo crosses conversion, promotion and multiple capture',()=>{
    const e = new Engine({book:false,tablebase:false});
    for(const [fen,line] of [[start,['c1-f4','b8:g3','h2:d6:f8']],['W:Wa7:Bc3',['a7-b8']]]){
        e.setPosition(fen);
        const states=[state(e)];
        for(const m of line){assert.ok(e.makeMove(m));states.push(state(e));}
        e.loadNnue(net);
        assert.deepEqual(state(e),states.at(-1));
        for(let i=line.length-1;i>=0;i--){
            e.position.undoMove();
            assert.deepEqual(state(e),states[i]);
        }
        for(const m of line) assert.ok(e.makeMove(m));
        assert.deepEqual(state(e),states.at(-1));
        e.clearEval();
        e.position.undoMove();
        assert.deepEqual(state(e),states.at(-2));
    }
});
