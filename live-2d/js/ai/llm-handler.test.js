const test = require('node:test');
const assert = require('node:assert/strict');
const { LLMHandler } = require('./llm-handler.js');

function createFixture(t) {
    const calls = [];
    const previousPluginManager = global.pluginManager;
    const previousFetch = global.fetch;
    t.after(() => {
        global.pluginManager = previousPluginManager;
        global.fetch = previousFetch;
    });

    global.pluginManager = {
        getAllTools() { return []; },
        async runProactiveInputHooks(event) { calls.push(['proactive', event]); },
        async runLLMRequestHooks(request) { calls.push(['request', request]); },
        async runLLMResponseHooks(response) { calls.push(['response', response]); },
        async runTTSStartHooks() {}
    };
    global.fetch = async () => new Response(
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );

    const voiceChat = {
        messages: [{ role: 'system', content: '系统提示' }],
        enableContextLimit: false,
        config: {},
        async shouldTakeScreenshot() { return false; },
        async takeScreenshotBase64() { return ''; },
        saveConversationHistory() {},
        removeInjectedMemory() {},
        showSubtitle() {},
        hideSubtitle() {},
        asrProcessor: null,
        _autoScreenshotFlag: false
    };
    const ttsProcessor = {
        reset() {},
        addStreamingText() {},
        finalizeStreamingText() {},
        processTextToSpeech() {}
    };
    const config = {
        llm: { api_url: 'https://example.com/v1', api_key: 'k', model: 'm' },
        vision: {},
        ui: {},
        tts: {},
        context: {}
    };
    const send = LLMHandler.createEnhancedSendToLLM(voiceChat, ttsProcessor, false, config);
    return { calls, voiceChat, send };
}

test('proactive turns call proactive hooks and mark the response proactive_internal', async t => {
    const { calls, voiceChat, send } = createFixture(t);

    await send('[自动触发] 请主动说话', { origin: 'proactive', source: 'auto-chat' });

    assert.deepEqual(calls.map(([type]) => type), ['proactive', 'request', 'response']);
    const proactive = calls[0][1];
    assert.equal(proactive.origin, 'proactive');
    assert.equal(proactive.source, 'auto-chat');
    assert.equal(proactive.proactive, true);
    assert.equal(proactive.text, '[自动触发] 请主动说话');

    const request = calls[1][1];
    assert.equal(request.origin, 'proactive');
    assert.equal(request.proactive, true);

    const response = calls[2][1];
    assert.equal(response.origin, 'proactive');
    assert.equal(response.proactive, true);
    assert.equal(response.proactive_internal, true);
    assert.equal(response.userContent, undefined);
    assert.equal(response.text, '你好');

    assert.equal(voiceChat.messages.at(-1).role, 'assistant');
    assert.equal(voiceChat.messages.at(-1).content, '你好');
});

test('normal user turns keep proactive_internal false and skip proactive hooks', async t => {
    const { calls, send } = createFixture(t);

    await send('今天有点累');

    assert.deepEqual(calls.map(([type]) => type), ['request', 'response']);
    assert.equal(calls[0][1].proactive, false);
    assert.equal(calls[0][1].origin, 'user');
    assert.equal(calls[1][1].proactive_internal, false);
    assert.equal(calls[1][1].userContent, '今天有点累');
});
