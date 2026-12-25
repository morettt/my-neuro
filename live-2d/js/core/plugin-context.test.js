const test = require('node:test');
const assert = require('node:assert/strict');
const { PluginContext } = require('./plugin-context.js');

test('context.sendMessage marks plugin-initiated turns as proactive', async t => {
    const calls = [];
    const previousVoiceChat = global.voiceChat;
    global.voiceChat = {
        async sendToLLM(content, options) { calls.push({ content, options }); }
    };
    t.after(() => { global.voiceChat = previousVoiceChat; });

    const context = new PluginContext('community/dawn-dusk-line', {}, null, null);
    await context.sendMessage('（该说早安了）');

    assert.deepEqual(calls, [{
        content: '（该说早安了）',
        options: { origin: 'proactive', source: 'community/dawn-dusk-line' }
    }]);
});
