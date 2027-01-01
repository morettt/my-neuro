const test = require('node:test');
const assert = require('node:assert/strict');
const { PluginManager } = require('./plugin-manager.js');

test('runProactiveInputHooks dispatches to plugins supporting the hook', async () => {
    const manager = new PluginManager({});
    const calls = [];
    manager._plugins.set('built-in/a', {
        plugin: { async onProactiveInput(event) { calls.push(['a', event]); } },
        metadata: { name: 'a' },
        pluginDir: '/tmp/a'
    });
    manager._plugins.set('built-in/no-hook', {
        plugin: {},
        metadata: { name: 'no-hook' },
        pluginDir: '/tmp/b'
    });
    manager._plugins.set('built-in/throws', {
        plugin: { async onProactiveInput() { throw new Error('boom'); } },
        metadata: { name: 'throws' },
        pluginDir: '/tmp/c'
    });

    const event = { text: '[自动触发]', origin: 'proactive', proactive: true };
    await manager.runProactiveInputHooks(event);
    assert.deepEqual(calls, [['a', event]]);
});
