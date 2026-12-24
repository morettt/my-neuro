const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ContextManager } = require('./ContextManager');

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });

function createSession(t, history = [], visible = []) {
    const lines = [];
    t.mock.method(fs, 'existsSync', () => true);
    t.mock.method(fs, 'appendFileSync', (file, data) => { lines.push(JSON.parse(data)); });
    const voiceChat = {
        messages: [{ role: 'system', content: 'prompt' }, ...visible],
        fullConversationHistory: history,
        enableContextLimit: true,
        maxContextMessages: 4
    };
    return { voiceChat, manager: new ContextManager(voiceChat), lines };
}

test('repeated messages are all saved, each of them once', t => {
    const old = [user('good morning'), assistant('hi')];
    const { voiceChat, manager, lines } = createSession(t, [...old]);
    const turns = [
        [user('good morning'), assistant('hi')],
        [user('ok'), assistant('sure')],
        [user('ok'), assistant('sure')]
    ];
    for (const turn of turns) {
        voiceChat.messages.push(...turn);
        manager.saveConversationHistory();
        manager.trimMessages();
        manager.saveConversationHistory();
    }
    assert.deepEqual(lines, turns.flat());
});

test('history loaded into the context is not written again', t => {
    const old = [user('ok'), assistant('sure')];
    const { voiceChat, manager, lines } = createSession(t, old, old);
    manager.saveConversationHistory();
    assert.deepEqual(lines, []);
    voiceChat.messages.push(user('ok'), assistant('sure'));
    manager.saveConversationHistory();
    assert.deepEqual(lines, [user('ok'), assistant('sure')]);
});

test('an incomplete tool round is saved once without its tool calls', t => {
    const { voiceChat, manager, lines } = createSession(t);
    const tool_calls = [{ id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } }];
    voiceChat.messages.push(user('go'), { ...assistant('wait'), tool_calls }, user('stop'), assistant('fine'));
    manager.saveConversationHistory();
    manager.saveConversationHistory();
    assert.deepEqual(lines, [user('go'), assistant('wait'), user('stop'), assistant('fine')]);
});
