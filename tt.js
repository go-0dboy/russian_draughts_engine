'use strict';

const TT_EXACT = 0;
const TT_LOWER = 1;
const TT_UPPER = 2;

class TranspositionTable {
    constructor(sizeMb = 16) {
        if (typeof sizeMb === 'object') {
            const shared = sizeMb;
            if (!(shared.locks instanceof SharedArrayBuffer) || shared.locks.byteLength !== shared.size)
                throw new TypeError('Shared TT requires cluster locks; recreate with createShared()');
            this.locks = new Int32Array(shared.locks);
            this.size = shared.size;
            this.clusterMask = (this.size >>> 2) - 1;
            this.keyLo = new Uint32Array(shared.keyLo);
            this.keyHi = new Uint32Array(shared.keyHi);
            this.value = new Int32Array(shared.value);
            this.depth = new Int16Array(shared.depth);
            this.flag = new Uint8Array(shared.flag);
            this.moveLo = new Int32Array(shared.moveLo);
            this.moveHi = new Int32Array(shared.moveHi);
            this.age = new Uint8Array(shared.age);
            this._sharedGeneration = new Int32Array(shared.generation);
            this.shared = true;
            this.generation = (Atomics.load(this._sharedGeneration, 0) & 0xFF) || 1;
            return;
        }
        const bytesPerEntry = 28;
        let size = 1;
        const target = Math.max(1024, Math.floor(sizeMb * 1024 * 1024 / bytesPerEntry));
        while ((size << 1) <= target) size <<= 1;
        this.size = size;
        this.clusterMask = (size >>> 2) - 1;
        this.keyLo = new Uint32Array(size);
        this.keyHi = new Uint32Array(size);
        this.value = new Int32Array(size);
        this.depth = new Int16Array(size);
        this.flag = new Uint8Array(size);
        this.moveLo = new Int32Array(size);
        this.moveHi = new Int32Array(size);
        this.age = new Uint8Array(size);
        this.generation = 1;
        // Keep the private-table hot path free of the shared locking wrapper.
        this.store = this._store;
    }

    static createShared(sizeMb = 16) {
        const bytesPerEntry = 28;
        let size = 1;
        const target = Math.max(1024, Math.floor(sizeMb * 1024 * 1024 / bytesPerEntry));
        while ((size << 1) <= target) size <<= 1;
        return { size,
            keyLo: new SharedArrayBuffer(size * 4), keyHi: new SharedArrayBuffer(size * 4),
            value: new SharedArrayBuffer(size * 4), depth: new SharedArrayBuffer(size * 2),
            flag: new SharedArrayBuffer(size), moveLo: new SharedArrayBuffer(size * 4),
            moveHi: new SharedArrayBuffer(size * 4), age: new SharedArrayBuffer(size),
            locks: new SharedArrayBuffer(size), generation: new SharedArrayBuffer(4) };
    }

    clear() {
        // Clearing requires an idle pool. Acquire every cluster before modifying
        // anything, and fail without a partial clear if a worker holds a lock.
        let acquired = 0;
        if (this.shared) {
            for (; acquired < this.locks.length; acquired++) {
                if (Atomics.compareExchange(this.locks, acquired, 0, 1) !== 0) {
                    for (let i = 0; i < acquired; i++) Atomics.store(this.locks, i, 0);
                    throw new Error('Cannot clear shared TT while workers are accessing it');
                }
            }
        }
        this.keyLo.fill(0);
        this.keyHi.fill(0);
        this.depth.fill(0);
        this.age.fill(0);
        this.generation = 1;
        if (this.shared) Atomics.store(this._sharedGeneration, 0, 1);
        for (let i = 0; i < acquired; i++) Atomics.store(this.locks, i, 0);
    }

    newSearch(generation) {
        if (generation !== undefined) {
            if (!this.shared || !Number.isInteger(generation) || generation < 1 || generation > 255)
                throw new RangeError('Shared TT generation must be an integer in [1, 255]');
            this.generation = generation;
            return;
        }
        if (this.shared) {
            this.generation = (Atomics.add(this._sharedGeneration, 0, 1) + 1) & 0xFF || 1;
        } else this.generation = (this.generation + 1) & 0xFF || 1;
    }

    index(lo, hi) { return ((lo ^ Math.imul(hi, 0x9E3779B1)) & this.clusterMask) << 2; }

