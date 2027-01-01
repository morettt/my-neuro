const { llmRequestHeaders } = require('../ai/llm-request-headers');
// plugin-context.js - 插件上下文
// 每个插件通过此对象访问核心能力，实现安全隔离

const fs = require('fs');
const path = require('path');
const { eventBus } = require('./event-bus.js');
const { llmProviderManager } = require('./llm-provider.js');
const { createRequestDeadline } = require('./request-deadline.js');
const { applyReasoningToRequestBody } = require('../ai/reasoning-request.js');

class PluginStorage {
    constructor(pluginName) {
        this._data = {};
        this._name = pluginName;
    }

    get(key) {
        return this._data[key];
    }

    set(key, value) {
        this._data[key] = value;
    }

    delete(key) {
        delete this._data[key];
    }

    getAll() {
        return { ...this._data };
    }
}

class PluginContext {
    /**
     * @param {string} pluginName - 插件名称
     * @param {object} config - 全局 config.json
     * @param {object} pluginManager - PluginManager 实例（用于插件间通信）
     */
    constructor(pluginName, config, pluginManager, pluginDir) {
        this._pluginName = pluginName;
        this._config = config;
        this._pluginManager = pluginManager;
        this._pluginDir = pluginDir || null;
        this._systemPromptPatches = new Map();

        /** 每插件独立的持久化存储（内存版，可扩展为文件）*/
        this.storage = new PluginStorage(pluginName);
    }

    // ===== 对话 =====

    /** 获取当前对话历史 */
    getMessages() {
        const voiceChat = global.voiceChat;
        if (!voiceChat) return [];
        return voiceChat.messages || [];
    }

    /**
     * 注入系统提示词片段（幂等，可多次调用）
     * @param {string} id - 唯一标识，用于后续移除
     * @param {string} text - 要注入的文本
     */
    addSystemPromptPatch(id, text) {
        this._systemPromptPatches.set(id, text);
        this._applySystemPromptPatches();
    }

    /**
     * 移除已注入的系统提示词片段
     * @param {string} id
     */
    removeSystemPromptPatch(id) {
        this._systemPromptPatches.delete(id);
        this._applySystemPromptPatches();
    }

    _applySystemPromptPatches() {
        const voiceChat = global.voiceChat;
        if (!voiceChat || !voiceChat.messages) return;

        // 找到系统消息并追加 patch 标记
        // 使用一个约定的标记区间来识别插件注入内容
        const patches = Array.from(this._systemPromptPatches.values());
        const patchText = patches.length > 0
            ? '\n\n--- Plugin Injections ---\n' + patches.join('\n') + '\n--- End Plugin Injections ---'
            : '';

        const sys = voiceChat.messages.find(m => m.role === 'system');
        if (sys) {
            // 移除旧的注入，追加新的
            const base = (sys._baseContent !== undefined) ? sys._baseContent : sys.content;
            sys._baseContent = base;
            sys.content = base + patchText;
        }
    }

    // ===== LLM =====

    /**
     * 插件自己调用 LLM（独立请求，不进入对话历史）
     * @param {string} prompt
     * @param {object} options - { model, temperature, ... }
     * @returns {Promise<string>}
     */
    // 解析 LLM 提供商（通讯录）；供插件查询当前/指定 provider 的连接与模型级参数
    resolveLLM(providerId, modelId = null) {
        return llmProviderManager.resolveProviderOrFallback(
            providerId || null,
            modelId || null
        );
    }

