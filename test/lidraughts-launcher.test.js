'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { renderConfig } = require('../tools/lidraughts-common.js');

test('LiDraughts launcher generates absolute engine paths without embedding a token', () => {
    const template = 'token: ""\ndir: "/ABSOLUTE/PATH/TO/dist/bin"\nwork: "/ABSOLUTE/PATH/TO/dist"\n';
    const rendered = renderConfig(template, '/tmp/project with spaces');
    assert.match(rendered, /dir: "\/tmp\/project with spaces\/dist\/bin"/);
    assert.match(rendered, /work: "\/tmp\/project with spaces\/dist"/);
    assert.equal(rendered.includes('ABSOLUTE/PATH'), false);
    assert.match(rendered, /token: ""/);
});
