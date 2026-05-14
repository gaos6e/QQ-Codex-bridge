import { CodexRunner } from "./codex/runner.js";
import { parseMemoryExtractionResult, QqBridgeMemoryStore, type MemorySource } from "./memory-store.js";
import { formatMessageSource } from "./reply-text.js";
import type { BridgeConfig, CodexModelSettings, InboundMessage } from "./types.js";

type MemoryWorkflowDeps = {
  config: BridgeConfig;
  memoryStore: QqBridgeMemoryStore;
  getEffectiveCodexConfig: (sessionKey: string) => BridgeConfig["codex"];
  getEffectiveModelSettings: (sessionKey: string) => Promise<CodexModelSettings>;
};

export class MemoryWorkflow {
  constructor(private readonly deps: MemoryWorkflowDeps) {}

  async handleExplicitRemember(memoryText: string, message: InboundMessage): Promise<string> {
    const { config, memoryStore } = this.deps;
    if (!config.memory.enabled || !config.memory.explicitCommandEnabled) {
      return "QQ bridge 全局记忆写入未启用。";
    }

    const clippedText = memoryText.trim().slice(0, Math.max(1, config.memory.maxInputChars));
    if (!clippedText) {
      return "请在 /remember 或“记住：”后面写要保存的内容。";
    }

    try {
      const result = await memoryStore.write({
        mode: "explicit",
        source: buildMemorySource(message),
        originalText: message.text,
        memories: [{ text: clippedText }]
      });
      if (result.written > 0) {
        return `已写入 QQ bridge 全局记忆 ${result.written} 条。`;
      }
      if (result.duplicates > 0) {
        return "这条记忆已存在，未重复写入。";
      }
      return "未写入：内容为空、重复，或包含不应保存的敏感信息。";
    } catch (error) {
      console.error(`[memory] explicit write failed: ${formatError(error)}`);
      return "全局记忆写入失败，已保留本地日志供排查。";
    }
  }

  queueAutoExtraction(messages: InboundMessage[], assistantReply: string): void {
    const { config } = this.deps;
    if (!config.memory.enabled || !config.memory.autoExtractFromReplies) {
      return;
    }
    if (messages.length === 0) {
      return;
    }

    void this.extractAndStoreMemories(messages, assistantReply).catch((error) => {
      console.error(`[memory] auto extraction failed: ${formatError(error)}`);
    });
  }

  private async extractAndStoreMemories(messages: InboundMessage[], assistantReply: string): Promise<void> {
    const message = messages[0];
    if (!message) {
      return;
    }

    const { config, getEffectiveModelSettings, memoryStore } = this.deps;
    const runner = new CodexRunner(this.getMemoryExtractionCodexConfig(message.sessionKey));
    const modelSettings = await getEffectiveModelSettings(message.sessionKey);
    const prompt = this.buildMemoryExtractionPrompt(messages, assistantReply);
    const result = await runner.run(prompt, undefined, undefined, [], modelSettings);
    if (result.exitCode !== 0) {
      console.error(`[memory] extraction exit=${result.exitCode} stderr=${result.stderr.trim()}`);
      return;
    }

    const memories = parseMemoryExtractionResult(result.text).slice(0, Math.max(1, config.memory.maxItemsPerBatch));
    if (memories.length === 0) {
      return;
    }

    const writeResult = await memoryStore.write({
      mode: "auto",
      source: buildMemorySource(message),
      originalText: buildMemoryOriginalText(messages, assistantReply),
      memories
    });
    if (writeResult.written > 0) {
      console.log(`[memory] wrote ${writeResult.written} auto memory item(s) for ${message.sessionKey}`);
    }
  }

  private getMemoryExtractionCodexConfig(sessionKey: string): BridgeConfig["codex"] {
    const { config, getEffectiveCodexConfig } = this.deps;
    const effective = getEffectiveCodexConfig(sessionKey);
    return {
      ...effective,
      ephemeral: true,
      enableSearch: false,
      sandbox: "read-only",
      approvalPolicy: "never",
      timeoutMs: Math.max(1000, config.memory.extractionTimeoutMs)
    };
  }

  private buildMemoryExtractionPrompt(messages: InboundMessage[], assistantReply: string): string {
    const { config } = this.deps;
    const clippedInput = buildMemoryOriginalText(messages, assistantReply).slice(0, Math.max(1, config.memory.maxInputChars));
    return [
      "你是 QQ bridge 长期记忆提取器，只判断这次已回复的 QQ 对话里是否有需要写入全局长期记忆的稳定信息。",
      "只保存后续新会话仍应记住的事实：用户长期偏好、称呼规则、项目或环境约束、仍需延续的任务状态、稳定结论。",
      "不要保存寒暄、玩笑、临时闲聊、一次性问题、短期上下文、API Key、密码、Cookie、token、私钥、访问令牌或完整本机路径。",
      `最多输出 ${Math.max(1, config.memory.maxItemsPerBatch)} 条。没有合适内容时输出 {\"memories\":[] }。`,
      "必须只输出严格 JSON，不要 Markdown。格式：{\"memories\":[{\"text\":\"一句完整中文记忆\",\"keywords\":[\"关键词1\",\"关键词2\"]}]}",
      "",
      clippedInput
    ].join("\n");
  }
}

function buildMemoryOriginalText(messages: InboundMessage[], assistantReply: string): string {
  const userText = messages
    .map((item, index) => `${index + 1}. ${formatMessageSource(item)}：${item.text}`)
    .join("\n");
  return [`用户消息：\n${userText}`, `助手回复：\n${assistantReply}`].join("\n\n");
}

function buildMemorySource(message: InboundMessage): MemorySource {
  return {
    sessionKey: message.sessionKey,
    messageType: message.messageType,
    userId: message.userId,
    groupId: message.groupId
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