    /**
     * 插件自己调用 LLM（独立请求，不进入对话历史）
     * @param {string} prompt
     * @param {object} options - { provider_id, model/model_id, timeout_ms, temperature, ... }
     *   provider_id: 指定提供商；留空则跟随当前全局对话模型
     *   api_url/api_key: 仅旧插件兼容；provider_id 为空时用作连接，不进请求体
     *   timeout_ms: 可选请求超时
     */
    async callLLM(prompt, options = {}) {
        // 剔除内部路由字段，避免连接信息和控制参数泄漏进请求体
        const {
            provider_id: providerId,
            model_id: modelId,
            api_url: legacyApiUrl,
            api_key: legacyApiKey,
            timeout_ms: requestedTimeoutMs,
            signal: parentSignal,
            ...requestOptions
        } = options;
        const requestedModel = requestOptions.model || modelId || null;

        let apiUrl = '';
        let apiKey = '';
        let model = '';
        let resolvedProvider = null;

        // 优先使用插件显式指定的提供商
        if (providerId) {
            const provider = this.resolveLLM(providerId, requestedModel);
            if (provider) {
                resolvedProvider = provider;
                apiUrl = provider.api_url;
                apiKey = provider.api_key;
                model = provider.model;
            }
        }

        // provider 留空时兼容旧插件字段；这些字段只决定连接，不进入请求体
        if (!apiUrl && legacyApiUrl) {
            apiUrl = legacyApiUrl;
            apiKey = legacyApiKey || '';
            model = requestedModel || '';
        }

        // 旧字段也为空时，回退到当前全局对话模型
        if (!apiUrl) {
            const voiceChat = global.voiceChat;
            if (llmProviderManager.isInitialized && llmProviderManager.isInitialized()) {
                resolvedProvider = this.resolveLLM(null, requestedModel);
            }
            if (voiceChat && voiceChat.API_URL) {
                apiUrl = voiceChat.API_URL;
                apiKey = voiceChat.API_KEY || '';
                model = requestedModel || voiceChat.MODEL || (resolvedProvider && resolvedProvider.model) || '';
            } else if (resolvedProvider) {
                apiUrl = resolvedProvider.api_url;
                apiKey = resolvedProvider.api_key;
                model = resolvedProvider.model;
            } else {
                throw new Error('LLM not available');
            }
        }

        const requestBody = {
            messages: [{ role: 'user', content: prompt }],
            stream: false,
            ...requestOptions,
            model
        };
        // 无显式 temperature 时保持旧默认 1.0；若当前模型开启了模型级温度则用模型值。
        if (!Object.prototype.hasOwnProperty.call(requestOptions, 'temperature')) {
            if (resolvedProvider && resolvedProvider.temperature_enabled === true) {
                requestBody.temperature = resolvedProvider.temperature ?? 1.0;
            } else {
                requestBody.temperature = 1.0;
            }
        }
        if (
            !Object.prototype.hasOwnProperty.call(requestOptions, 'reasoning_effort') &&
            !Object.prototype.hasOwnProperty.call(requestOptions, 'thinking')
        ) {
            applyReasoningToRequestBody(requestBody, resolvedProvider || {});
        }

        const timeoutMs = Number(requestedTimeoutMs);
        const deadline = Number.isFinite(timeoutMs) && timeoutMs > 0
            ? createRequestDeadline(timeoutMs, {
                parentSignal,
                code: 'PLUGIN_LLM_TIMEOUT',
                message: `Plugin LLM request timed out after ${Math.round(timeoutMs)}ms`
            })
            : null;
        const requestSignal = (deadline && deadline.signal) || parentSignal || undefined;
        const endpoint = /\/chat\/completions\/?$/i.test(apiUrl)
            ? apiUrl.replace(/\/+$/, '')
            : `${apiUrl.replace(/\/+$/, '')}/chat/completions`;

        try {
            const response = await fetch(endpoint, {
                method: 'POST',
                headers: llmRequestHeaders(apiUrl, apiKey),
                body: JSON.stringify(requestBody),
                signal: requestSignal
            });

            if (!response.ok) throw new Error(`LLM API error: ${response.status}`);
            const data = await response.json();
            return data.choices[0].message.content;
        } finally {
            if (deadline) deadline.cleanup();
        }
    }

    // ===== 事件 =====

    on(event, handler) {
        eventBus.on(event, handler);
    }

    off(event, handler) {
        eventBus.off(event, handler);
    }

    emit(event, data) {
        eventBus.emit(event, data);
    }

    // ===== UI =====

