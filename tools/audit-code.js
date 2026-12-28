'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const IGNORED_DIRECTORIES = new Set(['.git', 'dist', 'node_modules']);

function javascriptFiles(directory = ROOT, result = []) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            // Archived source snapshots are not executable project modules.
            if (directory === ROOT && entry.name === 'reports') continue;
            if (!IGNORED_DIRECTORIES.has(entry.name)) javascriptFiles(path.join(directory, entry.name), result);
        } else if (entry.isFile() && entry.name.endsWith('.js')) result.push(path.join(directory, entry.name));
    }
    return result;
}

function occurrences(source, name) {
    return (source.match(new RegExp(`\\b${name}\\b`, 'g')) || []).length;
}

function importedNames(source) {
    const names = [];
    for (const match of source.matchAll(/const\s*\{([^}]+)\}\s*=\s*require\([^)]*\)/gs)) {
        for (const item of match[1].split(',')) {
            const name = item.trim().split(/\s*:\s*/).pop();
            if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
        }
    }
    return names;
}

function localDeclarations(source) {
    return [
        ...source.matchAll(/(?:^|\n)\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g),
        ...source.matchAll(/(?:^|\n)\s*class\s+([A-Za-z_$][\w$]*)\b/g),
    ].map(match => match[1]);
}

function simpleBindings(source) {
    return [...source.matchAll(/(?:^|\n)\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/g)]
        .map(match => match[1]);
}

function resolveRelative(from, request) {
    const base = path.resolve(path.dirname(from), request);
    const candidates = [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')];
    return candidates.find(candidate => fs.existsSync(candidate));
}

function audit() {
    const warnings = [];
    const files = javascriptFiles().sort();
    for (const filename of files) {
        const source = fs.readFileSync(filename, 'utf8');
        const relative = path.relative(ROOT, filename);
        for (const name of importedNames(source)) {
            if (occurrences(source, name) === 1) warnings.push(`${relative}: unused import ${name}`);
        }
        for (const name of localDeclarations(source)) {
            if (occurrences(source, name) === 1) warnings.push(`${relative}: unused declaration ${name}`);
        }
        for (const name of simpleBindings(source)) {
            if (occurrences(source, name) === 1) warnings.push(`${relative}: unused binding ${name}`);
        }
        for (const match of source.matchAll(/require\((['"])(\.\.?\/[^'"]+)\1\)/g)) {
            if (!resolveRelative(filename, match[2])) warnings.push(`${relative}: missing module ${match[2]}`);
        }
    }
    const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    for (const [name, command] of Object.entries(scripts)) {
        for (const [, file] of command.matchAll(/\bnode\s+([\w./-]+\.js)\b/g)) {
            if (!fs.existsSync(path.resolve(ROOT, file))) warnings.push(name + ': missing script ' + file);
        }
    }
    return { files: files.length, warnings };
}

if (require.main === module) {
    const result = audit();
    if (result.warnings.length) {
        for (const warning of result.warnings) console.error(warning);
        console.error(`Code audit failed: ${result.warnings.length} warning(s)`);
        process.exitCode = 1;
    } else console.log(`Code audit passed: ${result.files} JavaScript files, 0 warnings`);
}

module.exports = { javascriptFiles, importedNames, localDeclarations, simpleBindings, resolveRelative, audit };
