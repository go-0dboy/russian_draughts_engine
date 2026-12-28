'use strict';

const { createEvaluator } = require('./evaluate.js');
const { createEvaluatorV2 } = require('./evaluate-v2.js');
const { FORMAT: PSQT_FORMAT, createPsqtEvaluator } = require('./evaluate-psqt.js');
const { FORMAT: STRATEGIC_FORMAT, PHASE_FORMAT, createStrategicEvaluator } = require('./evaluate-strategic.js');

function createClassicalEvaluator(params) {
    if (!params || typeof params !== 'object') throw new TypeError('Evaluation parameters are required');
    if (params.format === 'js-russian-draughts-pattern-v1')
        return require('./evaluate-pattern').createPatternEvaluator(params);
    if (params.format === 'js-russian-draughts-blockade-v1')
        return require('./evaluate-blockade').createBlockadeEvaluator(params);
    if (params.format === 'js-russian-draughts-passage-v1')
        return require('./evaluate-passage').createPassageEvaluator(params);
    if (params.format === 'js-russian-draughts-eval-v2') return createEvaluatorV2(params);
    if (params.format === PSQT_FORMAT) return createPsqtEvaluator(params);
    if (params.format === STRATEGIC_FORMAT || params.format === PHASE_FORMAT) return createStrategicEvaluator(params);
    return createEvaluator(params);
}

module.exports = { createClassicalEvaluator };
