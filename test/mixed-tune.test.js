'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {score,eligible}=require('../tools/mixed-tune');
test('mixed selection rejects trading deep decisions for more PDN matches',()=>{
    const base={pdn:[1,0,0],deep:[1,0]};
    const trade={pdn:[1,1,1],deep:[0,0]};
    assert.ok(score(trade)>score(base));
    assert.equal(eligible(trade,base),false);
    assert.equal(eligible(base,base),false);
    assert.ok(eligible({...base,pdn:[1,0,1]},base));
});
