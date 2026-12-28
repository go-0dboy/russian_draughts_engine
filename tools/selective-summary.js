'use strict';
const { profiles } = require('./selective-losses');

function summarize(rows) {
    const last = t => Object.values(t).at(-1);
    const results = {};
    for (const k of [...profiles, 'played']) {
        const stats = { nodes: 0, changed: 0, better: 0, worse: 0, inconclusive: 0 };
        for (const row of rows) {
            const a = last(row.runs.baseline);
            const b = k === 'played' ? { name: row.played, nodes: 0 } : last(row.runs[k]);
            stats.nodes += b.nodes;
            if (a.name === b.name) continue;
            stats.changed++;
            const delta = [12,14].map(d => row.review[b.name]?.[d]?.score - row.review[a.name]?.[d]?.score);
            if (delta.every(v => v >= 50)) stats.better++;
            else if (delta.every(v => v <= -50)) stats.worse++;
            else stats.inconclusive++;
        }
        if (k === 'played') stats.nodes = null;
        results[k] = stats;
    }
    return results;
}
module.exports = { summarize };
if (require.main === module) {
    for (const name of ['losses','early']) {
        const rows = require('../reports/selective-' + name + '.json');
        console.log(name, rows.length);
        console.table(summarize(rows));
    }
}
