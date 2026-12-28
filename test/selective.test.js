'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Searcher } = require('../search');
const { parsePosition } = require('../notation');

test('selective extensions are opt-in under a clock', () => {
    for (const selectiveV1 of [false, true]) {
        const s = new Searcher(1, undefined, { selectiveV1 });
        s._configureForTime(250);
        assert.equal(s.activeMaxExtensions, selectiveV1 ? 1 : 0);
    }
});

for (const interrupt of [true, false]) test('verification restores search state, interrupted=' + interrupt, () => {
    const s = new Searcher(1, undefined, { selectiveV1: true, aspirationEnabled: false });
    let checks = 0;
    s._root = function (p, depth) {
        if (!this.lmr) {
            checks++;
            assert.notEqual(this.ttSalt, 0);
            this.stop = interrupt;
        }
        this.pvLength[0] = 1;
        this.pvLo[0] = this.lmr ? 1 : 2;
        return { score: depth < 6 ? 0 : this.lmr ? 150 : 110, moveLo: this.pvLo[0], moveHi: 0 };
    };
    const r = s.search(parsePosition('W:Wc3:Bb6'), { depth: 6 });
    assert.equal(checks, 1);
    assert.equal(r.score, interrupt ? 150 : 110);
    assert.equal(r.pv[0].lo, r.moveLo);
    assert.equal(s.ttSalt, 0);
    assert.equal(s.lmr, true);
});

test('individual diagnostic options compose to the original selective profile', () => {
    const { profiles } = require('../tools/selective-losses');
    const switches = profiles.slice(2);
    for (const key of switches) {
        const single = new Searcher(1, undefined, { [key]: true });
        assert.deepEqual(switches.filter(k => single[k]), [key]);
    }
    const all = new Searcher(1, undefined, Object.fromEntries(switches.map(k => [k,true])));
    const original = new Searcher(1, undefined, { selectiveV1: true });
    const p = parsePosition('W:Wa3,c3,e3,g3:Bb6,d6,f6,h6');
    const run = s => s.search(p, { depth: 9, timeMs: 60000 });
    const a = run(all), b = run(original);
    for (const k of ['moveLo','moveHi','score','nodes','depth']) assert.equal(a[k], b[k]);
});

test('early scan skips forced moves, transient drops and opponent scores', () => {
    const { pick } = require('../tools/selective-losses');
    const moves = [0,-60,0,-80,-90,-90000].map(score => ({ player: 'candidate', score }));
    moves.splice(3, 0, { player: 'candidate', forced: true, score: 0 }, { player: 'baseline', score: 90 });
    assert.equal(pick({ moves }, true).ply, 3);
    assert.equal(pick({ moves }).before, -90);
});

test('missing continuation depths are inconclusive', () => {
    const { summarize } = require('../tools/selective-summary');
    const { profiles } = require('../tools/selective-losses');
    const runs = Object.fromEntries(profiles.map(k => [k, [{ name: k === 'baseline' ? 'a' : 'b', nodes: 1 }]]));
    const review = { a: { 12: { score: 0 } }, b: { 12: { score: 100 } } };
    assert.equal(summarize([{ runs, review }]).selectiveV1.inconclusive, 1);
});

test('review positions replay with both alternatives legal', () => {
    const { moves } = require('../tools/promotion-suite');
    const { formatPosition } = require('../notation');
    for (const item of require('./selective-review.json')) {
        const p = parsePosition(item.opening);
        for (const [lo, hi] of item.prefix) {
            assert.ok(moves(p).some(m => m.lo === lo && m.hi === hi));
            p.doMove64(lo, hi);
        }
        assert.equal(formatPosition(p), item.fen);
        for (const name of [item.played, item.alternative])
            assert.ok(moves(p).some(m => m.text === name));
    }
});
