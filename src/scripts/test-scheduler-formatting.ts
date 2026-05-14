import assert from "node:assert/strict";
import {
  formatScheduledReplyForDelivery,
  isScheduledTaskEnabledForSession,
  resolveScheduledTaskTimeoutMs,
  resolveScheduledTaskTargets,
  splitScheduledReplyText
} from "../scheduler.js";

const rawReply = [
  "今日简报",
  "",
  "1. 第一条新闻",
  "来源：https://example.com/a",
  "补充信息见 www.example.org/path",
  "",
  "2. 第二条新闻",
  "这是一段用于触发分段的较长摘要，模拟定时任务新闻正文在 QQ 中需要拆成多条发送的场景。",
  "这是一段用于触发分段的较长摘要，模拟定时任务新闻正文在 QQ 中需要拆成多条发送的场景。",
  "来源：Reuters https://reuters.com/world/example"
].join("\n");

const formatted = formatScheduledReplyForDelivery("国际新闻简报", rawReply);

assert.match(formatted, /^【定时任务：国际新闻简报】/u);
assert.doesNotMatch(formatted, /https?:\/\//u);
assert.doesNotMatch(formatted, /www\./u);
assert.match(formatted, /来源：Reuters/u);

const chunks = splitScheduledReplyText(formatted, 80);

assert.equal(chunks.length > 1, true);
assert.equal(chunks.every((chunk) => chunk.length <= 80), true);
assert.match(chunks[0], /^【定时任务：国际新闻简报 1\/\d+】/u);
assert.match(chunks[1], /^【定时任务：国际新闻简报 2\/\d+】/u);
assert.doesNotMatch(chunks.join("\n"), /https?:\/\//u);

const multiSessionTask = {
  id: "international-news-brief",
  name: "国际新闻简报",
  enabled: true,
  sessionKey: "private:2096157181",
  sessionKeys: ["private:2096157181", "group:879995722"],
  prompt: "新闻简报"
};

assert.deepEqual(resolveScheduledTaskTargets(multiSessionTask), ["private:2096157181", "group:879995722"]);
assert.equal(isScheduledTaskEnabledForSession(multiSessionTask, "group:879995722"), true);
assert.equal(isScheduledTaskEnabledForSession(multiSessionTask, "group:1"), false);
assert.equal(resolveScheduledTaskTimeoutMs({ ...multiSessionTask, timeoutMs: 300_000 }, 120_000), 300_000);
assert.equal(resolveScheduledTaskTimeoutMs({ ...multiSessionTask, timeoutMs: 0 }, 120_000), 120_000);

console.log("scheduler formatting tests passed");
