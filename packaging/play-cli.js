#!/usr/bin/env node
'use strict';

require('../play-cli.js').main().catch(error => {
    console.error(error.stack || error);
    process.exitCode = 1;
});