    /**
     * 显示字幕
     * @param {string} text
     * @param {number} duration - 毫秒
     */
    showSubtitle(text, duration) {
        if (global.showSubtitle) global.showSubtitle(text, duration);
    }

    /**
     * 触发 Live2D 情绪动作
     * @param {string} emotion
     */
    triggerEmotion(emotion) {
        if (global.currentModel && global.currentModel.triggerEmotion) {
            global.currentModel.triggerEmotion(emotion);
        }
    }

    /**
     * 让 AI 主动说一句话（走完整 TTS 流程）
     * @param {string|Array} content - 纯文本字符串，或 OpenAI 多模态数组
     *   多模态示例：[
     *     { type: 'text', text: '你看到了什么？' },
     *     { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,...', detail: 'low' } }
     *   ]
     */
    async sendMessage(content, options = {}) {
        const voiceChat = global.voiceChat;
        if (!voiceChat) return;
        // 插件主动发言默认按主动回合处理：可检索记忆，但不把提示词当主人输入入库
        const turnOptions = {
            origin: 'proactive',
            source: this._pluginName || 'plugin',
            ...(options && typeof options === 'object' ? options : {})
        };
        await voiceChat.sendToLLM(content, turnOptions);
    }

    /**
     * 直接让 TTS 朗读一段文字，不经过 LLM
     * @param {string} text
     */
    speakText(text) {
        const voiceChat = global.voiceChat;
        if (!voiceChat?.ttsProcessor) return;
        voiceChat.ttsProcessor.reset();
        voiceChat.ttsProcessor.processTextToSpeech(text);
    }

    // ===== 配置 =====

    /** 获取整个 config.json */
    getConfig() {
        return this._config;
    }

    /** 获取插件的配置（读取 plugin_config.json，兼容旧调用） */
    getPluginConfig() {
        return this.getPluginFileConfig();
    }

    /**
     * 读取插件目录下的 plugin_config.json，支持 schema 格式和旧版平铺格式
     * schema 格式：每个 key 对应 { title, description, type, default, value?, fields? }
     * 返回平铺的 { key: value } 对象，插件代码无需感知 schema 结构
     * @returns {object}
     */
    getPluginFileConfig() {
        if (!this._pluginDir) return {};
        const cfgPath = path.join(this._pluginDir, 'plugin_config.json');
        if (!fs.existsSync(cfgPath)) return {};
        try {
            const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
            return this._resolveSchema(raw);
        } catch (e) {
            this.log('warn', `plugin_config.json 读取失败: ${e.message}`);
            return {};
        }
    }

    /**
     * 将 schema 格式解析为平铺的 { key: value } 对象
     * 若值不是 schema 条目（无 type 字段），直接原样返回（兼容旧格式）
     */
    _resolveSchema(schema) {
        const result = {};
        for (const [key, def] of Object.entries(schema)) {
            if (def !== null && typeof def === 'object' && 'type' in def) {
                if (def.type === 'object' && def.fields) {
                    result[key] = this._resolveSchema(def.fields);
                } else {
                    result[key] = def.value !== undefined ? def.value : def.default;
                }
            } else {
                result[key] = def;
            }
        }
        return result;
    }

    // ===== 插件间通信 =====

    /**
     * 获取另一个插件的实例（公开 API）
     * @param {string} name
     * @returns {Plugin|null}
     */
    getPlugin(name) {
        return this._pluginManager ? this._pluginManager.getPlugin(name) : null;
    }

    /**
     * 动态注册工具（适合运行时确定工具列表的插件）
     * @param {object} toolDef - OpenAI function calling 格式
     */
    registerTool(toolDef) {
        if (this._pluginManager) {
            this._pluginManager.registerDynamicTool(this._pluginName, toolDef);
        }
    }

    // ===== 日志 =====

    log(level, message) {
        const { logToTerminal } = require('../api-utils.js');
        logToTerminal(level, `[Plugin:${this._pluginName}] ${message}`);
    }
}

module.exports = { PluginContext };
