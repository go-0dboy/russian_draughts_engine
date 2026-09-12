'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parsePosition } = require('../notation.js');
const { MoveList, generateAllMoves } = require('../movegen.js');
const { popcount } = require('../bitboard.js');
const { parseHubArgs, parseHubFen, formatHubMove, findHubMove } = require('../hub-protocol.js');

test('Hub helpers preserve Russian positions and complete capture masks', () => {
    const start = parseHubFen('W' + 'b'.repeat(12) + 'e'.repeat(8) + 'w'.repeat(12));
    assert.equal(popcount(start.allPieces()), 24);
    assert.deepEqual(parseHubArgs('pos=Wabc moves="2117 0913"'),
        { pos: 'Wabc', moves: '2117 0913' });

    const position = parsePosition('W:WKg1:Be5,e3');
    const list = new MoveList(); generateAllMoves(position, position.sideToMove, list);
    assert.equal(list.count, 3);
    const encoded = formatHubMove(list.lo[2], list.hi[2]);
    assert.equal(encoded, '32111523');
    assert.deepEqual(findHubMove(position, encoded), { lo: list.lo[2], hi: list.hi[2] });
});

test('engine implements the Hub v2 exchange used by lidraughts-bot', () => {
    const squares = Array(32).fill('e'); squares[16] = 'b'; squares[21] = 'w';
    const initial = 'W' + squares.join('');
    const input = ['hub', 'set-param name=variant value=russian',
        'set-param name=hash value=4', 'init', `pos pos=${initial}`,
        'level depth=1', 'go think', 'ping', 'quit', ''].join('\n');
    const child = spawnSync(process.execPath, [path.resolve(__dirname, '../protocol.js'), 'hub'],
        { input, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /param name=variant .*values="russian"/);
    assert.match(child.stdout, /\nwait\n/);
    assert.match(child.stdout, /\nready\n/);
    // A sole legal move is returned without search and must report truthful depth 0.
    assert.match(child.stdout, /info depth=0 score=/);
    assert.match(child.stdout, /done move=\d{4}(?:\d{2})*/);
    assert.match(child.stdout, /\npong\n/);
});
