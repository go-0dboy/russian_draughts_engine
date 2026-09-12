'use strict';

const { Engine } = require('./engine.js');
const { Position, SearchPosition } = require('./position.js');
const { Searcher, SEARCH_CONFIG } = require('./search.js');
const { ParallelSearcher, parallelSearch } = require('./parallel.js');
const { NnueEvaluator, NnuePosition } = require('./nnue.js');
const { OpeningBook } = require('./book.js');
const { EndgameTablebase } = require('./tablebase.js');
const { TablebaseSet, DenseTablebaseShard } = require('./tablebase-set.js');
const notation = require('./notation.js');
const movegen = require('./movegen.js');
const bitboard = require('./bitboard.js');
const types = require('./types.js');
const evaluation = require('./evaluate.js');

function createEngine(options) { return new Engine(options); }

module.exports = {
    Engine, createEngine, Position, SearchPosition, Searcher, SEARCH_CONFIG,
    ParallelSearcher, parallelSearch, NnueEvaluator, NnuePosition, OpeningBook, EndgameTablebase,
    TablebaseSet, DenseTablebaseShard,
    notation, movegen, bitboard, types, evaluation,
};
