export interface SearchTuningOptions {
    /** Policy only. The time limit always applies independently. */
    profile?: 'auto' | 'fixed' | 'timed';
    tablebase?: EndgameTablebase | TablebaseSet | null;
    adaptiveTimeManagement?: boolean;
    threatQuiescence?: boolean;
    forcedExtensions?: boolean;
    promotionExtensions?: boolean;
    maxExtensions?: number;
    lmr?: boolean;
    lmrMinDepth?: number;
    lmrMoveIndex?: number;
    timedLmrMinDepth?: number;
    timedLmrMoveIndex?: number;
    cacheMoveScores?: boolean;
    rootTtMove?: boolean;
    /** Use the previous iteration's best move first in timed searches without tablebases. Default true. */
    rootPvFirst?: boolean;
    useSearchPosition?: boolean;
    /** Diagnostic ablation only; leave enabled for ordinary play. */
    useTT?: boolean;
}

export interface EngineOptions {
    hashMb?: number;
    book?: unknown;
    tablebase?: EndgameTablebase | TablebaseSet | false;
    tablebaseFile?: string;
    tablebaseOptions?: TablebaseLoadOptions;
    searchOptions?: SearchTuningOptions;
    evalFile?: string | false;
}

export interface SearchOptions {
    depth?: number;
    timeMs?: number;
    /** Experimental single-thread deadline in milliseconds from search start after a late best-move change. */
    unstableTimeMs?: number;
    threads?: number;
    mode?: 'lazy' | 'root';
    shared?: boolean;
    batchSize?: number;
    /** Experimental: one TT generation per Lazy SMP search; shared TT required. */
    lazySharedGeneration?: boolean;
    useBook?: boolean;
    searchForced?: boolean;
    bookRandomness?: number;
    onInfo?: (info: SearchInfo) => void;
}

export interface SearchInfo {
    moveLo: number;
    moveHi: number;
    bestMove?: string;
    score: number;
    depth: number;
    timeExtended?: true;
    nodes: number;
    qnodes?: number;
    timeMs: number;
    nps: number;
    hashfull?: number;
    tbHits?: number;
    pv?: { lo: number; hi: number }[];
    pvText?: string[];
    book?: boolean;
    forced?: boolean;
    ttHits?: number;
    threads?: number;
    workers?: number;
    sharedTT?: boolean;
    lazySharedGeneration?: boolean;
    mainThreadMs?: number;
    mode?: 'lazy-smp' | 'root-work-stealing';
}

export interface SearchResult extends SearchInfo {
    bestMove: string;
    pvText: string[];
}

export interface EngineStatus {
    over: boolean;
    result: string;
    reason: string;
}

export class Position {
    sideToMove: number;
    reversiblePly: number;
    initializePosition(): void;
    clear(): void;
    copy(): Position;
    pretty(): string;
    historyPly(): number;
    repetitionCount(): number;
    doMove64(lo: number, hi: number): void;
    undoMove(): void;
}

export class SearchPosition extends Position {}

export class Engine {
    constructor(options?: EngineOptions);
    position: Position;
    threads: number;
    tablebase: EndgameTablebase | TablebaseSet | null;
    tablebaseFile: string | null;
    newGame(): void;
    setHashSize(sizeMb: number): void;
    loadBook(filename: string): void;
    clearBook(): void;
    loadNnue(filename: string): void;
    clearNnue(): void;
    loadEval(filename: string): void;
    clearEval(): void;
    loadTablebase(filename: string, options?: TablebaseLoadOptions): void;
    loadTablebaseAsync(source: string, options?: TablebaseLoadOptions): Promise<void>;
    clearTablebase(): void;
    setPosition(value: string, moves?: string[]): Position;
    makeMove(move: string): boolean;
    legalMoves(): string[];
    status(profile?: 'classic' | 'local'): EngineStatus;
    evaluate(): number;
    fen(): string;
    search(options?: SearchOptions): SearchResult;
    searchParallel(options?: SearchOptions): Promise<SearchResult>;
    prepareParallel(options?: SearchOptions): Promise<void>;
    requestStop(): void;
    close(): Promise<void>;
    allocateTime(remainingMs: number, incrementMs?: number): number;
}

export class Searcher {
    constructor(hashMb?: number, evaluator?: (position: Position) => number, options?: SearchTuningOptions);
    clear(): void;
    requestStop(): void;
    search(position: Position, options?: SearchOptions): SearchInfo;
}

export class ParallelSearcher {
    constructor(options?: SearchOptions & { hashMb?: number; evalFile?: string; tablebaseFile?: string;
        tablebaseOptions?: TablebaseLoadOptions; searchOptions?: SearchTuningOptions });
    readonly ready: Promise<unknown>;
    clear(): Promise<void>;
    search(position: Position, options?: SearchOptions): Promise<SearchInfo>;
    searchLazy(position: Position, options?: SearchOptions): Promise<SearchInfo>;
    requestStop(): void;
    close(): Promise<void>;
}

export function parallelSearch(position: Position, options?: SearchOptions): Promise<SearchInfo>;
export function createEngine(options?: EngineOptions): Engine;
export const SEARCH_CONFIG: Readonly<SearchTuningOptions & { format: string; version: number }>;

export class NnueEvaluator { constructor(model: unknown); static load(filename: string): NnueEvaluator; evaluate(position: Position): number; }
export class NnuePosition extends Position { constructor(evaluator: NnueEvaluator); }
export class OpeningBook { constructor(data: unknown); static load(filename: string): OpeningBook; }
export interface TablebaseProbe { wdl: -1 | 0 | 1; dtm: number; pieces: number; index: number; }
export class EndgameTablebase {
    static load(filename: string): EndgameTablebase;
    readonly maxPieces: number;
    readonly source: string;
    lookup(position: Position): number;
    probe(position: Position): TablebaseProbe | null;
    scoreAt(index: number, position: Position, ply?: number): number | null;
}
export interface TablebaseLoadOptions {
    mode?: 'auto' | 'memory' | 'paged';
    memoryMb?: number;
    cacheMb?: number;
    pageKb?: number;
    cacheDir?: string;
    maxPieces?: number;
    pieces?: number[];
    verify?: boolean;
    manifestSha256?: string;
}
export class DenseTablebaseShard {
    static load(filename: string, options?: TablebaseLoadOptions): DenseTablebaseShard;
    readonly pieceCount: number;
    readonly maxPieces: number;
    readonly source: string;
    probe(position: Position): TablebaseProbe | null;
    close(): void;
}
export class TablebaseSet {
    static load(filename: string, options?: TablebaseLoadOptions): TablebaseSet;
    static open(source: string, options?: TablebaseLoadOptions): Promise<TablebaseSet>;
    readonly maxPieces: number;
    readonly source: string;
    probe(position: Position): TablebaseProbe | null;
    close(): void;
}

export const notation: Record<string, unknown>;
export const movegen: Record<string, unknown>;
export const bitboard: Record<string, unknown>;
export const types: Record<string, unknown>;
export const evaluation: Record<string, unknown>;
