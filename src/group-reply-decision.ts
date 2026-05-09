import type { InboundMessage } from "./types.js";

export type GroupReplyDecision = {
  action: "reply" | "no_reply";
  reason: string;
};

export type SuppressedGroupBatch = {
  createdAt: number;
  reason: string;
  messages: InboundMessage[];
};

export function buildGroupReplyDecisionPrompt(messages: InboundMessage[]): string {
  const first = messages[0];
  const source = first ? `QQ群 ${first.groupId ?? "unknown"}` : "QQ群 unknown";
  return [
    "你是 QQ 群聊回复必要性判定器，只判断这一批普通群消息是否需要机器人主动回复。",
    "这些消息已经等待过 30 秒；明确 @ 机器人、命令、点名机器人和明显公共求助已经在上游立即放行，所以这里多半是普通群聊。",
    "判断原则：只有当机器人现在补一句确实有信息增益、能帮忙收束问题或避免明显遗漏时，才选择 reply。闲聊、报备、互相确认、玩笑、无明确问题、别人之间已经自然聊完时选择 no_reply。",
    "必须只输出严格 JSON，不要解释，不要 Markdown。",
    "JSON 格式：{\"action\":\"reply|no_reply\",\"reason\":\"20字以内原因\"}",
    "",
    `消息来源：${source}`,
    "待判定消息：",
    ...messages.map((message, index) => `${index + 1}. 发送者 ${message.userId}：${clipForPrompt(message.text, 300)}`)
  ].join("\n");
}

export function parseGroupReplyDecision(text: string): GroupReplyDecision {
  const value = parseJsonObject(text);
  if (!isRecord(value) || (value.action !== "reply" && value.action !== "no_reply")) {
    throw new Error("reply decision JSON 缺少有效 action");
  }

  return {
    action: value.action,
    reason: typeof value.reason === "string" && value.reason.trim() ? value.reason.trim().slice(0, 80) : "未说明"
  };
}

export function formatSuppressedGroupContext(batches: readonly SuppressedGroupBatch[]): string {
  return [
    "此前被判定无需主动回复的群聊上下文（仅供理解本轮语境，不要逐条回应）：",
    ...batches.flatMap((batch, batchIndex) => [
      `批次 ${batchIndex + 1}，原因：${batch.reason}`,
      ...batch.messages.map((message, messageIndex) => `${messageIndex + 1}. 发送者 ${message.userId}：${clipForPrompt(message.text, 180)}`)
    ])
  ].join("\n");
}

function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1)) as unknown;
    }
    throw new Error("输出不是 JSON 对象");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clipForPrompt(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars)}...` : normalized;
}
