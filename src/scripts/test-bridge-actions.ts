import assert from "node:assert/strict";
import {
  parseBridgeCommand,
  parseLocalCodexStop,
  parseLocalCodexTask,
  parsePetCommand,
  parseQqForegroundText,
  parseSbtiCommand,
  parseScheduledTaskCommand
} from "../bridge-actions.js";
import { formatMessageSource, splitReplyText } from "../reply-text.js";
import type { InboundMessage } from "../types.js";

assert.equal(parseBridgeCommand("/status"), "status");
assert.equal(parseBridgeCommand("重置会话"), "reset");
assert.equal(parseBridgeCommand("/new"), "reset");
assert.equal(parseBridgeCommand("普通聊天"), undefined);

assert.equal(parseSbtiCommand("/sbti"), true);
assert.equal(parsePetCommand("/pet hatch"), "hatch");
assert.equal(parseScheduledTaskCommand("定时任务 international-news"), "international-news");

assert.equal(parseLocalCodexTask("/codex 检查日志"), "检查日志");
assert.equal(parseLocalCodexTask("调用本机Codex 执行 npm run build"), "npm run build");
assert.equal(parseLocalCodexTask("普通聊天"), undefined);
assert.equal(parseLocalCodexStop("退出本机codex"), true);
assert.equal(parseQqForegroundText("/qq 走前台助手"), "走前台助手");

assert.deepEqual(splitReplyText("a\nbb\nccc", 4), ["a\nbb", "ccc"]);
assert.deepEqual(splitReplyText("abcdef", 2), ["ab", "cd", "ef"]);

const groupMessage: InboundMessage = {
  sessionKey: "group:123",
  messageType: "group",
  userId: "456",
  groupId: "123",
  text: "hello"
};
const privateMessage: InboundMessage = {
  sessionKey: "private:456",
  messageType: "private",
  userId: "456",
  text: "hello"
};
assert.equal(formatMessageSource(groupMessage), "QQ群 123，发送者 456");
assert.equal(formatMessageSource(privateMessage), "QQ私聊，发送者 456");

console.log("bridge action tests passed");
