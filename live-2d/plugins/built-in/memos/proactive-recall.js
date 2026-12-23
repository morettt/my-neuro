// proactive-recall.js - 主动回合的记忆检索与入库守卫
// 主动回合（auto-chat / mood-chat / 插件主动发言）没有主人输入文本，
// 需要从最近的真实对话构造检索查询，并且不能把主动提示词当作主人消息入库。
const { isProactiveOrigin } = require('../../../js/core/turn-origin.js');

const PROACTIVE_PROMPT_MARKERS = [
    '[自动触发]',
    '【主动对话】',
    '[System: Ignore this message',
    '[需要截图]'
];

function extractMessageText(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content
            .filter(item => item && item.type === 'text')
            .map(item => item.text || '')
            .join(' ');
    }
    return '';
}

function isProactivePromptText(text) {
    const value = String(text || '').trim();
    if (!value) return false;
    return PROACTIVE_PROMPT_MARKERS.some(marker => value.startsWith(marker));
}

/**
 * 用最近的真实对话构造主动回合的检索查询。
 * 过滤掉主动提示词和系统消息；没有可用对话时退回一个泛化查询。
 */
function buildProactiveQuery(messages, options = {}) {
    const maxMessages = options.maxMessages ?? 4;
    const maxChars = options.maxChars ?? 400;
    const fallback = options.fallback ?? '主人最近的近况、心情和经历';

    const list = Array.isArray(messages) ? messages : [];
    const proactiveIndices = new Set();

    // 标记主动提示词，以及紧随其后的 assistant 回复
    for (let i = 0; i < list.length; i++) {
        const msg = list[i];
        if (!msg || msg.role !== 'user') continue;
        if (!isProactivePromptText(extractMessageText(msg.content))) continue;
        proactiveIndices.add(i);
        const next = list[i + 1];
        if (next && next.role === 'assistant') proactiveIndices.add(i + 1);
    }

    // 从后向前取最近的真实对话
    const recent = [];
    for (let i = list.length - 1; i >= 0 && recent.length < maxMessages; i--) {
        if (proactiveIndices.has(i)) continue;
        const msg = list[i];
        if (!msg || !['user', 'assistant'].includes(msg.role)) continue;
        const text = extractMessageText(msg.content).trim();
        if (!text) continue;
        recent.unshift(text);
    }

    const query = recent.join('\n').slice(-maxChars).trim();
    return query || fallback;
}

/**
 * 判断 onLLMResponse 是否应该跳过自动入库。
 * 优先按回合来源判断。旧响应没有来源时，才用提示词前缀兜底。
 */
function shouldSkipAutoSave(response = {}, lastUserContent = '') {
    if (response.proactive_internal === true) return true;
    if (response.proactive === true) return true;
    if (isProactiveOrigin(response.origin)) return true;
    if (response.origin === 'user') return false;
    return isProactivePromptText(extractMessageText(lastUserContent));
}

module.exports = {
    PROACTIVE_PROMPT_MARKERS,
    extractMessageText,
    isProactivePromptText,
    buildProactiveQuery,
    shouldSkipAutoSave
};
