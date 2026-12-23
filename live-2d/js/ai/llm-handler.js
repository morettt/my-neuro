// llm-handler.js - LLM处理逻辑模块
const { logToTerminal, logToolAction, getMergedToolsList } = require('../api-utils.js');
const { eventBus } = require('../core/event-bus.js');
const { Events } = require('../core/events.js');
const { appState } = require('../core/app-state.js');
const { LLMClient } = require('./llm-client.js');
const { toolExecutor } = require('./tool-executor.js');
const { getAvatarMotionMode } = require('../avatar/motion-mode.js');
const { motionDirector, isChoreographyConfigEnabled } = require('./motion-director.js');
const { llmProviderManager } = require('../core/llm-provider.js');
// turn-origin 仅用于被动/主动回合归一化；缺失时退回普通用户回合，兼容只注入最小依赖的测试沙箱
let normalizeTurnOptions;
try {
    ({ normalizeTurnOptions } = require('../core/turn-origin.js'));
} catch (_) {
    normalizeTurnOptions = (options) => {
        const opts = (options && typeof options === 'object') ? options : {};
        return {
            origin: typeof opts.origin === 'string' && opts.origin.trim() ? opts.origin.trim().toLowerCase() : 'user',
            proactive: opts.proactive === true,
            source: typeof opts.source === 'string' ? opts.source : '',
            metadata: (opts.metadata && typeof opts.metadata === 'object') ? opts.metadata : {}
        };
    };
}
const fs = require('fs');
const path = require('path');

