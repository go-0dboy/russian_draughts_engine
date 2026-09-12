'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { projectRoot, bridgeRoot, releaseRoot, runChecked, writeConfig,
    assertBridgeInstalled } = require('./lidraughts-common.js');

async function main() {
    const token = process.env.LIDRAUGHTS_BOT_TOKEN;
    if (!token || token.trim().length < 20)
        throw new Error('LIDRAUGHTS_BOT_TOKEN is missing. Export it in the current terminal; do not save it in config.yml');
    const { bot, python } = assertBridgeInstalled();
    runChecked(process.execPath, [path.join(projectRoot, 'tools', 'build-release.js')]);
    runChecked(process.execPath, ['--test', path.join(projectRoot, 'test', 'protocol-hub.test.js')]);
    if (!fs.existsSync(path.join(releaseRoot, 'bin', 'russian-draughts-engine.js')))
        throw new Error(`Release engine is missing: ${releaseRoot}`);
    const config = writeConfig();
    console.error(`LiDraughts bridge: ${bridgeRoot}`);
    console.error(`Engine release: ${releaseRoot}`);
    console.error(`Config: ${config}`);
    console.error('Bot is starting. Stop it with Ctrl+C.');
    const child = spawn(python, [bot, '-v'], { cwd: bridgeRoot, stdio: 'inherit',
        env: { ...process.env, LIDRAUGHTS_BOT_TOKEN: token } });
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
    await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            if (signal === 'SIGINT' || code === 0 || code === null) resolve();
            else reject(new Error(`lidraughts-bot exited with code ${code}`));
        });
    });
}

if (require.main === module) main().catch(error => { console.error(error.stack || error); process.exitCode = 1; });
module.exports = { main };