    probe(lo, hi) {
        const base = this.index(lo, hi), keyLo = lo >>> 0, keyHi = hi >>> 0;
        if (!this.shared) {
            for (let i = base; i < base + 4; i++)
                if (this.age[i] !== 0 && this.keyLo[i] === keyLo && this.keyHi[i] === keyHi) return i;
            return -1;
        }
        const cluster = base >>> 2;
        if (Atomics.compareExchange(this.locks, cluster, 0, 1) !== 0) return -1;
        try {
            for (let i = base; i < base + 4; i++)
                if (this.age[i] !== 0 && this.keyLo[i] === keyLo && this.keyHi[i] === keyHi) return i;
            return -1;
        } finally { Atomics.store(this.locks, cluster, 0); }
    }

    read(index, lo, hi) {
        if (!this.shared || !Number.isInteger(index) || index < 0 || index >= this.size ||
            lo === undefined || hi === undefined) return null;
        const cluster = index >>> 2;
        if (Atomics.compareExchange(this.locks, cluster, 0, 1) !== 0) return null;
        try {
            if (!this.age[index] || this.keyLo[index] !== (lo >>> 0) || this.keyHi[index] !== (hi >>> 0)) return null;
            return { depth: this.depth[index], value: this.value[index], flag: this.flag[index],
                moveLo: this.moveLo[index], moveHi: this.moveHi[index] };
        } finally { Atomics.store(this.locks, cluster, 0); }
    }

    // One critical section instead of probe + read's two lock acquisitions.
    // Never expose a slot index whose contents could be replaced before reading.
    probeEntry(lo, hi) {
        if (!this.shared) throw new TypeError('probeEntry requires a shared TT');
        const base = this.index(lo, hi), cluster = base >>> 2;
        if (Atomics.compareExchange(this.locks, cluster, 0, 1) !== 0) return null;
        try {
            for (let i = base; i < base + 4; i++)
                if (this.age[i] && this.keyLo[i] === (lo >>> 0) && this.keyHi[i] === (hi >>> 0))
                    return { depth: this.depth[i], value: this.value[i], flag: this.flag[i],
                        moveLo: this.moveLo[i], moveHi: this.moveHi[i] };
            return null;
        } finally { Atomics.store(this.locks, cluster, 0); }
    }

    store(lo, hi, depth, value, flag, moveLo, moveHi) {
        // Nonblocking: contention costs a cache miss, never a stalled search.
        if (!this.shared) return this._store(lo, hi, depth, value, flag, moveLo, moveHi);
        const cluster = this.index(lo, hi) >>> 2;
        if (Atomics.compareExchange(this.locks, cluster, 0, 1) !== 0) return;
        try { this._store(lo, hi, depth, value, flag, moveLo, moveHi); }
        finally { Atomics.store(this.locks, cluster, 0); }
    }

    _store(lo, hi, depth, value, flag, moveLo, moveHi) {
        const base = this.index(lo, hi);
        let replace = base, worst = Infinity;
        for (let i = base; i < base + 4; i++) {
            if (this.age[i] !== 0 && this.keyLo[i] === (lo >>> 0) && this.keyHi[i] === (hi >>> 0)) {
                replace = i;
                break;
            }
            const quality = (this.age[i] === this.generation ? 256 : 0) + this.depth[i];
            if (this.age[i] === 0) { replace = i; break; }
            if (quality < worst) { worst = quality; replace = i; }
        }
        const i = replace;
        if (this.age[i] === 0 || this.age[i] !== this.generation || depth >= this.depth[i] ||
            this.keyLo[i] !== (lo >>> 0) || this.keyHi[i] !== (hi >>> 0)) {
            // Shared readers and writers hold the same cluster lock. Its atomic
            // release publishes the complete record; per-field atomics add no safety.
            this.keyLo[i] = lo; this.keyHi[i] = hi; this.depth[i] = depth; this.value[i] = value;
            this.flag[i] = flag; this.moveLo[i] = moveLo; this.moveHi[i] = moveHi; this.age[i] = this.generation;
        }
    }

    hashfull() {
        const sample = Math.min(1000, this.size);
        let used = 0;
        for (let i = 0; i < sample; i++) if (this.age[i] === this.generation) used++;
        return Math.round(used * 1000 / sample);
    }
}

module.exports = { TranspositionTable, TT_EXACT, TT_LOWER, TT_UPPER };
