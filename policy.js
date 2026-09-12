'use strict';

const fs = require('node:fs');
const { RULES_REVISION } = require('./tablebase.js');

class ProfessionalPolicy {
    constructor(data) {
        if (!data || data.format !== 'js-russian-draughts-policy-v1')
            throw new Error('Unsupported professional policy');
        if (data.rulesRevision !== RULES_REVISION)
            throw new Error(`Policy rules revision ${data.rulesRevision ?? 'missing'}; expected ${RULES_REVISION}`);
        this.data = data;
        this.positions = data.positions || Object.create(null);
    }
    static load(filename) { return new ProfessionalPolicy(JSON.parse(fs.readFileSync(filename, 'utf8'))); }
    probe(position) {
        const move = this.positions[`${position.key >>> 0}:${position.keyHi >>> 0}`];
        return move ? { lo: move[0] | 0, hi: move[1] | 0,
            policy: move[2] / 10000, visits: move[3] } : null;
    }
}

module.exports = { ProfessionalPolicy };
