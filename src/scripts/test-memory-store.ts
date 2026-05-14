import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseMemoryExtractionResult, QqBridgeMemoryStore } from "../memory-store.js";
import { parseRememberCommand } from "../memory-command.js";
import type { MemorySource } from "../memory-store.js";

const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "qq-bridge-memory-"));
const store = new QqBridgeMemoryStore(rootPath);

const source: MemorySource = {
  sessionKey: "group:42",
  messageType: "group",
  groupId: "42",
  userId: "2096157181"
};

const first = await store.write({
  mode: "explicit",
  source,
  originalText: "记住：Codex 这边一般可被称呼为老弟",
  memories: [{ text: "Codex 这边一般可被称呼为“老弟”。", keywords: ["Codex 称呼", "老弟"] }]
});

assert.equal(first.written, 1);
assert.equal(first.duplicates, 0);

const duplicate = await store.write({
  mode: "explicit",
  source,
  originalText: "记住：Codex 这边一般可被称呼为老弟",
  memories: [{ text: "Codex 这边一般可被称呼为“老弟”。", keywords: ["Codex 称呼", "老弟"] }]
});

assert.equal(duplicate.written, 0);
assert.equal(duplicate.duplicates, 1);

const summary = await fs.readFile(path.join(rootPath, "memory_summary.md"), "utf8");
const registry = await fs.readFile(path.join(rootPath, "MEMORY.md"), "utf8");
const raw = await fs.readFile(path.join(rootPath, "raw_memories.md"), "utf8");

assert.match(summary, /## 自动沉淀记忆/u);
assert.match(summary, /Codex 这边一般可被称呼为“老弟”。/u);
assert.match(registry, /keywords: Codex 称呼, 老弟/u);
assert.match(registry, /desc: Codex 这边一般可被称呼为“老弟”。/u);
assert.match(raw, /mode: explicit/u);
assert.match(raw, /sessionKey: group:42/u);
assert.match(raw, /source: group 42, user 2096157181/u);

assert.deepEqual(parseMemoryExtractionResult('```json\n{"memories":[{"text":"用户喜欢简洁回复。","keywords":["偏好","简洁"]}]}\n```'), [
  { text: "用户喜欢简洁回复。", keywords: ["偏好", "简洁"] }
]);
assert.deepEqual(parseMemoryExtractionResult("{bad json"), []);
assert.deepEqual(parseMemoryExtractionResult('{"memories":[{"text":"   "},{"text":"有效记忆","keywords":"无效"}]}'), [
  { text: "有效记忆", keywords: [] }
]);

assert.equal(parseRememberCommand("/remember Codex 这边叫老弟"), "Codex 这边叫老弟");
assert.equal(parseRememberCommand("记住：Codex 这边叫老弟"), "Codex 这边叫老弟");
assert.equal(parseRememberCommand("新增记忆: Codex 这边叫老弟"), "Codex 这边叫老弟");
assert.equal(parseRememberCommand("普通聊天"), undefined);
assert.equal(parseRememberCommand("/remember"), "");

console.log("memory store tests passed");
