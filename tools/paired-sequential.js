'use strict';

const { eloProbability } = require('../sprt.js');

// Fixed betting e-processes for bounded pair scores, not a Bernoulli assumption
// about individual draws. E[1 + lambda*(X-p0)] <= 1 under E[X|past] <= p0.
// Ville's bound supplies the anytime thresholds. One observation = a color pair.
// Method reference: https://arxiv.org/abs/2010.09686
class PairedSequential {
    constructor({ elo0 = -5, elo1 = 20, alpha = 0.05, beta = 0.05 } = {}) {
        if (![elo0, elo1, alpha, beta].every(Number.isFinite) || elo0 >= elo1
            || alpha <= 0 || alpha >= 1 || beta <= 0 || beta >= 1) throw new Error('Invalid sequential test options');
        Object.assign(this, { elo0, elo1, alpha, beta });
        this.p0 = eloProbability(elo0); this.p1 = eloProbability(elo1);
        if (!(this.p0 > 0 && this.p1 < 1)) throw new Error('Extreme Elo bounds');
        this.up = (this.p1 - this.p0) / (this.p0 * (1 - this.p0));
        this.down = (this.p1 - this.p0) / (this.p1 * (1 - this.p1));
        this.logE0 = this.logE1 = this.pairs = 0;
        this.bins = [0, 0, 0, 0, 0]; this.decision = 'continue';
    }
    add(first, second) {
        if (![first, second].every(x => [0, 0.5, 1].includes(x))) throw new Error('Invalid pair scores');
        const x = (first + second) / 2;
        this.pairs++; this.bins[(first + second) * 2]++;
        this.logE0 += Math.log1p(this.up * (x - this.p0));
        this.logE1 += Math.log1p(-this.down * (x - this.p1));
        if (this.decision === 'continue') {
            if (this.logE0 >= Math.log(1 / this.alpha)) this.decision = 'accepted-h1';
            else if (this.logE1 >= Math.log(1 / this.beta)) this.decision = 'accepted-h0';
        }
        return this.decision;
    }
    report() {
        return { method: 'bounded-pair-eprocess-v1', status: this.decision, pairs: this.pairs,
            pentanomial: this.bins, elo0: this.elo0, elo1: this.elo1, alpha: this.alpha, beta: this.beta,
            logE0: this.logE0, logE1: this.logE1,
            threshold0: Math.log(1 / this.alpha), threshold1: Math.log(1 / this.beta) };
    }
}
module.exports = { PairedSequential };
