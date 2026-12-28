'use strict';

const { SQUARE_BB, KING_RAYS, lsb } = require('./bitboard');
const { MAN_STEPS, createStrategicEvaluator } = require('./evaluate-strategic');
const { MoveList, generateAllMoves, kingDirAttacks } = require('./movegen');

const FORMAT = 'js-russian-draughts-passage-v1';
const names = ['route', 'distance', 'intercept', 'support', 'race', 'sacrifice'];

// Test a direct jump over the runner. Other pieces retain their current squares.
function threatened(square, occupied, men, kings) {
    const i = square * 4;
    for (let d = 0; d < 4; d++) {
        const land = landings[i+d];
        if (!land || (occupied & land)) continue;
        if ((men & attackers[i+d]) || (kings && (kingDirAttacks(square,d,occupied) & kings))) return true;
    }
    return false;
}

const attackers = new Uint32Array(128), landings = new Uint32Array(128);
for (let s = 0; s < 32; s++) for (let d = 0; d < 4; d++) {
    attackers[s*4+d] = SQUARE_BB[KING_RAYS[s][d][0]] || 0;
    landings[s*4+d] = SQUARE_BB[KING_RAYS[s][d^3][0]] || 0;
}

// For a race, one safe path suffices. Stop at the first such path.
function safePath(from, offset, occupied, men, kings) {
    let targets = MAN_STEPS[offset + from] & ~occupied;
    while (targets) {
        const to = lsb(targets);
        targets &= targets - 1;
        if (threatened(to, occupied, men, kings)) continue;
        if (!MAN_STEPS[offset + to] || safePath(to, offset, occupied, men, kings)) return true;
    }
    return false;
}

function fastestRunner(p, color) {
    const b = p.b, i = color * 2, waiting = color !== p.sideToMove;
    const occupied = b[0] | b[1] | b[2] | b[3];
    for (let men = b[i]; men;) {
        const from = color ? 31 - Math.clz32(men) : lsb(men);
        men &= ~SQUARE_BB[from];
        if (waiting && threatened(from,occupied,b[i^2],b[i^3])) continue;
        if (safePath(from,color*32,occupied ^ SQUARE_BB[from],b[i^2],b[i^3]))
            return 2 * (color ? 7 - (from >> 2) : from >> 2) - Number(!waiting);
    }
    return Infinity;
}

function runners(p, color, out, safety) {
    const b = p.b, i = color * 2, sign = color ? -1 : 1;
    const occupied = b[0] | b[1] | b[2] | b[3];
    let men = b[i], fastest = Infinity;
    while (men) {
        const from = lsb(men);
        men &= ~SQUARE_BB[from];
        const distance = color ? 7 - (from >> 2) : from >> 2;
        if (!distance) continue;
        const others = occupied ^ SQUARE_BB[from];
        let reachable = SQUARE_BB[from], safe = reachable;
        if (safety && p.sideToMove !== color && threatened(from, occupied,b[i^2],b[i^3])) safe = 0;
        for (let step = 0; reachable && step < distance; step++) {
            let next = 0, nextSafe = 0;
            while (reachable) {
                const sq = lsb(reachable);
                reachable &= reachable - 1;
                const targets = MAN_STEPS[color * 32 + sq] & ~others;
                next |= targets;
                if (safe & SQUARE_BB[sq]) nextSafe |= targets;
            }
            if (safety) for (let mask = nextSafe; mask; mask &= mask - 1) {
                const to = lsb(mask);
                if (threatened(to, others | SQUARE_BB[to], b[i^2], b[i^3])) nextSafe &= ~SQUARE_BB[to];
            }
            reachable = next;
            safe = nextSafe;
        }
        if (!reachable) continue;
        out.route += sign;
        out.distance += sign * (7 - distance);
        if (!safe) out.intercept += sign;
        if (MAN_STEPS[(1-color)*32 + from] & b[i]) out.support += sign;
        if (safe) fastest = Math.min(fastest, 2 * distance - Number(color === p.sideToMove));
    }
    return fastest;
}

