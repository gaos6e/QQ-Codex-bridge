import assert from "node:assert/strict";
import { GroupParticipationManager } from "../group-participation.js";
import {
  buildGroupReplyDecisionPrompt,
  formatSuppressedGroupContext,
  parseGroupReplyDecision
} from "../group-reply-decision.js";
import { parseRememberCommand } from "../memory-command.js";
import type { BridgeConfig, InboundMessage } from "../types.js";

const baseConfig: BridgeConfig["groupParticipation"] = {
  enabled: true,
  delayedReplyMs: 30000,
  maxDelayedMessages: 5,
  decisionEnabled: true,
  decisionTimeoutMs: 30000,
  suppressedContextMaxBatches: 3,
  directAddressKeywords: ["codex", "机器人", "助手", "小助手", "ai"],
  publicQuestionKeywords: ["请问", "求问", "求助", "请教", "有人知道", "有没有人", "谁知道", "怎么", "如何", "为什么", "能不能"]
};

const manager = new GroupParticipationManager(baseConfig, "10000");

function groupMessage(userId: string, text: string, mentions: string[] = []): InboundMessage {
  return {
    sessionKey: "group:42",
    messageType: "group",
    groupId: "42",
    userId,
    text,
    mentions,
    botSelfId: "10000"
  };
}

function privateMessage(text: string): InboundMessage {
  return {
    sessionKey: "private:1",
    messageType: "private",
    userId: "1",
    text
  };
}

assert.deepEqual(manager.decide(privateMessage("你好"), false), {
  replyMode: "immediate",
  reason: "private"
});

assert.deepEqual(manager.decide(groupMessage("1", "/status"), true), {
  replyMode: "immediate",
  reason: "control"
});

assert.equal(parseRememberCommand("/remember Codex 这边叫老弟"), "Codex 这边叫老弟");
assert.equal(parseRememberCommand("记住：Codex 这边叫老弟"), "Codex 这边叫老弟");
assert.equal(parseRememberCommand("新增记忆：Codex 这边叫老弟"), "Codex 这边叫老弟");
assert.equal(parseRememberCommand("普通低信息聊天"), undefined);

assert.deepEqual(manager.decide(groupMessage("1", "帮我看看", ["10000"]), false), {
  replyMode: "immediate",
  reason: "mentioned-bot"
});

assert.deepEqual(manager.decide(groupMessage("1", "Codex 帮我总结下"), false), {
  replyMode: "immediate",
  reason: "direct-address"
});

assert.deepEqual(manager.decide(groupMessage("1", "请问这个怎么处理比较好？"), false), {
  replyMode: "immediate",
  reason: "public-question"
});

assert.deepEqual(manager.decide(groupMessage("1", "你觉得这个怎么样？"), false), {
  replyMode: "delayed",
  reason: "delayed"
});

assert.deepEqual(manager.decide(groupMessage("1", "我到了，等你们"), false), {
  replyMode: "delayed",
  reason: "delayed"
});

const disabledManager = new GroupParticipationManager({ ...baseConfig, enabled: false }, "10000");
assert.deepEqual(disabledManager.decide(groupMessage("1", "我到了，等你们"), false), {
  replyMode: "immediate",
  reason: "disabled"
});

assert.deepEqual(parseGroupReplyDecision('{"action":"reply","reason":"有明确信息增益"}'), {
  action: "reply",
  reason: "有明确信息增益"
});

assert.deepEqual(parseGroupReplyDecision('```json\n{"action":"no_reply","reason":"普通闲聊"}\n```'), {
  action: "no_reply",
  reason: "普通闲聊"
});

assert.throws(() => parseGroupReplyDecision('{"action":"maybe","reason":"无效"}'), /有效 action/u);

const decisionPrompt = buildGroupReplyDecisionPrompt([groupMessage("1", "我到了，等你们"), groupMessage("2", "好，我也到了")]);
assert.match(decisionPrompt, /只输出严格 JSON/u, "判定 prompt 应限制严格 JSON");
assert.match(decisionPrompt, /发送者 2：好，我也到了/u, "判定 prompt 应包含待判定批次");

const suppressedContext = formatSuppressedGroupContext([
  {
    createdAt: Date.now(),
    reason: "普通闲聊",
    messages: [groupMessage("1", "我到了，等你们"), groupMessage("2", "好，我也到了")]
  }
]);
assert.match(suppressedContext, /此前被判定无需主动回复/u, "不回复批次应能格式化为后续上下文");
assert.match(suppressedContext, /发送者 1：我到了，等你们/u, "后续上下文应包含原消息");

console.log("group participation tests passed");
