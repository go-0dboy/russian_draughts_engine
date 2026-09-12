'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Position } = require('../position.js');
const { findLegalMove } = require('../notation.js');
const { ProfessionalPolicy } = require('../policy.js');
const { Searcher } = require('../search.js');
const { RULES_REVISION } = require('../tablebase.js');

test('professional policy probes a versioned position and only changes move ordering', () => {
    const position = new Position(); position.initializePosition();
    const move = findLegalMove(position, 'c3-b4');
    const key = `${position.key >>> 0}:${position.keyHi >>> 0}`;
    const policy = new ProfessionalPolicy({ format: 'js-russian-draughts-policy-v1',
        rulesRevision: RULES_REVISION, positions: { [key]: [move.lo, move.hi, 7500, 42] } });
    assert.deepEqual(policy.probe(position), { lo: move.lo, hi: move.hi, policy: 0.75, visits: 42 });
    const baseline = new Searcher(4).search(position, { depth: 6 });
    const candidate = new Searcher(4, undefined, { policy }).search(position, { depth: 6 });
    assert.equal(candidate.score, baseline.score);
    assert.ok(candidate.moveLo || candidate.moveHi);
    assert.throws(() => new ProfessionalPolicy({ format: 'js-russian-draughts-policy-v1',
        rulesRevision: RULES_REVISION - 1, positions: {} }), /rules revision/);
});
