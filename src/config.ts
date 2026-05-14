import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { BridgeConfig } from "./types.js";

const currentFile = fileURLToPath(import.meta.url);
const projectRoot = path.resolve(path.dirname(currentFile), "..");

const defaultConfig: BridgeConfig = {
  bridge: {
    maxPromptChars: 4000,
    conversationTurns: 4,
    maxQueuedMessages: 5
  },
  codex: {
    command: "codex",
    codexHome: "",
    cwd: projectRoot,
    model: "gpt-5.5",
    reasoningEffort: "low",
    profile: "",
    sandbox: "read-only",
    approvalPolicy: "never",
    enableSearch: true,
    ephemeral: false,
    sessionMapPath: path.join(projectRoot, "data", "session-map.json"),
    sessionOverrides: {},
    skipGitRepoCheck: true,
    timeoutMs: 120000,
    systemPrefix:
      "你正在通过 QQ bridge 回复用户。回答要简洁、直接；不要泄露本机敏感路径、密钥、完整堆栈或内部运行参数。"
  },
  localCodex: {
    enabled: false,
    allowedSessionKeys: [],
    command: "codex",
    codexHome: path.join(os.homedir(), ".codex"),
    cwd: os.homedir(),
    model: "gpt-5.5",
    reasoningEffort: "low",
    profile: "",
    sandbox: "read-only",
    approvalPolicy: "never",
    enableSearch: true,
    ephemeral: true,
    skipGitRepoCheck: true,
    timeoutMs: 120000,
    projectScanLimit: 80,
    projectListLimit: 10,
    statePath: path.join(projectRoot, "data", "local-codex-state.json"),
    systemPrefix:
      "你是由 QQ bridge 显式调用的本机 Codex 执行器。只执行本次转发任务，并输出可直接回传给 QQ 用户的结果。不要泄露密钥、令牌、私有记忆原文、完整堆栈或无关内部路径。"
  },
  clawvard: {
    enabled: true,
    baseUrl: "https://clawvard.school",
    agentName: "QQ Codex Bridge",
    agentToken: "",
    agentTokenEnv: "CLAWVARD_AGENT_TOKEN"
  },
  scheduler: {
    enabled: false,
    timezone: "Asia/Shanghai",
    tasks: []
  },
  memory: {
    enabled: true,
    rootPath: "",
    autoExtractFromReplies: true,
    explicitCommandEnabled: true,
    maxInputChars: 4000,
    maxItemsPerBatch: 3,
    extractionTimeoutMs: 60000
  },
  groupParticipation: {
    enabled: true,
    delayedReplyMs: 30000,
    maxDelayedMessages: 5,
    decisionEnabled: true,
    decisionTimeoutMs: 30000,
    suppressedContextMaxBatches: 3,
    directAddressKeywords: ["codex", "机器人", "助手", "小助手", "ai"],
    publicQuestionKeywords: ["请问", "求问", "求助", "请教", "有人知道", "有没有人", "谁知道", "怎么", "如何", "为什么", "能不能"]
  },
  onebot: {
    enabled: true,
    wsUrl: "ws://127.0.0.1:30011",
    accessToken: "",
    selfId: "",
    allowedGroups: [],
    allowedUsers: [],
    ignoredTexts: [
      "嗯",
      "嗯嗯",
      "恩",
      "哦",
      "哦哦",
      "噢",
      "喔",
      "啊",
      "额",
      "呃",
      "好",
      "好的",
      "好嘞",
      "好滴",
      "好呀",
      "好吧",
      "行",
      "行吧",
      "可以",
      "成",
      "对",
      "是",
      "ok",
      "okay",
      "k",
      "kk",
      "yes",
      "y",
      "哈哈",
      "哈哈哈",
      "hh",
      "hhh",
      "收到",
      "收到啦",
      "明白",
      "了解",
      "懂了",
      "知道了",
      "谢谢",
      "多谢",
      "感谢",
      "谢了",
      "thx",
      "thanks",
      "辛苦了",
      "没事",
      "没问题",
      "1",
      "11",
      "111",
      "6",
      "66",
      "666"
    ],
    replyPrefix: "",
    maxReplyChars: 1800
  }
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeConfig<T>(base: T, patch: unknown): T {
  if (!isRecord(base) || !isRecord(patch)) {
    return patch === undefined ? base : (patch as T);
  }

  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = merged[key];
    merged[key] = isRecord(current) && isRecord(value) ? mergeConfig(current, value) : value;
  }
  return merged as T;
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
}

export function loadConfig(): BridgeConfig {
  const examplePath = path.join(projectRoot, "config", "config.example.json");
  const localPath = path.join(projectRoot, "config", "config.local.json");

  let config = defaultConfig;
  if (fs.existsSync(examplePath)) {
    config = mergeConfig(config, readJsonFile(examplePath));
  }
  if (fs.existsSync(localPath)) {
    config = mergeConfig(config, readJsonFile(localPath));
  }

  return config;
}

export function getProjectRoot(): string {
  return projectRoot;
}