// Move generation only reads the four bitboards. Avoid updating evaluation,
// Zobrist keys and undo history for these temporary positions.
function project(input, output, side, lo, captured) {
    const b = output.b, own = side * 2;
    const from = SQUARE_BB[lo & 31], to = SQUARE_BB[(lo >>> 5) & 31];
    const king = (input.b[own+1] & from) || (lo & (1 << 11));
    b[own] = input.b[own] & ~from;
    b[own+1] = input.b[own+1] & ~from;
    b[own + (king ? 1 : 0)] |= to;
    b[own^2] = input.b[own^2] & ~captured;
    b[own^3] = input.b[own^3] & ~captured;
}

// Generate legal quiet offers, including king sacrifices. Every reply must
// remove the offered piece and allow a promotion on the following turn.
function offerProbe() {
    const offered = { b: new Uint32Array(4) }, reply = { b: new Uint32Array(4) };
    const offers = new MoveList(), replies = new MoveList(), next = new MoveList();
    return input => {
        const side = input.sideToMove;
        // A man can promote by a quiet step or a chain of even-length jumps.
        // After sacrificing a piece the promoting man must be a different one.
        const possible = input.b[side*2] & (side ? 0x0FF0F0F0 : 0x0F0F0FF0);
        if (!possible) return 0;
        generateAllMoves(input, side, offers);
        if (!offers.count || offers.hi[0]) return 0;
        for (let i = 0; i < offers.count; i++) {
            const lo = offers.lo[i];
            if (!(possible & ~SQUARE_BB[lo & 31])) continue;
            const victim = SQUARE_BB[(lo >>> 5) & 31];
            project(input, offered, side, lo, 0);
            generateAllMoves(offered, 1-side, replies);
            let valid = replies.count > 0;
            for (let j = 0; valid && j < replies.count; j++) {
                if (!(replies.hi[j] & victim)) { valid = false; break; }
                project(offered, reply, 1-side, replies.lo[j], replies.hi[j]);
                generateAllMoves(reply, side, next);
                valid = false;
                for (let k = 0; k < next.count; k++) if (next.lo[k] & (1 << 11)) { valid = true; break; }
            }
            if (valid) return side ? -1 : 1;
        }
        return 0;
    };
}

function extractor(weights) {
    const safety = !!(weights.intercept || weights.race);
    const paths = names.slice(0,5).some(k => weights[k]);
    const raceOnly = weights.race && !names.slice(0,4).some(k => weights[k]);
    const offer = weights.sacrifice && offerProbe();
    return (p, out = {}) => {
        out.route = out.distance = out.intercept = out.support = out.race = 0;
        if (raceOnly) {
            if (p.b[0] && p.b[2]) {
                const w = fastestRunner(p,0);
                const b = Number.isFinite(w) ? fastestRunner(p,1) : Infinity;
                if (Number.isFinite(b)) out.race = Math.sign(b-w);
            }
        } else if (paths) {
            const w = runners(p,0,out,safety), b = runners(p,1,out,safety);
            if (Number.isFinite(w) && Number.isFinite(b)) out.race = Math.sign(b-w);
        }
        out.sacrifice = offer ? offer(p) : 0;
        return out;
    };
}

function createPassageEvaluator(params) {
    const base = createStrategicEvaluator(params.base);
    const w = params.weights;
    for (const k of names) if (!Number.isFinite(w?.[k])) throw Error('Invalid passage weight ' + k);
    const extract = extractor(w), out = {};
    const evaluate = p => {
        extract(p, out);
        const value = out.route*w.route + out.distance*w.distance + out.intercept*w.intercept
            + out.support*w.support + out.race*w.race + out.sacrifice*w.sacrifice;
        return base(p) + Math.round(value * (p.sideToMove ? -1 : 1));
    };
    evaluate.incrementalPieceSquare = base.incrementalPieceSquare;
    return evaluate;
}

module.exports = { FORMAT, names, threatened, extractor, createPassageEvaluator };
