// ContextManager.js - 上下文管理模块
const fs = require('fs');
const path = require('path');
const {
    sanitizeToolMessageSequence,
    trimMessagesPreservingToolRounds
} = require('./tool-message-utils.js');

class ContextManager {
    constructor(voiceChatInterface) {
        this.voiceChat = voiceChatInterface;
        this.enableContextLimit = voiceChatInterface.enableContextLimit;
        this.maxContextMessages = voiceChatInterface.maxContextMessages;
    }

    // 设置上下文限制
    setContextLimit(enable) {
        this.enableContextLimit = enable;
        this.voiceChat.enableContextLimit = enable;
        if (enable) {
            this.trimMessages();
        }
    }

    // 设置最大上下文消息数
    setMaxContextMessages(count) {
        if (count < 1) throw new Error('最大消息数不能小于1');
        this.maxContextMessages = count;
        this.voiceChat.maxContextMessages = count;
        if (this.enableContextLimit) {
            this.trimMessages();
        }
    }

    // 裁剪消息
    // 以「assistant+tool_calls 及其 tool 响应」为不可分割单元从后向前保留，
    // 保证裁剪永远不会切断工具调用链（避免严格模式 API 报 400）
    trimMessages() {
        if (!this.enableContextLimit) {
            console.log('上下文限制已禁用，不裁剪消息');
            return;
        }

        const systemMessages = this.voiceChat.messages.filter(msg => msg.role === 'system');
        const nonSystemMessages = this.voiceChat.messages.filter(msg => msg.role !== 'system');

        console.log(`裁剪前: 系统消息 ${systemMessages.length} 条, 非系统消息 ${nonSystemMessages.length} 条`);

        const recentMessages = trimMessagesPreservingToolRounds(nonSystemMessages, this.maxContextMessages);
        this.voiceChat.messages = [...systemMessages, ...recentMessages];

        console.log(`裁剪后: 消息总数 ${this.voiceChat.messages.length} 条, 非系统消息 ${recentMessages.length} 条`);
    }

    // 保存对话历史 - 改用追加模式（JSONL格式）
    saveConversationHistory() {
        try {
            const recordsDir = path.join(__dirname, '..', '..', '..', 'AI记录室');
            const conversationHistoryPath = path.join(recordsDir, '对话历史.jsonl');

            // 确保AI记录室文件夹存在
            if (!fs.existsSync(recordsDir)) {
                fs.mkdirSync(recordsDir, { recursive: true });
            }

            // 按对象引用找出尚未保存的消息：内容相同的消息（如多次说"你好"）也是不同的消息
            const savedMessages = new Set(this.voiceChat.fullConversationHistory);
            const unsavedMessages = this.voiceChat.messages.filter(msg =>
                (msg.role === 'user' || msg.role === 'assistant' || msg.role === 'tool') &&
                !savedMessages.has(msg)
            );

            // 保留 tool 消息和 tool_calls 完整结构（工具调用信息不丢失），
            // 写入前先做序列清理，保证落盘的历史永远是 API 合法序列，
            // 下次启动加载后不会再出现 "tool_calls must be followed by tool messages"
            const newMessages = sanitizeToolMessageSequence(unsavedMessages);

            // 如果没有新消息，直接返回
            if (newMessages.length === 0) {
                console.log('没有新消息需要保存');
                return;
            }

            // 📝 逐行追加新消息到 JSONL 文件
            for (const msg of newMessages) {
                const line = JSON.stringify(msg) + '\n';
                fs.appendFileSync(conversationHistoryPath, line, 'utf8');
            }

            // 更新完整历史记录供下次使用
            this.voiceChat.fullConversationHistory.push(...unsavedMessages);

            console.log(`对话历史已追加，新增 ${newMessages.length} 条消息，总计 ${this.voiceChat.fullConversationHistory.length} 条`);
        } catch (error) {
            console.error('保存对话历史失败:', error);
        }
    }
}

module.exports = { ContextManager };
