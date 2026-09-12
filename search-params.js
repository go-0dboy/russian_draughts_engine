'use strict';

// Search parameters are deliberately data, not hidden numeric literals.  The
// bounds are used by the automatic tuner and also keep malformed candidates
// from turning a week-long match into a meaningless run.
const DEFINITIONS = Object.freeze({
    adaptiveTimeManagement: bool(true, 'time'),
    aspirationEnabled: bool(true, 'aspiration'),
    aspirationMinDepth: integer(4, 1, 20, 1, 'aspiration'),
    aspirationInitialWindow: integer(24, 4, 400, 4, 'aspiration'),
    aspirationGrowth: number(2, 1.25, 4, 0.25, 'aspiration'),
    aspirationMaxRetries: integer(8, 1, 20, 1, 'aspiration'),

    threatQuiescence: bool(false, 'quiescence'),
    forcedExtensions: bool(true, 'extensions'),
    promotionExtensions: bool(true, 'extensions'),
    maxExtensions: integer(1, 0, 8, 1, 'extensions'),

    lmr: bool(true, 'lmr'),
    lmrMinDepth: integer(4, 2, 12, 1, 'lmr'),
    lmrMoveIndex: integer(4, 1, 20, 1, 'lmr'),
    lmrBaseReduction: integer(1, 0, 4, 1, 'lmr'),
    lmrDeepDepth: integer(6, 3, 16, 1, 'lmr'),
    lmrDeepMoveIndex: integer(6, 2, 24, 1, 'lmr'),
    lmrDeepReduction: integer(2, 1, 6, 1, 'lmr'),
    lmrMaxReduction: integer(2, 0, 6, 1, 'lmr'),
    timedLmrMinDepth: integer(3, 2, 12, 1, 'lmr'),
    timedLmrMoveIndex: integer(3, 1, 20, 1, 'lmr'),

    futilityPruning: bool(false, 'pruning'),
    futilityMaxDepth: integer(2, 1, 5, 1, 'pruning'),
    futilityMarginBase: integer(30, 0, 400, 10, 'pruning'),
    futilityMarginPerDepth: integer(80, 10, 400, 10, 'pruning'),
    reverseFutilityPruning: bool(false, 'pruning'),
    reverseFutilityMaxDepth: integer(3, 1, 6, 1, 'pruning'),
    reverseFutilityMarginBase: integer(40, 0, 500, 10, 'pruning'),
    reverseFutilityMarginPerDepth: integer(90, 10, 500, 10, 'pruning'),
    razoring: bool(false, 'pruning'),
    razorMaxDepth: integer(2, 1, 4, 1, 'pruning'),
    razorMarginBase: integer(80, 0, 500, 10, 'pruning'),
    razorMarginPerDepth: integer(120, 10, 600, 10, 'pruning'),
    lateMovePruning: bool(false, 'pruning'),
    lateMovePruningMaxDepth: integer(3, 1, 6, 1, 'pruning'),
    lateMovePruningBaseMoves: integer(4, 1, 20, 1, 'pruning'),
    lateMovePruningDepthFactor: integer(2, 0, 10, 1, 'pruning'),
    historyPruning: bool(false, 'pruning'),
    historyPruningMaxDepth: integer(3, 1, 6, 1, 'pruning'),
    historyPruningMoveIndex: integer(5, 1, 20, 1, 'pruning'),
    historyPruningThreshold: integer(-200, -8000, 2000, 100, 'pruning'),

    historyBonusBase: integer(8, 0, 256, 2, 'history'),
    historyBonusDepthFactor: integer(1, 0, 64, 1, 'history'),
    historyMaxBonus: integer(2048, 64, 8192, 64, 'history'),
    historyGravity: integer(16384, 1024, 32767, 1024, 'history'),
    historyPenaltyBase: integer(0, 0, 256, 2, 'history'),
    historyPenaltyDepthFactor: integer(0, 0, 64, 1, 'history'),
    historyMaxPenalty: integer(1024, 64, 8192, 64, 'history'),
    counterMoveScore: integer(0, 0, 800000, 25000, 'ordering'),
    ttMoveScore: integer(1000000, 600000, 2000000, 50000, 'ordering'),
    policyMoveScore: integer(900000, 500000, 1500000, 50000, 'ordering'),
    captureMoveScore: integer(500000, 100000, 900000, 25000, 'ordering'),
    capturePieceBonus: integer(1000, 0, 10000, 250, 'ordering'),
    capturePromotionBonus: integer(100, 0, 20000, 100, 'ordering'),
    killerMoveScore: integer(400000, 0, 800000, 25000, 'ordering'),
    secondKillerMoveScore: integer(399000, 0, 800000, 25000, 'ordering'),
    promotionOrderBonus: integer(10000, 0, 100000, 1000, 'ordering'),

    correctionHistory: bool(false, 'correction'),
    correctionHistorySize: integer(16384, 1024, 65536, 1024, 'correction'),
    correctionHistoryScale: integer(256, 32, 2048, 32, 'correction'),
    correctionHistoryUpdateScale: integer(16, 1, 128, 1, 'correction'),
    correctionHistoryMax: integer(8192, 256, 30000, 256, 'correction'),
});

function bool(defaultValue, group) { return Object.freeze({ type: 'boolean', default: defaultValue, group }); }
function integer(defaultValue, min, max, step, group) {
    return Object.freeze({ type: 'integer', default: defaultValue, min, max, step, group });
}
function number(defaultValue, min, max, step, group) {
    return Object.freeze({ type: 'number', default: defaultValue, min, max, step, group });
}

const DEFAULTS = Object.freeze(Object.fromEntries(Object.entries(DEFINITIONS).map(([name, value]) => [name, value.default])));

function resolveSearchParameters(options = {}) {
    const result = {};
    for (const [name, definition] of Object.entries(DEFINITIONS)) {
        const value = options[name] ?? DEFAULTS[name];
        if (definition.type === 'boolean') {
            if (typeof value !== 'boolean') throw new TypeError(`Search parameter ${name} must be boolean`);
        } else {
            if (!Number.isFinite(value) || definition.type === 'integer' && !Number.isInteger(value))
                throw new TypeError(`Search parameter ${name} must be ${definition.type}`);
            if (value < definition.min || value > definition.max)
                throw new RangeError(`Search parameter ${name}=${value} is outside [${definition.min}, ${definition.max}]`);
        }
        result[name] = value;
    }
    return result;
}

function tunableParameters(groups = null) {
    const selected = groups ? new Set(groups) : null;
    return Object.entries(DEFINITIONS).filter(([, definition]) => !selected || selected.has(definition.group));
}

module.exports = { DEFINITIONS, DEFAULTS, resolveSearchParameters, tunableParameters };
