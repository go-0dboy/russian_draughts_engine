'use strict';

const { SQUARE_BB, NEIGHBORS, popcount, lsb } = require('./bitboard');
const { MAN_STEPS, createStrategicEvaluator } = require('./evaluate-strategic');
const { kingDirAttacks, generateAllMoves, hasCapture, MoveList } = require('./movegen');

const FORMAT = 'js-russian-draughts-blockade-v1';
const names = ['locked', 'bottleneck', 'economy', 'breakout'];
const adjacent = new Uint32Array(32);
for (let s = 0; s < 32; s++) adjacent[s] = MAN_STEPS[s] | MAN_STEPS[s+32];

// Opposite neighbours must both exist for a capture across a square.
const origin = new Int32Array(128), landing = new Int32Array(128);
for (let j = 0; j < 128; j++) {
    if (NEIGHBORS[j] < 0 || NEIGHBORS[j^3] < 0) continue;
    origin[j] = SQUARE_BB[NEIGHBORS[j]];
    landing[j] = SQUARE_BB[NEIGHBORS[j^3]];
}

function attackers(s, occupied, men, kings) {
    if (!kings && !(adjacent[s] & men)) return 0;
    let mask = 0;
    for (let j = 4*s; j < 4*s+4; j++) {
        if (!(landing[j] & ~occupied)) continue;
        mask |= men & origin[j];
        if (kings) mask |= kings & kingDirAttacks(s,j&3,occupied);
    }
    return mask;
}

// A landing square can be taken later in a multi-jump. Check all ways
// to reach the last apparent exit, including a promotion on that step.
const scratch = { b: new Uint32Array(4) }, replies = new MoveList();
function chainHolders(p, color, group, safe) {
    const dest = lsb(safe), own = color*2;
    let sources = MAN_STEPS[(1-color)*32 + dest] & group;
    let attackers = 0;
    while (sources) {
        const from = sources & -sources;
        sources &= sources - 1;
        scratch.b.set(p.b);
        scratch.b[own] &= ~from;
        scratch.b[own + Number(!MAN_STEPS[color*32+dest])] |= safe;
        if (!hasCapture(scratch, 1-color)) return 0;
        generateAllMoves(scratch, 1-color, replies);
        let taken = false;
        for (let i = 0; i < replies.count; i++) if (replies.hi[i] & safe) {
            taken = true;
            attackers |= SQUARE_BB[replies.lo[i] & 31];
        }
        if (!taken) return 0;
    }
    return attackers;
}

function side(p, color, out, details) {
    const b = p.b, i = color*2, sign = color ? -1 : 1;
    const men = b[i], enemy = b[i^2] | b[i^3], occupied = men | b[i+1] | enemy;
    let remaining = men;
    while (remaining) {
        let frontier = remaining & -remaining, group = 0;
        while (frontier) {
            const sq = lsb(frontier), bit = SQUARE_BB[sq];
            frontier &= ~bit;
            group |= bit;
            frontier |= adjacent[sq] & men & ~group;
        }
        remaining &= ~group;
        const size = popcount(group);
        if (size < 2) continue;
        let safe = 0, holders = 0, capture = false;
        for (let mask = group; mask; mask &= mask - 1) {
            const s = lsb(mask), steps = MAN_STEPS[color*32+s];
            holders |= steps & enemy;
            if (!capture && (adjacent[s] & enemy)) {
                for (let d = 0; d < 4; d++) {
                    const mid = NEIGHBORS[s*4+d];
                    if (mid < 0 || !(enemy & SQUARE_BB[mid])) continue;
                    const land = NEIGHBORS[mid*4+d];
                    if (land >= 0 && !(occupied & SQUARE_BB[land])) { capture = true; break; }
                }
            }
            for (let free = steps & ~occupied; free; free &= free - 1) {
                const to = lsb(free);
                const danger = attackers(to, occupied ^ SQUARE_BB[s], b[i^2], b[i^3]);
                if (danger) holders |= danger;
                else safe |= SQUARE_BB[to];
            }
            if (safe & (safe - 1)) break;
        }
        if (!holders || (safe & (safe - 1))) continue;
        if (safe && !capture) {
            const chain = chainHolders(p,color,group,safe);
            if (chain) { safe = 0; holders |= chain; }
        }
        const cost = popcount(holders);
        if (capture) out.breakout += sign;
        else {
            if (safe) out.bottleneck += sign * (size - 1);
            else out.locked += sign * size;
            if (!safe) out.economy += sign * Math.max(0, size - cost);
        }
        if (details) details.push({ color, group: group >>> 0, size, holders: holders >>> 0,
            cost, safe: safe >>> 0, capture });
    }
}

function extract(p, out = {}, details) {
    out.locked = out.bottleneck = out.economy = out.breakout = 0;
    side(p,0,out,details);
    side(p,1,out,details);
    return out;
}

function createBlockadeEvaluator(params) {
    const base = createStrategicEvaluator(params.base), w = params.weights, out = {};
    for (const k of names) if (!Number.isFinite(w?.[k])) throw Error('Invalid blockade weight ' + k);
    const evaluate = p => {
        extract(p,out);
        const extra = out.locked*w.locked + out.bottleneck*w.bottleneck +
            out.economy*w.economy + out.breakout*w.breakout;
        return base(p) + Math.round(extra * (p.sideToMove ? -1 : 1));
    };
    evaluate.incrementalPieceSquare = base.incrementalPieceSquare;
    return evaluate;
}
module.exports = { FORMAT, names, extract, createBlockadeEvaluator };
