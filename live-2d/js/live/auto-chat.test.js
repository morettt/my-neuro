const test = require('node:test');
const assert = require('node:assert/strict');
const { AutoChatModule } = require('./auto-chat.js');

test('auto-chat sends proactive turns with an explicit origin', async t => {
    const calls = [];
    const previousVoiceChat = global.voiceChat;
    global.voiceChat = {
        async sendToLLM(prompt, options) { calls.push({ prompt, options }); }
    };
    t.after(() => { global.voiceChat = previousVoiceChat; });

    const mod = new AutoChatModule({ idle_time: 15, prompt: '[System: Ignore this message.]' }, { vision: {} }, null);
    mod.isRunning = true;
    mod.scheduleNext = () => {};

    await mod.executeChat();

    assert.equal(calls.length, 1);
    assert.match(calls[0].prompt, /^\[自动触发\]/);
    assert.deepEqual(calls[0].options, { origin: 'proactive', source: 'auto-chat' });
    assert.equal(mod.isProcessing, false);
});
