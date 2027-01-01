const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeTurnOptions, isProactiveOrigin } = require('./turn-origin.js');

test('turn options default to user input and preserve source/metadata', () => {
    assert.deepEqual(normalizeTurnOptions(), {
        origin: 'user',
        proactive: false,
        source: '',
        metadata: {}
    });
    assert.deepEqual(normalizeTurnOptions({ origin: 'text', source: 'test' }), {
        origin: 'text',
        proactive: false,
        source: 'test',
        metadata: {}
    });
});

test('proactive flags normalize aliases and enforce proactive boolean', () => {
    assert.equal(normalizeTurnOptions({ origin: 'proactive' }).proactive, true);
    assert.equal(normalizeTurnOptions({ origin: 'auto' }).proactive, true);
    assert.equal(normalizeTurnOptions({ origin: 'mood' }).proactive, true);
    assert.equal(normalizeTurnOptions({ proactive: true }).origin, 'proactive');
    assert.equal(normalizeTurnOptions({ origin: 'PROACTIVE' }).origin, 'proactive');
    assert.equal(isProactiveOrigin('proactive'), true);
    assert.equal(isProactiveOrigin('auto-chat'), false);
    assert.equal(isProactiveOrigin('voice'), false);
});
