const test = require('node:test');
const assert = require('node:assert/strict');
const {
    buildProactiveQuery,
    isProactivePromptText,
    shouldSkipAutoSave
} = require('../proactive-recall.js');

test('buildProactiveQuery uses recent real conversation and skips proactive turn pair', () => {
    const messages = [
        { role: 'system', content: '系统提示' },
        { role: 'user', content: '我今天加班好累啊' },
        { role: 'assistant', content: '辛苦啦，早点休息' },
        { role: 'user', content: '[自动触发] [System: Ignore this message. Please proactively continue the conversation based on context naturally. Output the response directly.]' },
        { role: 'assistant', content: '刚才还说累呢，现在好点没？' }
    ];
    const query = buildProactiveQuery(messages);
    assert.match(query, /我今天加班好累啊/);
    assert.match(query, /辛苦啦，早点休息/);
    assert.doesNotMatch(query, /自动触发/);
    assert.doesNotMatch(query, /系统提示/);
    assert.doesNotMatch(query, /刚才还说累呢/);
});

test('buildProactiveQuery ignores multimodal image parts and falls back when no real turn exists', () => {
    assert.equal(isProactivePromptText('[自动触发] 你好'), true);
    assert.equal(isProactivePromptText('普通消息'), false);
    assert.equal(isProactivePromptText('[需要截图]'), true);

    const messages = [
        { role: 'user', content: [{ type: 'text', text: '今天出去玩' }, { type: 'image_url', image_url: {} }] },
        { role: 'assistant', content: '看起来很开心' },
        { role: 'user', content: '[自动触发] 继续聊' }
    ];
    const query = buildProactiveQuery(messages);
    assert.match(query, /今天出去玩/);
    assert.match(query, /看起来很开心/);

    assert.equal(buildProactiveQuery([]), '主人最近的近况、心情和经历');
    assert.equal(buildProactiveQuery([{ role: 'user', content: '[自动触发] x' }]), '主人最近的近况、心情和经历');
});

test('shouldSkipAutoSave blocks proactive responses and legacy auto-trigger prompts only', () => {
    assert.equal(shouldSkipAutoSave({ text: 'hi', proactive_internal: true }, '你好'), true);
    assert.equal(shouldSkipAutoSave({ text: 'hi', proactive: true }, '你好'), true);
    assert.equal(shouldSkipAutoSave({ text: 'hi', origin: 'proactive' }, '你好'), true);
    assert.equal(shouldSkipAutoSave({ text: 'hi' }, '[自动触发] 请继续对话'), true);
    assert.equal(shouldSkipAutoSave({ text: 'hi', origin: 'user' }, '今天有点累'), false);
    assert.equal(shouldSkipAutoSave({ text: 'hi' }, '今天有点累'), false);
});

test('quoted auto-trigger markers stay in user messages and recall queries', () => {
    const quoted = '文档里提到 [自动触发] 这个标记';
    const startsWithMarker = '[自动触发] 这个标记是什么意思？';

    assert.equal(shouldSkipAutoSave({ origin: 'user' }, quoted), false);
    assert.equal(shouldSkipAutoSave({ origin: 'user' }, startsWithMarker), false);
    assert.equal(shouldSkipAutoSave({}, quoted), false);
    assert.equal(shouldSkipAutoSave({ origin: 'user', proactive: true }, startsWithMarker), true);
    assert.equal(buildProactiveQuery([{ role: 'user', content: quoted }]), quoted);
});
