'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Engine } = require('../engine');
const { findLegalMove, formatPdnMove, formatPosition, parsePosition } = require('../notation');
const { generateAllMoves, MoveList, move64ToString } = require('../movegen');

const forced = 'B:WKe7,Kg3:BKh2';
const choice = 'W:WKb4:Bd6,c3,f2,e3,g5,a5';
for (const mode of ['forced','search','book']) test('bestMove round trip for '+mode,()=>{
    const e = new Engine({ book:false, tablebase:false, hashMb:1 });
    e.setPosition(mode==='forced' ? forced : choice);
    if(mode==='book') e.book={probe:()=>findLegalMove(e.position,'b4xb8(3:d6,c3,f2)')};
    const r=e.search({depth:3});
    assert.equal(!!r.forced,mode==='forced');
    assert.equal(!!r.book,mode==='book');
    const expected=e.position.copy();
    expected.doMove64(r.moveLo,r.moveHi);
    assert.ok(e.makeMove(r.bestMove));
    assert.equal(e.fen(),formatPosition(expected));
});
test('ambiguous destinations require matching capture mask or full PDN',()=>{
    const p=parsePosition(choice),list=new MoveList();
    generateAllMoves(p,p.sideToMove,list);
    assert.equal(findLegalMove(p,'b4xb8'),null);
    for(let i=0;i<list.count;i++){
        const lo=list.lo[i],hi=list.hi[i];
        for(const text of [move64ToString(lo,hi),formatPdnMove(p,lo,hi)])
            assert.deepEqual(findLegalMove(p,text),{lo,hi});
    }
    for(const text of ['h2xf8(3:e7,g3)','h2xf8(2:e7,c3)','h2xf8(2:e7,g3'])
        assert.equal(findLegalMove(parsePosition(forced),text),null);
});

test('circular capture must continue to the vacated starting square', () => {
    const pos = parsePosition('W:Wc3:Bd4,f4,d2,f2');
    const moves = new MoveList();
    generateAllMoves(pos, pos.sideToMove, moves);
    assert.ok(moves.count > 0);
    for (let i = 0; i < moves.count; i++) {
        const line = formatPdnMove(pos, moves.lo[i], moves.hi[i]);
        assert.ok(['c3:e5:g3:e1:c3', 'c3:e1:g3:e5:c3'].includes(line));
    }
    assert.ok(!findLegalMove(pos, 'c3:e5:g3:e1'));
    assert.ok(!findLegalMove(pos, 'c3:e1:g3:e5'));
});

test('rules revision 2 requires a landing that continues a promoted king capture', () => {
    const pos = parsePosition('B:WKb6,a5,e5,b4,b2,d2,h2,e1,g1:Bb8,a7');
    const list = new MoveList();
    generateAllMoves(pos, pos.sideToMove, list);
    const routes = Array.from({ length: list.count }, (_, i) =>
        formatPdnMove(pos, list.lo[i], list.hi[i])).sort();
    assert.deepEqual(routes, ['a7:c5:a3:c1:f4:c7', 'a7:c5:a3:c1:f4:d6']);

    for (const landing of ['e3', 'g5', 'h6', 'f4'])
        assert.equal(findLegalMove(pos, 'a7:c5:a3:c1:' + landing), null);

    for (const landing of ['c7', 'd6']) {
        const move = findLegalMove(pos, 'a7:c5:a3:c1:f4:' + landing);
        assert.ok(move);
        const child = pos.copy();
        child.doMove64(move.lo, move.hi);
        assert.equal(formatPosition(child), 'W:Wa5,h2,e1,g1:Bb8,K' + landing);
    }
});
