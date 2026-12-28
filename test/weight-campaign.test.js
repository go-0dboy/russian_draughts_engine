'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {singles,combine}=require('../tools/weight-campaign');
const {FEATURE_NAMES,validateParams}=require('../evaluate-strategic');
test('one independent weight change per model and both directions per feature',()=>{
    const m=singles();
    assert.equal(Object.keys(m).length,1+2*FEATURE_NAMES.length);
    for(const k of FEATURE_NAMES) for(const scale of [0.75,1.25]){
        const model=validateParams(m[k+'-'+scale]);
        assert.deepEqual(model.weights,{...m.base.weights,[k]:m.base.weights[k]*scale});
    }
});
test('combination keeps the best direction and does not mutate earlier models',()=>{
    const m=singles();
    assert.deepEqual(combine(m,['blocked-1.25','blocked-0.75','connected-0.75','isolated-1.25']),['mix-2','mix-3']);
    assert.deepEqual(m['mix-2'].weights,{...m.base.weights,blocked:-2.5,connected:0.75});
    assert.equal(m['mix-3'].weights.isolated,-1.25);
});
