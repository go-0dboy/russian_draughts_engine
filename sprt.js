'use strict';

function eloProbability(elo) { return 1 / (1 + 10 ** (-elo / 400)); }

class Sprt {
    constructor(options = {}) {
        this.elo0 = options.elo0 ?? -5;
        this.elo1 = options.elo1 ?? 20;
        this.alpha = options.alpha ?? 0.05;
        this.beta = options.beta ?? 0.05;
        if (!(this.elo0 < this.elo1)) throw new Error('SPRT requires elo0 < elo1');
        this.lower = Math.log(this.beta / (1 - this.alpha));
        this.upper = Math.log((1 - this.beta) / this.alpha);
        this.p0 = eloProbability(this.elo0); this.p1 = eloProbability(this.elo1);
        this.llr = 0; this.games = 0; this.points = 0;
    }
    add(score) {
        if (score !== 0 && score !== 0.5 && score !== 1) throw new Error('SPRT score must be 0, 0.5, or 1');
        this.games++; this.points += score;
        this.llr += score * Math.log(this.p1 / this.p0)
            + (1 - score) * Math.log((1 - this.p1) / (1 - this.p0));
        return this.status();
    }
    status() { return this.llr >= this.upper ? 'accepted-h1' : this.llr <= this.lower ? 'accepted-h0' : 'continue'; }
    report() { return { elo0: this.elo0, elo1: this.elo1, alpha: this.alpha, beta: this.beta,
        lowerBound: this.lower, upperBound: this.upper, llr: this.llr, games: this.games,
        points: this.points, score: this.games ? this.points / this.games : 0, status: this.status() }; }
}

module.exports = { Sprt, eloProbability };
