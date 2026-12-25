// turn-origin.js - 对话回合来源归一化
// 普通输入（语音/文本）为 user；自动对话、心情对话、插件主动发送等为 proactive。
// 主动回合需要检索记忆，但不能把主动提示词当作主人输入写入记忆库。

const PROACTIVE_ORIGINS = new Set(['proactive', 'auto', 'mood']);

function isProactiveOrigin(origin) {
    return PROACTIVE_ORIGINS.has(String(origin || '').trim().toLowerCase());
}

/**
 * 归一化 sendToLLM 的第二个参数。
 * 支持 sendToLLM(prompt, { origin: 'proactive' }) 与 sendToLLM(prompt, { proactive: true })
 * @param {object} [options]
 * @returns {{ origin: string, proactive: boolean, source: string, metadata: object }}
 */
function normalizeTurnOptions(options) {
    const opts = (options && typeof options === 'object') ? options : {};
    const rawOrigin = typeof opts.origin === 'string' ? opts.origin.trim().toLowerCase() : '';
    const origin = rawOrigin || (opts.proactive === true ? 'proactive' : 'user');
    return {
        origin,
        proactive: opts.proactive === true || isProactiveOrigin(origin),
        source: typeof opts.source === 'string' ? opts.source : '',
        metadata: (opts.metadata && typeof opts.metadata === 'object') ? opts.metadata : {}
    };
}

module.exports = {
    PROACTIVE_ORIGINS,
    isProactiveOrigin,
    normalizeTurnOptions
};
