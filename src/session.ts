import type { BridgeConfig, ChatTurn, InboundMessage } from "./types.js";

type BuildPromptOptions = {
  includeHistory?: boolean;
  includeSystemPrefix?: boolean;
  runtimeContext?: string;
};

export class SessionStore {
  private readonly sessions = new Map<string, ChatTurn[]>();

  constructor(private readonly config: BridgeConfig["bridge"]) {}

  buildPrompt(message: InboundMessage, systemPrefix: string, options: BuildPromptOptions = {}): string {
    return this.buildBatchPrompt([message], systemPrefix, options);
  }

  buildBatchPrompt(messages: InboundMessage[], systemPrefix: string, options: BuildPromptOptions = {}): string {
    const includeHistory = options.includeHistory ?? true;
    const includeSystemPrefix = options.includeSystemPrefix ?? true;
    const message = messages[0];
    if (!message) {
      return includeSystemPrefix ? systemPrefix : "";
    }

    const history = this.sessions.get(message.sessionKey) ?? [];
    const clippedText = this.formatUserMessages(messages).slice(0, this.config.maxPromptChars);
    const context = includeHistory
      ? history
          .slice(-this.config.conversationTurns * 2)
          .map((turn) => `${turn.role === "user" ? "用户" : "助手"}：${turn.content}`)
          .join("\n")
      : "";

    const source =
      message.messageType === "group"
        ? `QQ群 ${message.groupId ?? "unknown"}，发送者 ${message.userId}`
        : `QQ私聊，发送者 ${message.userId}`;

    return [
      includeSystemPrefix ? systemPrefix : "",
      options.runtimeContext ?? "",
      `消息来源：${source}`,
      context ? `最近对话：\n${context}` : "",
      messages.length > 1 ? `本次连续消息：\n${clippedText}` : `本次用户消息：\n${clippedText}`,
      "请直接给出可以发回 QQ 的最终回复。"
    ]
      .filter(Boolean)
      .join("\n\n");
  }

  remember(sessionKey: string, userText: string, assistantText: string): void {
    const history = this.sessions.get(sessionKey) ?? [];
    history.push({ role: "user", content: userText }, { role: "assistant", content: assistantText });
    const maxTurns = this.config.conversationTurns * 2;
    this.sessions.set(sessionKey, history.slice(-maxTurns));
  }

  rememberMessages(messages: InboundMessage[], assistantText: string): void {
    const message = messages[0];
    if (!message) {
      return;
    }
    this.remember(message.sessionKey, this.formatUserMessages(messages), assistantText);
  }

  reset(sessionKey: string): void {
    this.sessions.delete(sessionKey);
  }

  private formatUserMessages(messages: InboundMessage[]): string {
    if (messages.length === 1) {
      return messages[0]?.text ?? "";
    }

    return [
      "以下是同一 QQ 会话中连续收到的多条消息，请整体理解后只回复一次。",
      ...messages.map((message, index) => `${index + 1}. 发送者 ${message.userId}：${message.text}`)
    ].join("\n");
  }
}