function saveScreenshotForHistory(base64Image) {
    const recordsDir = path.join(__dirname, '..', '..', '..', 'AI记录室');
    const screenshotDir = path.join(recordsDir, '对话截图');
    fs.mkdirSync(screenshotDir, { recursive: true });
    const filename = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}.jpg`;
    fs.writeFileSync(path.join(screenshotDir, filename), Buffer.from(base64Image, 'base64'));
    return `对话截图/${filename}`;
}

/**
 * 过滤模型思考内容，与 LLMClient._filterThinkingContent 保持一致
 * 作为 TTS/字幕前的二次安全过滤
 */
function filterThinkingContent(text) {
    if (!text) return text;
    let filtered = text;
    filtered = filtered.replace(/<think>[\s\S]*?<\/think>/gi, '');
    filtered = filtered.replace(/<thinking>[\s\S]*?<\/thinking>/gi, '');
    if (/^思考\s*\n/.test(filtered)) return '';
    if (/^Thinking\s*\n/i.test(filtered)) return '';
    return filtered.trim();
}

// 编舞会关闭流式 TTS 改走整段播放。动作模式选了 AI 编舞时开启；
// 仓库里曾经把 enabled 默认写成 false，WebUI 又没有独立开关，所以不能再要求 enabled === true。
function describeChoreographySkip(config = {}) {
    if (config?.tts?.enabled === false) return 'tts-disabled';
    if (config?.ui?.text_only_mode === true) return 'text-only';
    if (!isChoreographyConfigEnabled(config)) return 'legacy-or-paths-disabled';
    if (!global.paramDirector) return 'no-param-director';
    return null;
}

function shouldRunMotionChoreography(config = {}) {
    return describeChoreographySkip(config) == null;
}

class LLMHandler {
    // 创建增强的sendToLLM方法
    static createEnhancedSendToLLM(voiceChat, ttsProcessor, asrEnabled, config) {
        const retryCfg = (config.llm && config.llm.retry) || {};

        // 创建LLM客户端实例：优先走 provider 注册表（通讯录），旧式 config.llm 三格仅作回退
        const resolvedLlmProvider = llmProviderManager.resolveProviderOrFallback(
            (config.llm && config.llm.provider_id) || null,
            (config.llm && config.llm.model_id) || null
        );
        const llmClient = resolvedLlmProvider
            ? LLMClient.fromProviderConfig(resolvedLlmProvider, retryCfg)
            : new LLMClient(config);
        if (resolvedLlmProvider) {
            logToTerminal('info', `✅ 对话模型: ${resolvedLlmProvider.model}（提供商: ${resolvedLlmProvider.name || resolvedLlmProvider.id}）`);
        }

        // 保底模型：主模型失败/空回复时再试一次；与主模型相同则跳过
        const fallbackProviderId = retryCfg.fallback_provider_id || (retryCfg.fallback && retryCfg.fallback.provider_id) || null;
        const fallbackModelId = retryCfg.fallback_model_id || (retryCfg.fallback && retryCfg.fallback.model_id) || null;
        let fallbackClient = null;
        if (fallbackProviderId || fallbackModelId) {
            const resolvedFallbackProvider = llmProviderManager.resolveProviderOrFallback(
                fallbackProviderId || (config.llm && config.llm.provider_id) || null,
                fallbackModelId || null
            );
            const sameAsPrimary = resolvedFallbackProvider && resolvedLlmProvider &&
                resolvedFallbackProvider.api_url === resolvedLlmProvider.api_url &&
                resolvedFallbackProvider.model === resolvedLlmProvider.model;
            if (resolvedFallbackProvider && !sameAsPrimary) {
                fallbackClient = LLMClient.fromProviderConfig(resolvedFallbackProvider, retryCfg);
                logToTerminal('info', `✅ 保底模型: ${resolvedFallbackProvider.model}（提供商: ${resolvedFallbackProvider.name || resolvedFallbackProvider.id}）`);
            } else if (sameAsPrimary) {
                logToTerminal('warn', '⚠️ 保底模型与主模型相同，已跳过保底模型配置');
            }
        }
        // 暴露给返回的闭包使用（主模型完全失败时的最后一道兜底）
        const getFallbackClient = () => fallbackClient;

        // 创建视觉模型客户端（如果启用）
        let visionClient = null;
        if (config.vision && config.vision.use_vision_model) {
            // 优先走通讯录：vision.provider_id + vision.model_id
            const resolvedVisionProvider = config.vision.provider_id
                ? llmProviderManager.resolveProviderOrFallback(config.vision.provider_id, config.vision.model_id || null)
                : null;
            if (resolvedVisionProvider) {
                visionClient = LLMClient.fromProviderConfig(resolvedVisionProvider, retryCfg);
                console.log('✅ 视觉模型已启用:', resolvedVisionProvider.model);
                logToTerminal('info', `✅ 视觉模型已启用: ${resolvedVisionProvider.model}（提供商: ${resolvedVisionProvider.name || resolvedVisionProvider.id}）`);
            } else if (config.vision.vision_model) {
                // 回退：旧式 vision.vision_model 三格
                const visionConfig = {
                    llm: {
                        api_key: config.vision.vision_model.api_key,
                        api_url: config.vision.vision_model.api_url,
                        model: config.vision.vision_model.model
                    }
                };
                visionClient = new LLMClient(visionConfig);
                console.log('✅ 视觉模型已启用:', config.vision.vision_model.model);
                logToTerminal('info', `✅ 视觉模型已启用: ${config.vision.vision_model.model}`);
            }
        }

        // 辅助函数：清理消息中的所有图片内容
        const removeImagesFromMessages = (messages) => {
            return messages.map(msg => {
                if (msg.role === 'user' && Array.isArray(msg.content)) {
                    // 提取所有文本内容
                    const textItems = msg.content.filter(item => item.type === 'text');
                    if (textItems.length > 0) {
                        return {
                            ...msg,
                            content: textItems.map(item => item.text).join(' ')
                        };
                    } else {
                        return {
                            ...msg,
                            content: '(图片内容)'
                        };
                    }
                }
                return msg;
            });
        };

        return async function(prompt, turnOptions) {
            let hasRetriedWithoutImage = false; // 标志：是否已经重试过（避免无限循环）
            let isFirstAttempt = true; // 标志：是否是第一次尝试
            const turn = normalizeTurnOptions(turnOptions);
            const shouldRunChoreography = shouldRunMotionChoreography(config);
            const choreographyUserMessage = Array.isArray(prompt)
                ? prompt
                    .filter(item => item && item.type === 'text')
                    .map(item => item.text || '')
                    .join(' ')
                : prompt;

            // 主动回合（自动对话 / 心情对话 / 插件主动发言）在发送前先让插件检索记忆。
            // 主动提示词本身没有检索价值，memos 等插件会用最近真实对话构造查询。
            if (turn.proactive && typeof global.pluginManager?.runProactiveInputHooks === 'function') {
                await global.pluginManager.runProactiveInputHooks({
                    text: choreographyUserMessage,
                    origin: turn.origin,
                    source: turn.source,
                    metadata: turn.metadata,
                    proactive: true
                }).catch(() => {});
            }

            // 新一轮输入必须终止上一轮尚未完成的编舞请求和时间线。
            motionDirector.cancel('new-turn');
            try {
                global.paramDirector?.cancel?.();
            } catch (_) {}

            // 🔥 外层重试循环：用于处理视觉不支持错误
            while (true) {
                try {
                    // 发送用户输入开始事件（仅第一次）
                    if (isFirstAttempt) {
                        eventBus.emit(Events.USER_INPUT_START);
                    }

                // 检查是否正在播放TTS，如果是则先中断（仅第一次）
                if (isFirstAttempt && appState.isPlayingTTS()) {
                    console.log('检测到TTS正在播放，执行打断操作');
                    logToTerminal('info', '检测到TTS正在播放，执行打断操作');

                    // 发送中断信号
                    if (ttsProcessor) {
                        ttsProcessor.interrupt();
                    }

                    // 隐藏字幕
                    if (global.hideSubtitle) {
                        global.hideSubtitle();
                    }

                    // 等待短暂时间确保中断完成
                    await new Promise(resolve => setTimeout(resolve, 100));
                }

                // global.isProcessingUserInput 已通过事件自动管理，无需手动设置

                // 只在第一次尝试时添加用户消息
                if (isFirstAttempt) {
                    voiceChat.messages.push({ 'role': 'user', 'content': prompt });

                    if (voiceChat.enableContextLimit) {
                        voiceChat.trimMessages();
                    }
                }

                // 检查是否需要截图（只在第一次尝试且未重试过时）
                // prompt 可能是 string 或多模态数组，取文本部分用于截图判断
                const promptText = Array.isArray(prompt)
                    ? (prompt.find(p => p.type === 'text')?.text ?? '')
                    : prompt;
                let screenshotBase64 = null;
                if (isFirstAttempt && !hasRetriedWithoutImage) {
                    const needScreenshot = await voiceChat.shouldTakeScreenshot(promptText);

                    if (needScreenshot) {
                        try {
                            console.log("需要截图");
                            logToTerminal('info', "需要截图");
                            screenshotBase64 = await voiceChat.takeScreenshotBase64();
                            const lastUserMessage = [...voiceChat.messages].reverse().find(message => message.role === 'user');
                            if (lastUserMessage) {
                                const screenshotPath = saveScreenshotForHistory(screenshotBase64);
                                lastUserMessage.attachments = [
                                    ...(Array.isArray(lastUserMessage.attachments) ? lastUserMessage.attachments : []),
                                    { type: 'image', path: screenshotPath }
                                ];
                            }
                        } catch (error) {
                            console.error("截图处理失败:", error);
                            logToTerminal('error', `截图处理失败: ${error.message}`);
                            throw new Error("截图功能出错，无法处理视觉内容");
                        }
                    }
                }

                // 标记不再是第一次尝试
                isFirstAttempt = false;

                // 合并本地Function Call工具和MCP工具
                let allTools = getMergedToolsList();

                // 模型不支持图片时，过滤掉截图相关工具，避免 AI 调用后又触发多模态错误
                if (hasRetriedWithoutImage) {
                    const screenshotKeywords = ['screenshot', 'take_screenshot', '截图', 'screen_capture'];
                    const before = allTools.length;
                    allTools = allTools.filter(tool => {
                        const name = (tool.function?.name || tool.name || '').toLowerCase();
                        return !screenshotKeywords.some(kw => name.includes(kw));
                    });
                    if (allTools.length < before) {
                        logToTerminal('info', `📷 当前模型不支持图片，已从工具列表中移除截图工具`);
                    }
                }

                // ===== 🔄 连续工具调用逻辑 =====
                // 支持AI连续多轮调用工具,直到完成完整任务链
                const maxIterations = 30; // 最大工具调用轮数,防止无限循环
                let iteration = 0;
                let finalResponseContent = null;
                let isStreamingToTTS = false; // 标记是否正在流式播放TTS
                let _streamBuf = '';
                let consecutiveEmptyResponses = 0; // 连续空响应计数

                // 🔥 清除之前的中断标志，开始新的对话流程
                appState.clearInterrupted();

                // 🔍 判断第一轮是否需要使用视觉模型（用户主动截图）
                const useVisionModelForFirstRound = visionClient && screenshotBase64;

                if (useVisionModelForFirstRound) {
                    console.log('📸 检测到用户截图且启用了独立视觉模型');
                    logToTerminal('info', '📸 使用独立视觉模型处理用户截图');
                }

                while (iteration < maxIterations) {
                    // 🔥 关键检查：在每轮循环开始时检查是否被打断
                    if (appState.isInterrupted()) {
                        console.log('⏸️ 检测到用户打断，立即停止工具调用链');
                        logToolAction('warn', '⏸️ 工具调用链被用户打断');

                        // 清除中断标志，为下次对话做准备
                        appState.clearInterrupted();

                        // 抛出特殊错误，让外层 catch 处理
                        throw new Error('USER_INTERRUPTED');
                    }
                    // 准备发送给API的消息列表
                    let messagesForAPI = JSON.parse(JSON.stringify(voiceChat.messages));
                    messagesForAPI.forEach(message => { delete message.attachments; });

                    // 模型不支持图片时，在最后一条用户消息后追加一条说明，让 AI 用自己的语气告知用户
                    if (hasRetriedWithoutImage && iteration === 0) {
                        messagesForAPI.push({ role: 'user', content: '（系统提示：当前模型不支持识图，请用你自己的语气告诉用户需要换成支持多模态视觉的模型才能使用截图功能）' });
                    }

                    // 如果是第一轮且需要截图,添加截图到最后一条用户消息
                    if (iteration === 0 && screenshotBase64) {
                        // 从后往前找最后一条用户消息
                        let lastUserMsgIndex = -1;
                        for (let i = messagesForAPI.length - 1; i >= 0; i--) {
                            if (messagesForAPI[i].role === 'user') {
                                lastUserMsgIndex = i;
                                break;
                            }
                        }

                        if (lastUserMsgIndex !== -1) {
                            console.log(`📸 将截图附加到消息索引 ${lastUserMsgIndex}，内容: ${promptText.substring(0, 50)}...`);
                            // prompt 若已是多模态数组则直接追加图片，否则包装成数组
                            const existingContent = Array.isArray(prompt)
                                ? prompt
                                : [{ 'type': 'text', 'text': prompt }];
                            messagesForAPI[lastUserMsgIndex] = {
                                'role': 'user',
                                'content': [
                                    ...existingContent,
                                    { 'type': 'image_url', 'image_url': { 'url': `data:image/jpeg;base64,${screenshotBase64}` } }
                                ]
                            };
                        } else {
                            console.error('⚠️ 未找到用户消息，无法附加截图');
                        }
                    }

                    // 触发插件 onLLMRequest 钩子（插件可修改 messages）
                    if (global.pluginManager) {
                        await global.pluginManager.runLLMRequestHooks({
                            messages: messagesForAPI,
                            tools: allTools,
                            origin: turn.origin,
                            proactive: turn.proactive,
                            source: turn.source
                        }).catch(() => {});
                    }

                    // 使用统一的LLM客户端
                    // 🔍 如果是第一轮且有用户截图且启用了视觉模型，使用视觉模型客户端
                    let result;
                    if (iteration === 0 && useVisionModelForFirstRound) {
                        console.log('🎨 使用视觉模型进行图像理解...');
                        logToTerminal('info', '🎨 调用视觉模型API进行图像分析');
                        // 视觉模型不传工具列表，纯粹用于图像理解，走流式降低延迟
                        _streamBuf = '';
                        ttsProcessor.reset();
                        result = await visionClient.chatCompletion(messagesForAPI, null, true, (text) => {
                            isStreamingToTTS = true;
                            ttsProcessor.addStreamingText(text);
                        });
                    } else {
                        // 🔥 如果没有启用独立视觉模型，但有截图，说明主模型需要支持视觉
                        // 只有在没有截图的情况下才清理图片
                        if (!screenshotBase64 || iteration > 0) {
                            // 不是第一轮或没有截图，清理历史消息中的图片（节省token）
                            console.log('🧹 清理messagesForAPI中的历史图片');
                            messagesForAPI.forEach(msg => {
                                if (msg.role === 'user' && Array.isArray(msg.content)) {
                                    const hasImage = msg.content.some(item => item.type === 'image_url');
                                    if (hasImage) {
                                        const textItems = msg.content.filter(item => item.type === 'text');
                                        msg.content = textItems.length > 0 ? textItems.map(item => item.text).join(' ') : '(图片内容)';
                                        console.log('  ✂️ 清理了一条包含图片的消息');
                                    }
                                }
                            });
                        } else {
                            console.log('📸 主模型将处理截图（需要主模型支持视觉）');
                        }

                        // 🔥 正常使用主模型 - 使用流式响应（提升响应速度）
                        _streamBuf = '';
                        if (iteration === 0) ttsProcessor.reset();
                        result = await llmClient.chatCompletion(messagesForAPI, allTools, true, (text) => {
                            if (iteration > 0) return;
                            isStreamingToTTS = true;
                            ttsProcessor.addStreamingText(text);
                        });
                    }

                    // 检查是否有工具调用
                    if (result.tool_calls && result.tool_calls.length > 0) {
                        iteration++;
                        console.log(`\n===== 🔧 第 ${iteration} 轮工具调用 =====`);

                        // 格式化工具调用信息
                        const formatToolCalls = (toolCalls) => {
                            return toolCalls.map(call => {
                                const toolName = call.function.name.split('→')[0].trim(); // 去掉描述部分
                                let args = '';
                                try {
                                    const argsObj = JSON.parse(call.function.arguments);
                                    args = Object.values(argsObj).join(', ');
                                } catch (e) {
                                    args = call.function.arguments;
                                }
                                return `AI调用了：${toolName} 工具 输入参数：${args}`;
                            }).join('\n');
                        };

                        logToolAction('info', formatToolCalls(result.tool_calls));

                        // 🎙️ 如果AI在调用工具前说了话,必须等播放完才继续
                        // 🔥 二次安全过滤：跳过模型思考内容（Gemini 等模型可能在 content 中输出思考过程）
                        const filteredIntermediateContent = filterThinkingContent(result.content);
                        if (filteredIntermediateContent && filteredIntermediateContent.trim()) {
                            console.log(`💬 AI中间过程: ${filteredIntermediateContent}`);
                            logToTerminal('info', `💬 AI中间过程: ${filteredIntermediateContent}`);

                            // 🔥 中间过程播放TTS（工具调用的中间内容）
                            if (iteration === 0) {
                                // 第一轮才reset
                                ttsProcessor.reset();
                            }
                            ttsProcessor.processTextToSpeech(filteredIntermediateContent);

                            // 等待TTS_END或TTS_INTERRUPTED事件触发
                            await new Promise(resolve => {
                                const onTTSEnd = () => {
                                    eventBus.off(Events.TTS_END, onTTSEnd);
                                    eventBus.off(Events.TTS_INTERRUPTED, onTTSInterrupted);
                                    console.log('✅ TTS播放完成,继续执行工具');
                                    setTimeout(resolve, 300);
                                };
                                const onTTSInterrupted = () => {
                                    eventBus.off(Events.TTS_END, onTTSEnd);
                                    eventBus.off(Events.TTS_INTERRUPTED, onTTSInterrupted);
                                    console.log('⏸️ TTS被打断,立即停止');
                                    resolve(); // 立即resolve,让代码继续执行到中断检查点
                                };
                                eventBus.on(Events.TTS_END, onTTSEnd);
                                eventBus.on(Events.TTS_INTERRUPTED, onTTSInterrupted);
                            });
                        }

                        // 🔥 在执行工具前检查是否已被打断
                        if (appState.isInterrupted()) {
                            console.log('⏸️ 检测到打断，跳过工具执行');
                            logToolAction('warn', '⏸️ 工具调用被打断，停止执行');

                            // 🔥 关键修复：不添加带有 tool_calls 的 assistant 消息到历史
                            // 因为工具不会执行，添加了会导致下次 API 调用时缺少 tool 响应
                            console.log('⚠️ 工具调用被打断，不添加到消息历史');

                            appState.clearInterrupted();
                            throw new Error('USER_INTERRUPTED');
                        }

                        // 将AI的工具调用请求添加到消息历史
                        voiceChat.messages.push({
                            'role': 'assistant',
                            'content': result.content || null,
                            'tool_calls': result.tool_calls
                        });

                        // 使用统一的工具执行器
                        const toolResult = await toolExecutor.executeToolCalls(result.tool_calls);

                        // 🔥 工具执行后再次检查是否被打断
                        if (appState.isInterrupted()) {
                            console.log('⏸️ 工具执行完成后检测到打断，停止后续处理');
                            logToolAction('warn', '⏸️ 停止后续工具调用');

                            // 🔥 关键修复：移除刚才添加的 assistant 消息，因为对话被打断了
                            // 保持消息历史的完整性，避免下次 API 调用时出错
                            if (voiceChat.messages.length > 0 &&
                                voiceChat.messages[voiceChat.messages.length - 1].role === 'assistant' &&
                                voiceChat.messages[voiceChat.messages.length - 1].tool_calls) {
                                console.log('🧹 移除被打断的 assistant 工具调用消息');
                                voiceChat.messages.pop();
                            }

                            appState.clearInterrupted();
                            throw new Error('USER_INTERRUPTED');
                        }

                        if (toolResult) {
                            console.log("工具调用结果:", toolResult);

                            // 🔥 特殊处理：检测是否是截图工具返回
                            if (typeof toolResult === 'object' && toolResult._hasScreenshot) {
                                console.log('🎯 检测到截图工具，开始特殊处理流程');
                                logToolAction('info', '📸 AI调用了截图工具，准备图像分析');

                                const { screenshotData, results } = toolResult;

                                // 1. 先添加tool返回消息（需要添加name字段）
                                results.forEach((singleResult, index) => {
                                    // 从原始的tool_calls中找到对应的工具名称
                                    const toolCall = result.tool_calls.find(tc => tc.id === singleResult.tool_call_id);
                                    const toolName = toolCall ? toolCall.function.name : 'take_screenshot';

                                    voiceChat.messages.push({
                                        'role': 'tool',
                                        'name': toolName,  // 🔥 添加name字段
                                        'content': singleResult.content,
                                        'tool_call_id': singleResult.tool_call_id
                                    });
                                });

                                // 🔥 在添加新截图前，清除历史消息中的所有旧截图（节省token）
                                console.log('🧹 清除历史消息中的旧截图');
                                voiceChat.messages.forEach(msg => {
                                    if (msg.role === 'user' && Array.isArray(msg.content)) {
                                        // 检查是否包含图片
                                        const hasImage = msg.content.some(item => item.type === 'image_url');
                                        if (hasImage) {
                                            // 只保留文本部分，移除图片
                                            const textItems = msg.content.filter(item => item.type === 'text');
                                            if (textItems.length > 0) {
                                                // 如果有文本，将content改为纯文本
                                                msg.content = textItems.map(item => item.text).join(' ');
                                            } else {
                                                // 如果没有文本，设置为默认文本
                                                msg.content = '(截图已清除)';
                                            }
                                            console.log('  ✂️ 清除了一条旧截图消息');
                                        }
                                    }
                                });

                                // 2. 再作为user发送图片给AI分析
                                voiceChat.messages.push({
                                    'role': 'user',
                                    'content': [
                                        {
                                            'type': 'text',
                                            'text': '当前电脑屏幕内容:'
                                        },
                                        {
                                            'type': 'image_url',
                                            'image_url': {
                                                'url': `data:image/jpeg;base64,${screenshotData.base64}`
                                            }
                                        }
                                    ]
                                });

                                console.log('📸 截图已添加到消息，立即调用AI分析图片');
                                logToolAction('info', '📸 立即调用AI分析截图内容');

                                // 🔥 关键：立即再次调用LLM API分析图片
                                // 🔍 AI调用截图工具时，判断是否使用独立视觉模型
                                let visionResult;
                                if (visionClient) {
                                    // 如果配置了独立视觉模型，用它来分析AI截的图
                                    console.log('🎨 AI调用截图工具：使用独立视觉模型分析');
                                    logToTerminal('info', '🎨 使用独立视觉模型分析AI截图');
                                    // 🔥 使用视觉模型，仍然传递工具列表！
                                    // 这样AI分析完图片后还能继续调用工具
                                    visionResult = await visionClient.chatCompletion(voiceChat.messages, allTools);
                                } else {
                                    // 没有独立视觉模型，用主模型（主模型必须支持视觉！）
                                    console.log('📸 AI调用截图工具：使用主模型分析（需支持视觉）');
                                    // 使用主模型（必须支持视觉！），传递完整工具列表以支持连续调用
                                    visionResult = await llmClient.chatCompletion(voiceChat.messages, allTools);
                                }

                                console.log('✅ AI图片分析完成:', visionResult.content);
                                logToolAction('info', `✅ AI图片分析结果: ${visionResult.content}`);

                                // 🔥 检查AI是否还想继续调用工具
                                if (visionResult.tool_calls && visionResult.tool_calls.length > 0) {
                                    // AI分析完图片后还想调用工具，继续循环
                                    iteration++;
                                    console.log(`AI分析图片后想继续调用工具，进入第 ${iteration} 轮`);

                                    // 🎙️ 如果AI在调用工具前说了话,必须等播放完才继续
                                    // 🔥 过滤思考内容
                                    const filteredVisionContent = filterThinkingContent(visionResult.content);
                                    if (filteredVisionContent && filteredVisionContent.trim()) {
                                        console.log(`💬 AI图片分析后的中间过程: ${filteredVisionContent}`);
                                        logToTerminal('info', `💬 AI图片分析后的中间过程: ${filteredVisionContent}`);

                                        // 播放TTS并等待真正的播放完成(监听TTS_END事件)
                                        ttsProcessor.reset();
                                        ttsProcessor.processTextToSpeech(filteredVisionContent);

                                        // 等待TTS_END或TTS_INTERRUPTED事件触发
                                        await new Promise(resolve => {
                                            const onTTSEnd = () => {
                                                eventBus.off(Events.TTS_END, onTTSEnd);
                                                eventBus.off(Events.TTS_INTERRUPTED, onTTSInterrupted);
                                                console.log('✅ TTS播放完成,继续执行工具');
                                                setTimeout(resolve, 300);
                                            };
                                            const onTTSInterrupted = () => {
                                                eventBus.off(Events.TTS_END, onTTSEnd);
                                                eventBus.off(Events.TTS_INTERRUPTED, onTTSInterrupted);
                                                console.log('⏸️ TTS被打断,立即停止');
                                                resolve(); // 立即resolve,让代码继续执行到中断检查点
                                            };
                                            eventBus.on(Events.TTS_END, onTTSEnd);
                                            eventBus.on(Events.TTS_INTERRUPTED, onTTSInterrupted);
                                        });
                                    }

                                    // 🔥 在执行工具前检查是否已被打断
                                    if (appState.isInterrupted()) {
                                        console.log('⏸️ 检测到打断，跳过工具执行');
                                        logToolAction('warn', '⏸️ 工具调用被打断，停止执行');
                                        appState.clearInterrupted();
                                        throw new Error('USER_INTERRUPTED');
                                    }

                                    // 🔥 打印工具调用日志（和普通工具调用保持一致）
                                    const formatToolCalls = (toolCalls) => {
                                        return toolCalls.map(call => {
                                            const toolName = call.function.name.split('→')[0].trim();
                                            let args = '';
                                            try {
                                                const argsObj = JSON.parse(call.function.arguments);
                                                args = Object.values(argsObj).join(', ');
                                            } catch (e) {
                                                args = call.function.arguments;
                                            }
                                            return `AI调用了：${toolName} 工具 输入参数：${args}`;
                                        }).join('\n');
                                    };
                                    logToolAction('info', formatToolCalls(visionResult.tool_calls));

                                    // 将工具调用请求添加到历史（只添加一次！）
                                    voiceChat.messages.push({
                                        'role': 'assistant',
                                        'content': visionResult.content,
                                        'tool_calls': visionResult.tool_calls
                                    });

                                    // 🔥 执行新的工具调用 - 注意：这里可能又是截图工具！
                                    const newToolResult = await toolExecutor.executeToolCalls(visionResult.tool_calls);

                                    if (newToolResult) {
                                        // 🔥 检查新工具是否又是截图工具
                                        if (typeof newToolResult === 'object' && newToolResult._hasScreenshot) {
                                            console.log('⚠️ 检测到嵌套截图调用，重复截图处理流程');
                                            const { screenshotData: newScreenshotData, results: newResults } = newToolResult;

                                            // 添加tool消息
                                            newResults.forEach(singleResult => {
                                                const toolCall = visionResult.tool_calls.find(tc => tc.id === singleResult.tool_call_id);
                                                const toolName = toolCall ? toolCall.function.name : 'take_screenshot';

                                                voiceChat.messages.push({
                                                    'role': 'tool',
                                                    'name': toolName,
                                                    'content': singleResult.content,
                                                    'tool_call_id': singleResult.tool_call_id
                                                });
                                            });

                                            // 🔥 在添加新截图前，清除历史消息中的所有旧截图（节省token）
                                            console.log('🧹 清除历史消息中的旧截图（嵌套截图）');
                                            voiceChat.messages.forEach(msg => {
                                                if (msg.role === 'user' && Array.isArray(msg.content)) {
                                                    const hasImage = msg.content.some(item => item.type === 'image_url');
                                                    if (hasImage) {
                                                        const textItems = msg.content.filter(item => item.type === 'text');
                                                        msg.content = textItems.length > 0 ? textItems.map(item => item.text).join(' ') : '(截图已清除)';
                                                        console.log('  ✂️ 清除了一条旧截图消息');
                                                    }
                                                }
                                            });

                                            // 添加user图片消息
                                            voiceChat.messages.push({
                                                'role': 'user',
                                                'content': [
                                                    { 'type': 'text', 'text': '当前电脑屏幕内容:' },
                                                    { 'type': 'image_url', 'image_url': { 'url': `data:image/jpeg;base64,${newScreenshotData.base64}` } }
                                                ]
                                            });

                                            // 🔥 重要：不能直接continue！要像第一次截图那样，立即分析这个新截图
                                            // 但是为了避免代码重复和无限嵌套，这里直接continue
                                            // 让下一轮while循环自动调用API分析
                                            console.log('📸 嵌套截图已添加，下一轮循环将分析');
                                            continue;
                                        }

                                        // 处理普通工具调用结果
                                        if (Array.isArray(newToolResult)) {
                                            newToolResult.forEach(singleResult => {
                                                const toolCall = visionResult.tool_calls.find(tc => tc.id === singleResult.tool_call_id);
                                                const toolName = toolCall ? toolCall.function.name : 'unknown';

                                                voiceChat.messages.push({
                                                    'role': 'tool',
                                                    'name': toolName,
                                                    'content': singleResult.content,
                                                    'tool_call_id': singleResult.tool_call_id
                                                });
                                            });
                                        } else {
                                            voiceChat.messages.push({
                                                'role': 'tool',
                                                'name': visionResult.tool_calls[0].function.name,
                                                'content': newToolResult,
                                                'tool_call_id': visionResult.tool_calls[0].id
                                            });
                                        }
                                    } else {
                                        // 🔥 工具调用失败，必须为每个tool_call添加错误消息，保证数量匹配！
                                        console.error('❌ 图片分析后的工具调用失败');
                                        visionResult.tool_calls.forEach(toolCall => {
                                            voiceChat.messages.push({
                                                'role': 'tool',
                                                'name': toolCall.function.name,
                                                'content': `工具 ${toolCall.function.name} 执行失败`,
                                                'tool_call_id': toolCall.id
                                            });
                                        });
                                    }

                                    // 继续循环
                                    continue;
                                } else {
                                    // AI分析完图片后直接给出最终回复，跳出循环
                                    finalResponseContent = visionResult.content;
                                    break;
                                }
                            }

                            // 普通工具调用结果处理
                            logToolAction('info', `✅ 工具调用结果: ${JSON.stringify(toolResult)}`);

                            // 处理多工具调用结果
                            if (Array.isArray(toolResult)) {
                                // 多个工具调用结果
                                toolResult.forEach(singleResult => {
                                    const toolCall = result.tool_calls.find(tc => tc.id === singleResult.tool_call_id);
                                    const toolName = toolCall ? toolCall.function.name : 'unknown';

                                    voiceChat.messages.push({
                                        'role': 'tool',
                                        'name': toolName,  // 🔥 添加name字段
                                        'content': singleResult.content,
                                        'tool_call_id': singleResult.tool_call_id
                                    });
                                });
                            } else {
                                // 单个工具调用结果（向后兼容）
                                voiceChat.messages.push({
                                    'role': 'tool',
                                    'name': result.tool_calls[0].function.name,  // 🔥 添加name字段
                                    'content': toolResult,
                                    'tool_call_id': result.tool_calls[0].id
                                });
                            }

                            // 继续下一轮循环,AI会根据工具结果决定是否再次调用工具
                            continue;

                        } else {
                            console.error("工具调用失败");
                            logToolAction('error', "❌ 工具调用失败");
                            throw new Error("工具调用失败，无法完成功能扩展");
                        }
                    }

                    // 没有工具调用,说明AI已经完成任务
                    if (result.content) {
                        finalResponseContent = result.content;

                        // 🔥 不在这里播放TTS，统一在最后播放（参考旧版本的设计）
                        console.log('✅ 最终回复已获取');

                        // 只有真正执行了工具调用才输出统计信息
                        if (iteration > 0) {
                        }
                        break;
                    }

                    // 既没有工具调用也没有内容，部分模型在工具调用后会返回空响应
                    consecutiveEmptyResponses++;
                    logToTerminal('warn', `⚠️ LLM返回了空响应 (连续第 ${consecutiveEmptyResponses} 次)`);

                    // 🔥 检查是否因为图片导致的空响应
                    if (screenshotBase64 || useVisionModelForFirstRound) {
                        logToTerminal('warn', '⚠️ 检测到有截图但返回空响应，可能是模型不支持视觉');
                        throw new Error('模型不支持图片：LLM返回了空响应，可能是因为模型不支持 image_url 参数');
                    }

                    // 第一次空响应就催模型回复（只催一次，避免堆积催促消息）
                    if (consecutiveEmptyResponses === 1) {
                        logToTerminal('warn', '⚠️ 空响应，添加提示消息催促模型回复');
                        voiceChat.messages.push({
                            role: 'user',
                            content: '请根据工具执行结果，回复用户。'
                        });
                    } else {
                        // 连续多次空响应，模型无法恢复，直接退出
                        logToTerminal('error', `❌ 连续 ${consecutiveEmptyResponses} 次空响应，放弃等待`);
                        finalResponseContent = '抱歉，我好像卡住了，请重新问我吧~';
                        break;
                    }

                    iteration++;
                    continue;
                }

                // 检查是否达到最大轮数限制
                if (iteration >= maxIterations) {
                    logToTerminal('warn', `⚠️ 已达到最大工具调用次数限制 (${maxIterations} 轮)`);
                    // 🔥 尝试获取最终回复 - 使用非流式
                    const lastResult = await llmClient.chatCompletion(voiceChat.messages, [], false);

                    if (lastResult.content) {
                        finalResponseContent = lastResult.content;
                    } else {
                        finalResponseContent = "抱歉,任务太复杂了,我已经尽力了~";
                    }
                    // 🔥 不在这里播放TTS，统一在最后播放
                }

                // 输出最终回复
                if (finalResponseContent) {
                    voiceChat.messages.push({ 'role': 'assistant', 'content': finalResponseContent });

                    // ===== 清除注入的记忆 =====
                    if (voiceChat.removeInjectedMemory) {
                        voiceChat.removeInjectedMemory();
                    }

                    // ===== 保存对话历史 =====
                    voiceChat.saveConversationHistory();
                    logToTerminal('info', 'AI 已回复');
                    // MemOS 保存由 memos 插件的 onLLMResponse 钩子处理

                    // 🎙️ 播放最终回复的TTS（统一在这里播放，参考旧版本的设计）
                    console.log('✅ 最终回复已处理完成，开始播放TTS');

                    // 🔥 过滤最终回复中的思考内容
                    const filteredFinalContent = filterThinkingContent(finalResponseContent);

                    // 触发插件 onLLMResponse 钩子（插件可修改 responseObj.text，影响 TTS 内容）
                    // proactive_internal 保留给只关心“是否主动回合”的旧插件（如 memos 入库守卫）
                    const responseObj = {
                        text: filteredFinalContent || finalResponseContent,
                        userContent: turn.proactive ? undefined : prompt,
                        origin: turn.origin,
                        proactive: turn.proactive,
                        proactive_internal: turn.proactive,
                        source: turn.source
                    };
                    if (global.pluginManager) {
                        await global.pluginManager.runLLMResponseHooks(responseObj).catch(() => {});
                    }

                    // 触发插件 onTTSStart 钩子
                    if (global.pluginManager) {
                        await global.pluginManager.runTTSStartHooks(responseObj.text).catch(() => {});
                    }

                    if (shouldRunChoreography && responseObj.text && responseObj.text.trim()) {
                        const choreographyWork = motionDirector.choreograph(
                            responseObj.text,
                            config,
                            { userMessage: choreographyUserMessage }
                        );
                        choreographyWork.catch((error) => {
                            logToTerminal(
                                'warn',
                                `[MotionDirector] 编舞失败，继续播放 TTS: ${String(error && error.message || error).slice(0, 240)}`
                            );
                        });
                    } else if (responseObj.text && responseObj.text.trim()) {
                        const skipReason = describeChoreographySkip(config);
                        if (skipReason) {
                            logToTerminal('info', `[MotionDirector] 本轮跳过编舞: ${skipReason}`);
                        }
                    }

                    if (iteration === 0 && isStreamingToTTS) {
                        // streaming already started - finalize
                        if (typeof ttsProcessor.finalizeStreamingText === 'function') {
                            ttsProcessor.finalizeStreamingText();
                        } else {
                            if (_streamBuf.trim()) ttsProcessor.textSegmentQueue.push(_streamBuf.trim());
                            _streamBuf = '';
                        }
                    } else {
                        ttsProcessor.reset();
                        ttsProcessor.processTextToSpeech(responseObj.text);
                    }
                } else {
                    logToTerminal('error', '❌ 未获取到有效的AI回复');

                    // 🔥 检查是否因为图片导致的空回复
                    if (screenshotBase64 || useVisionModelForFirstRound) {
                        logToTerminal('warn', '⚠️ 检测到有截图但未获取到回复，可能是模型不支持视觉');
                        throw new Error('模型不支持图片：未获取到有效的AI回复，可能是因为模型不支持 image_url 参数');
                    }

                    throw new Error("未获取到有效的AI回复");
                }

                if (voiceChat.enableContextLimit) {
                    voiceChat.trimMessages();
                }
                } catch (error) {
                    // 🔥 特殊处理：用户打断不是错误，静默退出
                    if (error.message === 'USER_INTERRUPTED') {
                        console.log('用户打断处理完成，静默退出');
                        logToTerminal('info', '✅ 已响应用户打断');
                        motionDirector.cancel('user-interrupted');
                        try {
                            global.paramDirector?.cancel?.();
                        } catch (_) {}

                        // 确保ASR恢复
                        if (voiceChat.asrProcessor && asrEnabled) {
                            voiceChat.asrProcessor.resumeRecording();
                        }
                        return; // 直接返回，不显示错误信息
                    }

                    // 🔥 自动重试机制：检测到视觉不支持错误时，清理图片并重试
                    const errorMsg = error.message.toLowerCase();
                    const isImageUnsupportedError = !hasRetriedWithoutImage && (
                        errorMsg.includes("do not support image") ||
                        errorMsg.includes("不支持图片") ||
                        errorMsg.includes("模型不支持图片") ||
                        errorMsg.includes("image param") ||
                        errorMsg.includes("image_url") ||
                        errorMsg.includes("multimodal") ||
                        errorMsg.includes("does not support multimodal") ||
                        (errorMsg.includes("image") && errorMsg.includes("not support")) ||
                        (errorMsg.includes("image") && errorMsg.includes("unsupported")) ||
                        (errorMsg.includes("image") && errorMsg.includes("invalid"))
                    );

                    if (isImageUnsupportedError) {

                        console.log('⚠️ 检测到模型不支持视觉，自动移除图片并重试');
                        logToTerminal('info', '📷 截图已触发，但当前模型不支持图片，已自动过滤图片内容，以纯文本模式重试');

                        // 标记已经重试过，避免无限循环
                        hasRetriedWithoutImage = true;

                        // 清理 voiceChat.messages 中的所有图片
                        voiceChat.messages = removeImagesFromMessages(voiceChat.messages);
                        console.log('✅ 已清理消息历史中的所有图片，使用纯文本重试');

                        // 🔥 重置标志，准备重试
                        isFirstAttempt = true;

                        // 继续外层循环，重新开始整个流程
                        continue;
                    }

                    logToTerminal('error', `LLM处理错误: ${error.message}`);
                    if (error.stack) {
                        logToTerminal('error', `错误堆栈: ${error.stack}`);
                    }

                    // 保底模型最后兜底：主模型彻底失败且配置了不同的保底模型时，用保底再试一次
                    const fbClient = typeof getFallbackClient === 'function' ? getFallbackClient() : null;
                    if (fbClient) {
                        try {
                            logToTerminal('info', '⚠️ 主模型失败，尝试保底模型');
                            const fbResult = await fbClient.chatCompletion(voiceChat.messages, [], false);
                            const fbText = fbResult && fbResult.content;
                            if (fbText) {
                                voiceChat.showSubtitle(fbText, 3000);
                                if (voiceChat.asrProcessor && asrEnabled) voiceChat.asrProcessor.resumeRecording();
                                setTimeout(() => voiceChat.hideSubtitle(), 3000);
                                break;
                            }
                        } catch (fbError) {
                            logToTerminal('error', `保底模型也失败: ${fbError.message}`);
                        }
                    }

                    let errorMessage = "抱歉，出现了一个错误";

                    if (error.message.includes("API拒绝生成内容") || error.message.includes("安全过滤器") || error.message.includes("内容政策")) {
                        errorMessage = "⚠️ API触发了安全过滤器，可能最近的对话包含敏感内容。建议重新开始对话或换个话题。";
                    } else if (error.message.includes("API内容过滤")) {
                        errorMessage = "⚠️ 内容被过滤，请避免敏感话题";
                    } else if (error.message.includes("API密钥验证失败")) {
                        errorMessage = "API密钥错误，请检查配置";
                    } else if (error.message.includes("API访问被禁止")) {
                        errorMessage = "API访问受限，请联系支持";
                    } else if (error.message.includes("API接口未找到")) {
                        errorMessage = "无效的API地址，请检查配置";
                    } else if (error.message.includes("请求过于频繁")) {
                        errorMessage = "请求频率超限，请稍后再试";
                    } else if (error.message.includes("服务器错误")) {
                        errorMessage = "AI服务不可用，请稍后再试";
                    } else if (error.message.includes("截图功能出错")) {
                        errorMessage = "截图失败，无法处理视觉内容";
                    } else if (error.message.includes("工具调用失败")) {
                        errorMessage = "功能扩展调用失败，请重试";
                    } else if (error.message.includes("do not support image") || error.message.includes("不支持图片") || error.message.includes("image param")) {
                        errorMessage = "⚠️ 你使用的是不支持视觉的LLM模型，刚刚触发了调用视觉功能，所以报错了！建议换成支持视觉的LLM模型或在config.json中配置独立的视觉模型！";
                        logToTerminal('warn', '💡 提示：请在config.json中设置 vision.use_vision_model: true 并配置支持视觉的模型（如gemini-2.0-flash）');
                    } else if (error.name === "TypeError" && error.message.includes("fetch")) {
                        errorMessage = "网络连接失败，请检查网络和API地址";
                    } else if (error.name === "SyntaxError") {
                        errorMessage = "解析API响应出错，请重试";
                    } else {
                        const shortErrorMsg = error.message.substring(0, 100) +
                            (error.message.length > 100 ? "..." : "");
                        errorMessage = `未知错误: ${shortErrorMsg}`;
                    }

                    logToTerminal('error', `用户显示错误: ${errorMessage}`);

                    voiceChat.showSubtitle(errorMessage, 3000);
                    if (voiceChat.asrProcessor && asrEnabled) {
                        voiceChat.asrProcessor.resumeRecording();
                    }
                    setTimeout(() => voiceChat.hideSubtitle(), 3000);

                    // 🔥 退出外层重试循环
                    break;
                } finally {
                    // global.isProcessingUserInput 已通过事件自动管理，无需手动设置

                    // 发送用户输入结束事件
                    eventBus.emit(Events.USER_INPUT_END);
                }

                // 🔥 退出外层 while(true) 重试循环
                break;
            }
        };
    }
}

module.exports = {
    LLMHandler,
    filterThinkingContent,
    shouldRunMotionChoreography,
    describeChoreographySkip
};
