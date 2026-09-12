'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runtimeRoot, bridgeRoot, pythonExecutable, runChecked, writeConfig } = require('./lidraughts-common.js');

function main() {
    fs.mkdirSync(runtimeRoot, { recursive: true });
    if (!fs.existsSync(path.join(bridgeRoot, 'lidraughts-bot.py'))) {
        if (fs.existsSync(bridgeRoot) && fs.readdirSync(bridgeRoot).length)
            throw new Error(`Bridge directory exists but is incomplete: ${bridgeRoot}`);
        runChecked('git', ['clone', '--depth', '1',
            'https://github.com/AttackingOrDefending/lidraughts-bot.git', bridgeRoot]);
    }
    const python = pythonExecutable();
    if (!fs.existsSync(python)) runChecked('python3', ['-m', 'venv', 'venv'], { cwd: bridgeRoot });
    runChecked(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '-r', 'requirements.txt'],
        { cwd: bridgeRoot });
    const config = writeConfig();
    console.log(JSON.stringify({ installed: true, bridge: bridgeRoot, python, config,
        next: "export LIDRAUGHTS_BOT_TOKEN='...' && npm run lidraughts:bot" }, null, 2));
}

if (require.main === module) try { main(); } catch (error) { console.error(error.stack || error); process.exitCode = 1; }
module.exports = { main };
