'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { denseSlotCount } = require('../tablebase-set.js');

const MIB = 1024 ** 2;
const MAX_PIECES = 11;
const MIN_MEMORY_MIB = 32;

function cpuLimit() {
    const available = os.availableParallelism();
    if (process.platform !== 'linux') return available;
    const read = file => {
        try { return fs.readFileSync(file, 'utf8').trim(); }
        catch (_) { return ''; }
    };
    const allowed = read('/proc/self/status').match(/^Cpus_allowed_list:\s*(\S+)/m)?.[1];
    const cores = new Set();
    if (allowed) {
        for (const range of allowed.split(',')) {
            const [first, last = first] = range.split('-').map(Number);
            for (let cpu = first; cpu <= last; cpu++) {
                const siblings = read(`/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`);
                cores.add(siblings || String(cpu));
            }
        }
    }
    const cgroup = read('/proc/self/cgroup').split('\n').find(line => line.startsWith('0::'));
    const dirs = ['/sys/fs/cgroup'];
    if (cgroup) {
        let dir = path.join(dirs[0], cgroup.slice(3));
        while (dir.startsWith(dirs[0] + '/')) { dirs.push(dir); dir = path.dirname(dir); }
    }
    let limit = cores.size ? Math.min(available, cores.size) : available;
    for (const dir of dirs) {
        const [quota, period] = read(path.join(dir, 'cpu.max')).split(/\s+/).map(Number);
        if (quota > 0 && period > 0) limit = Math.min(limit, Math.max(1, Math.floor(quota / period)));
    }
    return limit;
}

function availableMemoryMiB() {
    const bytes = process.availableMemory?.();
    const available = bytes > 0 ? bytes : os.freemem();
    const limit = process.constrainedMemory?.();
    return Math.floor(Math.min(available, limit > 0 ? limit : Infinity) / MIB);
}

function plan({ maxPieces, workers = 'auto', memory = 'auto', storage = 'auto' }, hardware = {}) {
    const availableMiB = hardware.memoryMiB ?? availableMemoryMiB();
    const availableCpus = hardware.cpus ?? cpuLimit();
    const memoryMiB = memory === 'auto'
        ? Math.max(0, Math.floor(availableMiB - Math.max(64, availableMiB * 0.2)))
        : Number(memory);
    const cpuWorkers = workers === 'auto' ? Math.min(64, availableCpus) : Number(workers);
    if (!Number.isInteger(maxPieces) || maxPieces < 1 || maxPieces > MAX_PIECES
        || !Number.isSafeInteger(memoryMiB) || (memory !== 'auto' && memoryMiB < MIN_MEMORY_MIB)
        || !Number.isInteger(cpuWorkers) || cpuWorkers < 1 || cpuWorkers > 64
        || !['auto', 'ram', 'disk'].includes(storage))
        throw new Error(`Expected 1–${MAX_PIECES} pieces, 1–64 workers, a memory limit ≥32 MiB and auto/ram/disk storage`);
    let lowerSlots = 0;
    const levels = Array.from({ length: maxPieces }, (_, i) => {
        const pieces = i + 1, slots = denseSlotCount(pieces), canonicalSlots = slots / 2;
        const arrays = Math.ceil((4 * canonicalSlots + 2 * lowerSlots) / MIB);
        const minimum = count => 16 + 2 * count + Math.ceil((pieces * count + 1) / 16);
        let workerCount = cpuWorkers;
        if (workers === 'auto') {
            while (workerCount > 1 && minimum(workerCount) > memoryMiB) workerCount--;
        }
        const minimumMiB = Math.max(MIN_MEMORY_MIB, minimum(workerCount));
        const ramMiB = Math.max(minimumMiB, arrays + 16 + 2 * workerCount);
        const mode = storage === 'auto' ? ramMiB <= memoryMiB ? 'ram' : 'disk' : storage;
        // One snapshot plus a dense export is larger than the two snapshots used during a pass.
        const peakBuildBytes = 6 * lowerSlots + 8 * canonicalSlots + 208;
        lowerSlots += canonicalSlots;
        return { pieces, slots, canonicalSlots, workers: workerCount, mode, ramMiB,
            minimumMiB, peakBuildMiB: Math.ceil(peakBuildBytes / MIB),
            denseBytes: slots * 3 + 64 };
    });
    const denseBytes = levels.reduce((sum, level) => sum + level.denseBytes, 0);
    // Wide compact records use three bytes per canonical slot. Include the block indexes.
    const compactBytes = levels.reduce((sum, level) => sum + level.canonicalSlots * 3
        + 8 * (Math.ceil(level.canonicalSlots / 65536) + 1) + 64, 0);
    return { availableMiB, availableCpus, memoryMiB, levels, denseBytes, compactBytes };
}

function freeDiskBytes(directory) {
    let parent = path.resolve(directory);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    const stat = fs.statfsSync(parent, { bigint: true });
    return stat.bavail * stat.bsize;
}

module.exports = { plan, freeDiskBytes, MIB, MAX_PIECES };
