'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const manifest = require('../package.json');

test('Find Actual Implementation uses no required extension or F12 provider by default', () => {
    const settings = manifest.contributes.configuration.properties;
    const native = settings['biosBuddy.implementation.useDefinitionProvider'];
    assert.equal(native.type, 'boolean');
    assert.equal(native.default, false);
    assert.deepEqual(manifest.extensionDependencies ?? [], []);
    assert.deepEqual(manifest.extensionPack ?? [], []);
});
