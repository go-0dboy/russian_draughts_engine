'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const integrationRoot = path.join(projectRoot, 'integrations', 'lidraughts');
const runtimeRoot = path.join(integrationRoot, 'runtime');
const bridgeRoot = path.join(runtimeRoot, 'lidraughts-bot');
const releaseRoot = path.join(projectRoot, 'dist', 'russian-draughts-engine');

function pythonExecutable() {
    return process.platform === 'win32'
        ? path.join(bridgeRoot, 'venv', 'Scripts', 'python.exe')
        : path.join(bridgeRoot, 'venv', 'bin', 'python');
}

function runChecked(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: options.cwd || projectRoot,
        stdio: options.stdio || 'inherit', encoding: options.stdio === 'pipe' ? 'utf8' : undefined,
        env: options.env || process.env });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} exited with code ${result.status}`);
    return result;
}

function renderConfig(template, root = projectRoot) {
    return template.replaceAll('/ABSOLUTE/PATH/TO', root.replaceAll('\\', '/'));
}

function writeConfig() {
    const template = fs.readFileSync(path.join(integrationRoot, 'config.yml.example'), 'utf8');
    const config = renderConfig(template);
    const filename = path.join(bridgeRoot, 'config.yml');
    fs.writeFileSync(filename, config);
    return filename;
}

function assertBridgeInstalled() {
    const bot = path.join(bridgeRoot, 'lidraughts-bot.py'), python = pythonExecutable();
    if (!fs.existsSync(bot) || !fs.existsSync(python))
        throw new Error('LiDraughts bridge is not installed. Run: npm run lidraughts:setup');
    return { bot, python };
}

module.exports = { projectRoot, integrationRoot, runtimeRoot, bridgeRoot, releaseRoot,
    pythonExecutable, runChecked, renderConfig, writeConfig, assertBridgeInstalled };
