'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Searcher } = require('../search');
const { TranspositionTable } = require('../tt');
const { parsePosition } = require('../notation');
const { inherit, interrupt } = require('../tools/search-state-audit');
const { Engine } = require('../engine');

for (const shared of [false,true]) test('TT separates reversible draw clocks, shared=' + shared, () => {
    const s = new Searcher(shared ? TranspositionTable.createShared(1) : 1);
    const p = parsePosition('W:WKc3:BKb8,Kh8');
    const score = clock => {
        p.reversiblePly = clock;
        return s._negamax(s._preparePosition(p), 2, -100002, 100002, 1, false, 0) || 0;
    };
    const fresh = score(0);
    assert.ok(fresh < 0);
    assert.equal(score(29), 0);
    s.clear();
    assert.equal(score(29), 0);
    assert.equal(score(0), fresh);
});

test('audit isolates prior TT moves from prior bounds and heuristics', () => {
    const a = new Searcher(1), b = new Searcher(1);
    a.history[3] = 7;
    a.tt.store(12,13,7,123,0,91,0);
    inherit(b,a,'movesOnly');
    const slot = b.tt.probe(12,13);
    assert.equal(b.tt.moveLo[slot],91);
    assert.ok(b.tt.depth[slot] < -1);
    assert.equal(b.history[3],0);
    assert.equal(a.tt.depth[slot],7);
});

test('interrupted search returns the last complete move and preserves the board', () => {
    const e = new Engine({ hashMb: 1, book: false, tablebase: false, evalFile: false });
    const fen = e.fen();
    const ref = e.search({ depth: 6, timeMs: 60000 });
    e.searcher.clear();
    const result = interrupt(e,6);
    assert.ok(result.interrupted);
    assert.equal(result.move, ref.bestMove);
    assert.equal(e.fen(), fen);
    assert.equal(e.position.historyPly(),0);
});

test('expired root probes skip the exact re-search and restore the position', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const position = parsePosition('W:Wc3,e3:Bb6,d6');
    const {formatPosition} = require('../notation');
    const {moves} = require('../tools/promotion-suite');
    const fen = formatPosition(position);
    const searcher = new Searcher(1, undefined, {useSearchPosition:false});
    const visited = [];
    searcher._negamax = (_position, _depth, _alpha, _beta, ply, pvNode) => {
        assert.equal(ply, 1);
        visited.push(pvNode);
        if (!pvNode) now = 50;
        return pvNode ? 0 : -1;
    };
    const result = searcher.search(position, {depth:1,timeMs:50});
    assert.deepEqual(visited, [true,false]);
    assert.equal(result.depth, 0);
    assert.ok(moves(position).some(move => move.lo === result.moveLo && move.hi === result.moveHi));

    now = 0;
    visited.length = 0;
    const [move] = moves(position);
    const probe = searcher.searchRootMoveWindow(position, move.lo, move.hi, 1, 0, 50);
    assert.deepEqual(visited, [false]);
    assert.equal(probe.completed, false);
    assert.equal(probe.exact, false);
    assert.equal(probe.depth, 0);
    assert.equal(formatPosition(position), fen);
    assert.equal(position.historyPly(), 0);
});

test('final search counters include work after the last completed iteration', t => {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const p = parsePosition('W:Wc3,e3:Bb6,d6');
    const s = new Searcher(1);
    const info = [];
    const root = s._root;
    let completed, last;
    s._root = function (position, depth, ...args) {
        if (depth === 1) return root.call(this, position, depth, ...args);
        now = 50;
        this.nodes += 1024;
        this.qnodes += 41;
        this.ttHits += 27;
        this.cutoffs += 1;
        this.requestStop();
        return { moveLo: 0, moveHi: 0, score: 0 };
    };
    const result = s.search(p, { depth: 12, timeMs: 50, onInfo(snapshot) {
        info.push(snapshot.depth);
        last = snapshot;
        completed = { ...snapshot };
    } });
    assert.deepEqual(info, [1]);
    assert.deepEqual(last, completed);
    assert.equal(result.depth, last.depth);
    assert.equal(result.score, last.score);
    assert.equal(result.moveLo, last.moveLo);
    assert.equal(result.moveHi, last.moveHi);
    assert.deepEqual(result.pv, last.pv);
    assert.equal(result.timeMs, now);
    assert.ok(result.timeMs > last.timeMs);
    assert.ok(result.nodes > last.nodes);
    assert.equal(result.nodes, s.nodes);
    assert.equal(result.qnodes, s.qnodes);
    assert.equal(result.ttHits, s.ttHits);
    assert.equal(result.cutoffs, s.cutoffs);
    assert.equal(result.nps, Math.round(result.nodes * 1000 / result.timeMs));
});

