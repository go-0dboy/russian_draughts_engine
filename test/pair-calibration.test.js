'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { fixedDecision } = require('../tools/pair-calibration');
const { normalize, aggregate, orderedReport } = require('../tools/parallel-match');

test('fixed confirmation uses exactly 400 pairs and sample SD', () => {
    assert.throws(() => normalize({fixedConfirmation:true,maxGames:798}), /800/);
    assert.throws(() => fixedDecision([0,0,399,0,0],400));
    assert.equal(fixedDecision([0,0,400,0,0],400), false);
    assert.equal(fixedDecision([183,0,0,0,217],400), false);
    assert.equal(fixedDecision([182,0,0,0,218],400), true);
    assert.equal(fixedDecision([218,0,0,0,182],400), false);
});

test('early sequential boundary cannot stop a fixed confirmation', () => {
    const pairs = Array.from({length:400},(_,i) => ({
        games:[0,1].map(() => ({points:i<300?1:0,moves:[]}))
    }));
    const o = normalize({maxGames:800,fixedConfirmation:true});
    assert.ok(orderedReport(pairs,{...o,fixedConfirmation:false}).completedPairs < 399);
    assert.equal(orderedReport(pairs.slice(0,399),o).fixedConfirmation.status,'continue');
    const report = orderedReport(pairs,o);
    assert.equal(report.fixedConfirmation.status,'passed');
    assert.deepEqual(aggregate(pairs,o).fixedConfirmation, report.fixedConfirmation);
    assert.equal(report.games,800);
    assert.equal(report.releaseEligible,false);
});