test('slow tablebase lookups respect the deadline even below 1024 nodes', t => {
    let elapsed = 0, costly = true;
    t.mock.method(performance, 'now', () => elapsed);
    let equalScores = true;
    const tablebase = { maxPieces: 4, probeScore() {
        if (costly) elapsed += 10;
        return equalScores ? { score: 0 } : null;
    } };
    const e = new Engine({ hashMb: 1, book: false, tablebase: false, evalFile: false });
    e.searcher = new Searcher(1, undefined, { tablebase });
    const fen = 'W:WKc3,Kg3:BKa7,Ke7';
    e.setPosition(fen);
    const first = e.search({ depth: 12, timeMs: 5 });
    assert.equal(first.depth, 0);
    assert.ok(e.legalMoves().includes(first.bestMove));
    assert.ok(e.searcher.stop);
    assert.equal(e.searcher.tbProbes, 16);
    assert.ok(first.nodes < 1024);

    e.searcher.clear();
    elapsed = 0;
    costly = false;
    equalScores = false;
    let completed;
    const second = e.search({ depth: 12, timeMs: 5, onInfo(result) {
        assert.equal(result.depth, 1);
        completed = result;
        costly = true;
    } });
    assert.ok(e.searcher.stop);
    assert.equal(second.depth, 1);
    assert.equal(second.moveLo, completed.moveLo);
    assert.equal(second.moveHi, completed.moveHi);
    assert.equal(second.score, completed.score);
    assert.equal(e.fen(), fen);
    assert.equal(e.position.historyPly(), 0);
});

test('quiet lone king draw shortcut agrees with all two-king tablebase positions', t => {
    const file = 'tablebases/endgames-compact/endgames-2.jstb3';
    if (!require('node:fs').existsSync(file)) return t.skip('Two-piece tablebase absent');
    const tb = require('../tablebase-set').TablebaseSet.load(file);
    const names = require('../types').SQUARE_NAMES;
    const s = new Searcher(1, () => 123);
    let draws = 0;
    try {
        for (const a of names) for (const b of names) if (a !== b) for (const side of ['W','B']) {
            const p = parsePosition(side + ':WK' + a + ':BK' + b);
            const draw = tb.probe(p).wdl === 0;
            assert.equal(s._staticEval(p) === 0, draw, side + a + b);
            if (draw) draws++;
        }
        assert.equal(draws, 1592);
    } finally { tb.close(); }
});

test('freshBounds retains old TT hints but only current bounds can cut off', () => {
    const s = new Searcher(1, undefined, { freshBounds: true });
    const p = s._preparePosition(parsePosition('W:Wc3,e3:Bb6,d6'));
    const move = require('../tools/promotion-suite').moves(p)[0];
    const probe = () => s._negamax(p, 2, -100002, 100002, 1, false, 0);
    s.tt.store(p.key,p.keyHi,8,4321,0,move.lo,move.hi);
    assert.equal(probe(),4321);
    s._newTTSearch();
    let hint;
    const order = s._order;
    s._order = function (list,lo,hi,ply,...args) {
        if (ply === 1) hint = [lo,hi];
        return order.call(this,list,lo,hi,ply,...args);
    };
    assert.notEqual(probe(),4321);
    assert.deepEqual(hint,[move.lo,move.hi]);
    assert.equal(s.tt.age[s.tt.probe(p.key,p.keyHi)],s.tt.generation);
});

test('freshBounds never revives old entries on byte wrap', () => {
    const s = new Searcher(1, undefined, { freshBounds: true });
    s.tt.store(5,7,9,23,0,99,0);
    for (let i = 0; i < 800; i++) {
        s._newTTSearch();
        const hit = s.tt.probe(5,7);
        assert.equal(s.tt.moveLo[hit],99);
        assert.notEqual(s.tt.age[hit],s.tt.generation);
    }
    assert.throws(() => new Searcher(TranspositionTable.createShared(1), undefined,
        { freshBounds: true }), /private TT/);
});
