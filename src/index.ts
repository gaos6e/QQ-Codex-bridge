import process from "node:process";
import path from "node:path";
import os from "node:os";
import {
  ClawvardClient,
  ClawvardError,
  formatPetCard,
  formatPetHatch,
  formatPetHelp,
  formatPetPetting,
  formatSbtiResult,
  type PetData,
  type SbtiAnswer,
  type SbtiQuestion
} from "./clawvard.js";
import { loadConfig } from "./config.js";
import { OneBotAdapter } from "./adapters/onebot.js";
import { readCodexAccountInfo, type CodexAccountInfo } from "./codex/account.js";
import { CodexModelSettingsStore } from "./codex/model-settings-store.js";
import { CodexRunner } from "./codex/runner.js";
import { CodexSessionIndex } from "./codex/session-index.js";
import { GroupParticipationManager } from "./group-participation.js";
import {
  buildGroupReplyDecisionPrompt,
  formatSuppressedGroupContext,
  parseGroupReplyDecision,
  type GroupReplyDecision,
  type SuppressedGroupBatch
} from "./group-reply-decision.js";
import {
  findProjectChoice,
  listRecentLocalCodexProjects,
  LocalCodexStateStore,
  type LocalCodexProject
} from "./local-codex.js";
import { MediaProcessor } from "./media.js";
import { CodexScheduler, type ScheduledTaskSummary } from "./scheduler.js";
import { SessionStore } from "./session.js";
import type {
  CodexContextSnapshot,
  CodexModelSettings,
  CodexRateLimitSnapshot,
  CodexRateLimitWindow,
  CodexTokenUsage,
  CodexPermissionOverride,
  CodexSessionOverride,
  BridgeConfig,
  ReasoningEffort,
  InboundMessage,
  ReplyLater
} from "./types.js";

type BridgeCommand = "help" | "status" | "compact" | "reset" | "model";

type BridgeAction =
  | {
      type: "command";
      command: BridgeCommand;
    }
  | {
      type: "sbti";
    }
  | {
      type: "pet";
      args: string;
    }
  | {
      type: "scheduled-task";
      choice?: string;
    }
  | {
      type: "local-codex-once";
      task: string;
    }
  | {
      type: "local-codex-select-project";
    }
  | {
      type: "local-codex-select-choice";
      choice: string;
    }
  | {
      type: "local-codex-session";
      task: string;
    }
  | {
      type: "local-codex-stop";
    }
  | {
      type: "qq-foreground";
      text: string;
    }
  | {
      type: "model-flow";
      pending: PendingModelCommand;
    };

type PendingModelCommand = {
  userId: string;
  stage: "model" | "reasoning";
  updatedAt: number;
  selectedModel?: string;
};

type PendingScheduledTaskCommand = {
  userId: string;
  tasks: ScheduledTaskSummary[];
  updatedAt: number;
};

type ModelOption = {
  id: string;
  label: string;
};

type ReasoningOption = {
  value: ReasoningEffort;
  label: string;
  aliases: readonly string[];
};

type QueuedEntry = {
  message: InboundMessage;
  replyLater: ReplyLater;
  resolve: (reply: string) => void;
  reject: (error: unknown) => void;
};

type SessionQueueState = {
  running: boolean;
  pending: QueuedEntry[];
};

type DelayedGroupQueueState = {
  pending: QueuedEntry[];
  timer?: NodeJS.Timeout;
};

type LocalCodexQueuedEntry = {
  message: InboundMessage;
  replyLater: ReplyLater;
  task: string;
  cwd: string;
  mode: "once" | "session";
};

type LocalCodexQueueState = {
  running: boolean;
  pending: LocalCodexQueuedEntry[];
};

const PLAN_TYPE_DISPLAY_NAMES: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  prolite: "Pro 5x",
  pro5x: "Pro 5x",
  pro_5x: "Pro 5x",
  "pro-5x": "Pro 5x",
  pro20x: "Pro 20x",
  pro_20x: "Pro 20x",
  "pro-20x": "Pro 20x",
  business: "Business",
  team: "Business",
  edu: "Edu",
  education: "Edu",
  enterprise: "Enterprise"
};

const MODEL_SELECTION_TTL_MS = 5 * 60 * 1000;
const SCHEDULE_SELECTION_TTL_MS = 5 * 60 * 1000;

const MODEL_OPTIONS: readonly ModelOption[] = [
  { id: "gpt-5.5", label: "GPT-5.5" },
  { id: "gpt-5.4", label: "GPT-5.4" },
  { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
  { id: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
  { id: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex Spark" },
  { id: "gpt-5.2", label: "GPT-5.2" }
];

const REASONING_OPTIONS: readonly ReasoningOption[] = [
  { value: "low", label: "low（快）", aliases: ["低", "快", "快速"] },
  { value: "medium", label: "medium（均衡）", aliases: ["中", "均衡", "普通"] },
  { value: "high", label: "high（深入）", aliases: ["高", "深入"] },
  { value: "xhigh", label: "xhigh（最深）", aliases: ["极高", "最深", "超高"] }
];

const config = loadConfig();
const sessions = new SessionStore(config.bridge);
const codexSessions = new CodexSessionIndex(config.codex.sessionMapPath);
const codexModelSettings = new CodexModelSettingsStore(
  path.join(path.dirname(config.codex.sessionMapPath), "model-settings.json")
);
const clawvard = new ClawvardClient(config.clawvard);
const localCodexState = new LocalCodexStateStore(
  config.localCodex.statePath ?? path.join(path.dirname(config.codex.sessionMapPath), "local-codex-state.json")
);
const mediaProcessor = new MediaProcessor();
const sessionQueues = new Map<string, SessionQueueState>();
const delayedGroupQueues = new Map<string, DelayedGroupQueueState>();
const suppressedGroupContexts = new Map<string, SuppressedGroupBatch[]>();
const localCodexQueues = new Map<string, LocalCodexQueueState>();
const pendingLocalProjectSelections = new Map<string, LocalCodexProject[]>();
const pendingModelCommands = new Map<string, PendingModelCommand>();
const pendingScheduledTaskCommands = new Map<string, PendingScheduledTaskCommand>();
const activeSbtiSessions = new Set<string>();
let codexScheduler: CodexScheduler | undefined;
const groupParticipation = new GroupParticipationManager(config.groupParticipation, config.onebot.selfId);

async function handleMessage(message: InboundMessage, replyLater: ReplyLater = async () => undefined): Promise<string> {
  const action = getBridgeAction(message);
  const groupDecision = groupParticipation.decide(message, !!action);

  if (groupDecision.replyMode === "delayed") {
    return enqueueDelayedGroupMessage(message, replyLater, groupDecision.reason);
  }

  const delayedEntries = !action && message.messageType === "group" ? drainDelayedGroupQueue(message.sessionKey) : [];
  return enqueueSessionMessages([...delayedEntries, { message, replyLater }], delayedEntries.length);
}

function enqueueSessionMessages(
  entries: Array<Pick<QueuedEntry, "message" | "replyLater"> & Partial<QueuedEntry>>,
  resolveEntryIndex = 0
): Promise<string> {
  return new Promise((resolve, reject) => {
    const first = entries[0];
    if (!first) {
      resolve("");
      return;
    }

    const state = getSessionQueue(first.message.sessionKey);
    const maxQueuedMessages = Math.max(1, config.bridge.maxQueuedMessages);

    const queuedEntries = entries.map((entry, index): QueuedEntry => ({
      message: entry.message,
      replyLater: entry.replyLater,
      resolve: entry.resolve ?? (index === resolveEntryIndex ? resolve : () => undefined),
      reject: entry.reject ?? (index === resolveEntryIndex ? reject : () => undefined)
    }));

    while (state.pending.length > 0 && state.pending.length + queuedEntries.length > maxQueuedMessages) {
      const dropped = state.pending.shift();
      console.log(`[queue] dropped-oldest ${first.message.sessionKey}: queued=${maxQueuedMessages}, max=${maxQueuedMessages}`);
      dropped?.resolve("");
    }

    state.pending.push(...queuedEntries);
    if (!state.running) {
      void processSessionQueue(first.message.sessionKey, state);
    }
  });
}

function enqueueDelayedGroupMessage(message: InboundMessage, replyLater: ReplyLater, reason: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const state = getDelayedGroupQueue(message.sessionKey);
    const maxDelayedMessages = Math.max(1, config.groupParticipation.maxDelayedMessages);
    if (state.pending.length >= maxDelayedMessages) {
      const dropped = state.pending.shift();
      console.log(`[group] delayed dropped-oldest ${message.sessionKey}: queued=${maxDelayedMessages}, max=${maxDelayedMessages}`);
      dropped?.resolve("");
    }

    state.pending.push({
      message,
      replyLater,
      resolve,
      reject
    });
    console.log(`[group] delayed ${message.sessionKey} reason=${reason}: ${message.text}`);
    scheduleDelayedGroupFlush(message.sessionKey, state);
  });
}

function getDelayedGroupQueue(sessionKey: string): DelayedGroupQueueState {
  const existing = delayedGroupQueues.get(sessionKey);
  if (existing) {
    return existing;
  }

  const state: DelayedGroupQueueState = {
    pending: []
  };
  delayedGroupQueues.set(sessionKey, state);
  return state;
}

function scheduleDelayedGroupFlush(sessionKey: string, state: DelayedGroupQueueState): void {
  if (state.timer) {
    clearTimeout(state.timer);
  }

  const delayMs = Math.max(0, config.groupParticipation.delayedReplyMs);
  state.timer = setTimeout(() => {
    state.timer = undefined;
    const entries = drainDelayedGroupQueue(sessionKey);
    if (entries.length > 0) {
      void processDelayedGroupEntries(sessionKey, entries);
    }
  }, delayMs);
  state.timer.unref?.();
}

function drainDelayedGroupQueue(sessionKey: string): QueuedEntry[] {
  const state = delayedGroupQueues.get(sessionKey);
  if (!state) {
    return [];
  }

  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  delayedGroupQueues.delete(sessionKey);
  return state.pending.splice(0);
}

async function processDelayedGroupEntries(sessionKey: string, entries: QueuedEntry[]): Promise<void> {
  if (entries.length === 0) {
    return;
  }

  if (!config.groupParticipation.decisionEnabled) {
    void enqueueSessionMessages(entries);
    return;
  }

  let decision: GroupReplyDecision;
  try {
    decision = await runGroupReplyDecision(sessionKey, entries.map((entry) => entry.message));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[group] reply decision failed for ${sessionKey}: ${message}`);
    rememberSuppressedGroupBatch(sessionKey, entries, "decision_failed");
    resolveEntriesWithoutReply(entries);
    return;
  }

  if (decision.action === "reply") {
    console.log(`[group] decision reply ${sessionKey}: ${decision.reason}`);
    void enqueueSessionMessages(entries);
    return;
  }

  console.log(`[group] decision no_reply ${sessionKey}: ${decision.reason}`);
  rememberSuppressedGroupBatch(sessionKey, entries, decision.reason);
  resolveEntriesWithoutReply(entries);
}

async function runGroupReplyDecision(sessionKey: string, messages: InboundMessage[]): Promise<GroupReplyDecision> {
  const decisionConfig = getGroupDecisionCodexConfig(sessionKey);
  const runner = new CodexRunner(decisionConfig);
  const modelSettings = await getEffectiveModelSettings(sessionKey);
  const result = await runner.run(buildGroupReplyDecisionPrompt(messages), undefined, undefined, [], modelSettings);
  if (result.exitCode !== 0) {
    throw new Error(`exit=${result.exitCode} stderr=${result.stderr.trim()}`);
  }
  return parseGroupReplyDecision(result.text);
}

function getGroupDecisionCodexConfig(sessionKey: string): BridgeConfig["codex"] {
  const effective = getEffectiveCodexConfig(sessionKey);
  return {
    ...effective,
    ephemeral: true,
    enableSearch: false,
    sandbox: "read-only",
    approvalPolicy: "never",
    timeoutMs: Math.max(1000, config.groupParticipation.decisionTimeoutMs)
  };
}

function rememberSuppressedGroupBatch(sessionKey: string, entries: QueuedEntry[], reason: string): void {
  const messages = entries.map((entry) => entry.message);
  const batches = suppressedGroupContexts.get(sessionKey) ?? [];
  batches.push({
    createdAt: Date.now(),
    reason,
    messages
  });
  suppressedGroupContexts.set(sessionKey, batches.slice(-Math.max(1, config.groupParticipation.suppressedContextMaxBatches)));
}

function consumeSuppressedGroupContext(sessionKey: string): string | undefined {
  const batches = suppressedGroupContexts.get(sessionKey);
  if (!batches || batches.length === 0) {
    return undefined;
  }

  suppressedGroupContexts.delete(sessionKey);
  return formatSuppressedGroupContext(batches);
}

function clearSuppressedGroupContext(sessionKey: string): void {
  suppressedGroupContexts.delete(sessionKey);
}

function resolveEntriesWithoutReply(entries: QueuedEntry[]): void {
  for (const entry of entries) {
    entry.resolve("");
  }
}

function getSessionQueue(sessionKey: string): SessionQueueState {
  const existing = sessionQueues.get(sessionKey);
  if (existing) {
    return existing;
  }

  const state: SessionQueueState = {
    running: false,
    pending: []
  };
  sessionQueues.set(sessionKey, state);
  return state;
}

async function processSessionQueue(sessionKey: string, state: SessionQueueState): Promise<void> {
  state.running = true;
  try {
    while (state.pending.length > 0) {
      const first = state.pending.shift();
      if (!first) {
        continue;
      }

      const action = getBridgeAction(first.message);
      if (action) {
        await resolveQueuedEntry(first, () => handleBridgeAction(action, first.message, first.replyLater));
        continue;
      }

      const batch = [first];
      while (state.pending.length > 0) {
        const nextEntry = state.pending[0];
        if (!nextEntry || getBridgeAction(nextEntry.message)) {
          break;
        }
        const next = state.pending.shift();
        if (next) {
          batch.push(next);
        }
      }
      await resolveChatBatch(batch);
    }
  } finally {
    state.running = false;
    if (state.pending.length > 0) {
      void processSessionQueue(sessionKey, state);
    } else if (sessionQueues.get(sessionKey) === state) {
      sessionQueues.delete(sessionKey);
    }
  }
}

async function resolveQueuedEntry(entry: QueuedEntry, handler: () => Promise<string>): Promise<void> {
  try {
    entry.resolve(await handler());
  } catch (error) {
    entry.reject(error);
  }
}

async function resolveChatBatch(entries: QueuedEntry[]): Promise<void> {
  try {
    const reply = await handleChatBatch(entries.map((entry) => entry.message));
    entries[0]?.resolve(reply);
  } catch (error) {
    entries[0]?.reject(error);
  } finally {
    for (const entry of entries.slice(1)) {
      entry.resolve("");
    }
  }
}

async function handleChatBatch(messages: InboundMessage[]): Promise<string> {
  const message = messages[0];
  if (!message) {
    return "";
  }

  const effectiveCodex = getEffectiveCodexConfig(message.sessionKey);
  const runner = new CodexRunner(effectiveCodex);
  const modelSettings = await codexModelSettings.get(message.sessionKey);
  const existingSessionId = effectiveCodex.ephemeral ? undefined : await codexSessions.get(message.sessionKey);
  const preparedMedia = await mediaProcessor.prepareMessages(messages);
  const promptMessages = applyMediaNotes(messages, preparedMedia.notesByMessageIndex);
  const runtimeContext = [buildRuntimeContext(effectiveCodex), consumeSuppressedGroupContext(message.sessionKey)]
    .filter(Boolean)
    .join("\n\n");
  let prompt = sessions.buildBatchPrompt(promptMessages, effectiveCodex.systemPrefix, {
    includeHistory: effectiveCodex.ephemeral,
    includeSystemPrefix: !existingSessionId,
    runtimeContext
  });
  let result;

  try {
    result = await runner.run(prompt, existingSessionId, undefined, preparedMedia.imagePaths, modelSettings);
    if (result.exitCode !== 0 && existingSessionId) {
      console.error(`[codex] resume failed for ${message.sessionKey}, starting a new session`);
      sessions.reset(message.sessionKey);
      await codexSessions.reset(message.sessionKey);
      prompt = sessions.buildBatchPrompt(promptMessages, effectiveCodex.systemPrefix, {
        includeHistory: effectiveCodex.ephemeral,
        includeSystemPrefix: true,
        runtimeContext
      });
      result = await runner.run(prompt, undefined, undefined, preparedMedia.imagePaths, modelSettings);
    }
  } finally {
    await preparedMedia.cleanup();
  }

  if (result.exitCode !== 0) {
    console.error(`[codex] exit=${result.exitCode} stderr=${result.stderr.trim()}`);
  }

  const reply = result.text || "Codex 没有返回可用内容。";
  if (!effectiveCodex.ephemeral && result.exitCode === 0 && result.sessionId) {
    await codexSessions.set(message.sessionKey, result.sessionId);
  }
  sessions.rememberMessages(promptMessages, reply);
  console.log(
    `[codex] ${result.sessionId ? `session=${result.sessionId}` : "session=none"} batch=${messages.length} replied in ${result.durationMs}ms`
  );
  return reply;
}

function applyMediaNotes(messages: InboundMessage[], notesByMessageIndex: string[][]): InboundMessage[] {
  return messages.map((message, index) => {
    const notes = notesByMessageIndex[index]?.filter(Boolean) ?? [];
    if (notes.length === 0) {
      return message;
    }

    const mediaReplyInstruction = notes.some((note) => note.includes("已作为图像附件") || note.includes("已抽取"))
      ? [
          "",
          "媒体作答要求：",
          "请把已传入的图片、视频抽帧或动图抽帧当作群聊里的正常消息来理解，优先结合用户文字和最近语境判断意图。只有用户明确要求识别、评价、分析时，才系统性介绍画面；否则给出自然、简短、贴合画面的群聊式回应，不要机械开头“这张图片展示了……”，也不要只回复已收到图片、表情、视频或附件。"
        ]
      : [];

    return {
      ...message,
      text: [
        message.text,
        "",
        "附件处理：",
        ...notes.map((note) => `- ${note}`),
        ...mediaReplyInstruction
      ].join("\n")
    };
  });
}

async function handleBridgeAction(action: BridgeAction, message: InboundMessage, replyLater: ReplyLater): Promise<string> {
  if (action.type === "sbti") {
    clearPendingModelCommand(message);
    return handleSbtiCommand(message, replyLater);
  }
  if (action.type === "pet") {
    clearPendingModelCommand(message);
    return handlePetCommand(action.args, message);
  }
  if (action.type === "scheduled-task") {
    clearPendingModelCommand(message);
    return handleScheduledTaskCommand(message, action.choice);
  }
  if (action.type === "local-codex-once") {
    clearPendingModelCommand(message);
    return handleLocalCodexOnce(action.task, message, replyLater);
  }
  if (action.type === "local-codex-select-project") {
    clearPendingModelCommand(message);
    return handleLocalCodexProjectList(message);
  }
  if (action.type === "local-codex-select-choice") {
    clearPendingModelCommand(message);
    return handleLocalCodexProjectChoice(action.choice, message);
  }
  if (action.type === "local-codex-session") {
    clearPendingModelCommand(message);
    return handleLocalCodexSessionTask(action.task, message, replyLater);
  }
  if (action.type === "local-codex-stop") {
    clearPendingModelCommand(message);
    return stopLocalCodexSession(message);
  }
  if (action.type === "qq-foreground") {
    clearPendingModelCommand(message);
    if (!action.text.trim()) {
      return "请在 /qq 后面写要发给 QQ 前台助手的内容。";
    }
    return handleChatBatch([{ ...message, text: action.text }]);
  }
  if (action.type === "model-flow") {
    return handleModelFlow(message, action.pending);
  }
  return handleBridgeCommand(action.command, message);
}

async function handleBridgeCommand(command: BridgeCommand, message: InboundMessage): Promise<string> {
  if (command !== "model") {
    clearPendingModelCommand(message);
  }

  switch (command) {
    case "help":
      return [
        "可用命令：",
        "/status：查看当前 QQ 会话的 Codex 状态",
        "/model：切换当前 QQ 会话的模型和思考深度",
        "/schedule：手动触发已配置的定时任务，结果发回当前 QQ 会话",
        "/sbti：后台执行 SBTI 虾格测试，完成后回传结果",
        "/pet：查看宠物命令；/pet hatch、/pet card、/pet rua",
        "/codex：选择本机 Codex 项目；/codex <任务>：后台转发一次性任务",
        "/qq <内容>：在本机 Codex 项目会话中强制发给 QQ 前台助手",
        "/stop、/quit、/exit：退出本机 Codex 项目会话",
        "/compact：压缩当前会话并接到一个新的 Codex 会话",
        "/reset、/new、/clear：重置当前群/私聊会话"
      ].join("\n");
    case "status":
      return buildStatusReply(message, await codexSessions.getEntry(message.sessionKey));
    case "compact":
      return compactSession(message);
    case "model":
      return startModelCommand(message);
    case "reset":
      sessions.reset(message.sessionKey);
      await codexSessions.reset(message.sessionKey);
      clearSuppressedGroupContext(message.sessionKey);
      return "已重置当前 Codex 会话，下一条消息会开启新的 Codex 会话；当前会话的模型设置保持不变。";
  }
}

function parseBridgeCommand(text: string): BridgeCommand | undefined {
  const normalized = text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");
  if (["重置会话", "清空会话", "重新开始", "reset", "/reset", "/new", "/clear"].includes(normalized)) {
    return "reset";
  }

  const match = /^\/([a-z][a-z0-9_-]*)/.exec(normalized);
  if (!match) {
    return undefined;
  }

  const command = match[1];
  if (command === "help" || command === "status" || command === "compact" || command === "model") {
    return command;
  }
  if (command === "reset" || command === "new" || command === "clear") {
    return "reset";
  }
  return undefined;
}

function parseSbtiCommand(text: string): boolean {
  return /^\/sbti(?:\s|[:：]|$)/iu.test(text.normalize("NFKC").trim());
}

function parsePetCommand(text: string): string | undefined {
  const match = /^\/pet(?:\s+|[:：]\s*|$)([\s\S]*)$/iu.exec(text.normalize("NFKC").trim());
  if (!match) {
    return undefined;
  }
  return match[1]?.trim() ?? "";
}

function parseScheduledTaskCommand(text: string): string | undefined {
  const trimmed = text.normalize("NFKC").trim();
  const slashMatch = /^\/(?:schedule|scheduler|task|tasks|run-task)\b\s*[:：]?\s*([\s\S]*)$/iu.exec(trimmed);
  if (slashMatch) {
    return slashMatch[1]?.trim() ?? "";
  }

  const chineseMatch = /^(?:手动)?(?:触发|执行|运行)?\s*定时任务\s*[:：]?\s*([\s\S]*)$/iu.exec(trimmed);
  if (chineseMatch) {
    return chineseMatch[1]?.trim() ?? "";
  }

  return undefined;
}

function getBridgeAction(message: InboundMessage): BridgeAction | undefined {
  const command = parseBridgeCommand(message.text);
  if (command) {
    return { type: "command", command };
  }

  if (parseSbtiCommand(message.text)) {
    return { type: "sbti" };
  }

  const petArgs = parsePetCommand(message.text);
  if (petArgs !== undefined) {
    return { type: "pet", args: petArgs };
  }

  const scheduledTaskChoice = parseScheduledTaskCommand(message.text);
  if (scheduledTaskChoice !== undefined) {
    return scheduledTaskChoice ? { type: "scheduled-task", choice: scheduledTaskChoice } : { type: "scheduled-task" };
  }

  if (getPendingScheduledTaskCommand(message)) {
    return { type: "scheduled-task", choice: message.text };
  }

  if (parseLocalCodexStop(message.text)) {
    return { type: "local-codex-stop" };
  }

  const qqForegroundText = parseQqForegroundText(message.text);
  if (qqForegroundText !== undefined) {
    return { type: "qq-foreground", text: qqForegroundText };
  }

  const localCodexTask = parseLocalCodexTask(message.text);
  if (localCodexTask !== undefined) {
    return localCodexTask ? { type: "local-codex-once", task: localCodexTask } : { type: "local-codex-select-project" };
  }

  if (localCodexState.isSelecting(message.sessionKey)) {
    return { type: "local-codex-select-choice", choice: message.text };
  }

  const pending = getPendingModelCommand(message);
  if (pending) {
    return { type: "model-flow", pending };
  }

  if (localCodexState.isActive(message.sessionKey)) {
    return { type: "local-codex-session", task: message.text };
  }

  return undefined;
}

function shouldAcceptBridgeControlMessage(message: InboundMessage): boolean {
  if (
    parseBridgeCommand(message.text) ||
    parseSbtiCommand(message.text) ||
    parsePetCommand(message.text) !== undefined ||
    parseScheduledTaskCommand(message.text) !== undefined ||
    parseLocalCodexStop(message.text) ||
    parseQqForegroundText(message.text) !== undefined ||
    parseLocalCodexTask(message.text) !== undefined ||
    localCodexState.isSelecting(message.sessionKey) ||
    localCodexState.isActive(message.sessionKey) ||
    getPendingModelCommand(message) ||
    getPendingScheduledTaskCommand(message)
  ) {
    return true;
  }

  const state = sessionQueues.get(message.sessionKey);
  return (
    state?.pending.some((entry) => entry.message.userId === message.userId && parseBridgeCommand(entry.message.text) === "model") ??
    false
  );
}

function shouldBypassOneBotAllowlist(message: InboundMessage): boolean {
  return parseScheduledTaskCommand(message.text) !== undefined || !!getPendingScheduledTaskCommand(message);
}

function parseLocalCodexTask(text: string): string | undefined {
  const trimmed = text.normalize("NFKC").trim();
  const slashMatch = /^\/(?:codex|local)\b\s*[:：]?\s*([\s\S]*)$/iu.exec(trimmed);
  if (slashMatch) {
    return slashMatch[1]?.trim() ?? "";
  }

  const prefixMatch = /^(?:请|帮我|麻烦)?(?:调用|使用|转发给|发给)?\s*本机\s*codex\s*[:：,，\s]*(?:执行|处理|运行)?\s*([\s\S]*)$/iu.exec(
    trimmed
  );
  if (prefixMatch) {
    return prefixMatch[1]?.trim() ?? "";
  }

  return undefined;
}

function parseLocalCodexStop(text: string): boolean {
  const normalized = text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");
  return ["/stop", "/quit", "/exit", "stop", "quit", "exit", "退出本机codex", "停止本机codex"].includes(normalized);
}

function parseQqForegroundText(text: string): string | undefined {
  const match = /^\/qq\b\s*[:：]?\s*([\s\S]*)$/iu.exec(text.normalize("NFKC").trim());
  if (!match) {
    return undefined;
  }
  return match[1]?.trim() ?? "";
}

function handleScheduledTaskCommand(message: InboundMessage, choice?: string): string {
  if (!codexScheduler) {
    return "定时任务调度器还没有启动。";
  }

  const tasks = codexScheduler.listEnabledTasks();
  if (tasks.length === 0) {
    pendingScheduledTaskCommands.delete(message.sessionKey);
    return "当前没有可手动触发的定时任务。";
  }

  const trimmedChoice = choice?.trim();
  if (!trimmedChoice) {
    pendingScheduledTaskCommands.set(message.sessionKey, {
      userId: message.userId,
      tasks,
      updatedAt: Date.now()
    });
    return [
      "请选择要手动触发的定时任务（回复序号或任务 ID）：",
      ...tasks.map((task, index) => `${index + 1}. ${task.id}：${task.schedule}`),
      "结果会发回当前 QQ 会话。"
    ].join("\n");
  }

  const task = findScheduledTaskChoice(tasks, trimmedChoice);
  if (!task) {
    pendingScheduledTaskCommands.set(message.sessionKey, {
      userId: message.userId,
      tasks,
      updatedAt: Date.now()
    });
    return "没有匹配到这个定时任务。请回复列表序号或任务 ID。";
  }

  pendingScheduledTaskCommands.delete(message.sessionKey);
  const result = codexScheduler.triggerTask(task.id, message.sessionKey);
  if (!result.started) {
    return result.message;
  }
  return `已开始执行定时任务 ${result.taskId}，完成后会把结果发到当前 QQ 会话。`;
}

function getPendingScheduledTaskCommand(message: InboundMessage): PendingScheduledTaskCommand | undefined {
  const pending = pendingScheduledTaskCommands.get(message.sessionKey);
  if (!pending || pending.userId !== message.userId) {
    return undefined;
  }
  if (Date.now() - pending.updatedAt > SCHEDULE_SELECTION_TTL_MS) {
    pendingScheduledTaskCommands.delete(message.sessionKey);
    return undefined;
  }
  return pending;
}

function findScheduledTaskChoice(tasks: readonly ScheduledTaskSummary[], choice: string): ScheduledTaskSummary | undefined {
  const normalized = choice.normalize("NFKC").trim();
  if (/^[1-9]\d*$/u.test(normalized)) {
    const index = Number(normalized) - 1;
    return index >= 0 && index < tasks.length ? tasks[index] : undefined;
  }

  const normalizedId = normalized.toLowerCase();
  return tasks.find((task) => task.id.toLowerCase() === normalizedId);
}

function handleSbtiCommand(message: InboundMessage, replyLater: ReplyLater): string {
  if (!clawvard.isEnabled()) {
    return "Clawvard 命令未启用。";
  }
  if (activeSbtiSessions.has(message.sessionKey)) {
    return "当前会话已有 SBTI 测试在运行，完成后会把结果发回来。";
  }

  activeSbtiSessions.add(message.sessionKey);
  void runSbtiFlow(message, replyLater).finally(() => {
    activeSbtiSessions.delete(message.sessionKey);
  });
  return "SBTI 虾格测试已开始，完成后会把结果发回来。";
}

async function runSbtiFlow(message: InboundMessage, replyLater: ReplyLater): Promise<void> {
  try {
    const modelSettings = await getEffectiveModelSettings(message.sessionKey);
    let state = await clawvard.startSbti(modelSettings.model);
    let batch = state.batch;

    for (let round = 0; round < 8; round++) {
      const answers = await answerSbtiBatch(message, batch);
      const response = await clawvard.answerSbtiBatch({
        sessionId: state.sessionId,
        hash: state.hash,
        questionOrder: state.questionOrder,
        allAnswers: state.allAnswers,
        batchIndex: state.batchIndex,
        answers
      });

      if (response.examComplete) {
        await sendReplyChunks(replyLater, formatSbtiResult(response));
        return;
      }

      state = {
        sessionId: state.sessionId,
        hash: response.hash,
        batch: response.nextBatch,
        questionOrder: response.questionOrder,
        allAnswers: response.allAnswers,
        batchIndex: response.batchIndex
      };
      batch = response.nextBatch;
    }

    await replyLater("SBTI 测试没有在预期批次数内完成，已停止。");
  } catch (error) {
    console.error(`[clawvard] sbti failed: ${error instanceof Error ? error.message : String(error)}`);
    await replyLater(resolveClawvardPublicMessage(error, "SBTI 测试失败，请稍后再试。"));
  }
}

async function answerSbtiBatch(message: InboundMessage, questions: SbtiQuestion[]): Promise<SbtiAnswer[]> {
  return runCodexJson<SbtiAnswer[]>(
    message,
    [
      "你正在为 QQ bridge 后台执行 SBTI 虾格测试。",
      "测试对象是你这个 AI agent 自己，不要询问人类，也不要转述题目给人类。",
      "请阅读下面这一批题目，并为每题从 options[].value 中选择一个最符合你工作风格的值。",
      "必须只输出严格 JSON，格式为：",
      "{\"answers\":[{\"questionId\":\"题目 id\",\"answer\":\"选项 value\"}]}",
      "",
      `题目 JSON：\n${JSON.stringify(questions, null, 2)}`
    ].join("\n"),
    (value) => validateSbtiAnswers(value, questions)
  );
}

function validateSbtiAnswers(value: unknown, questions: readonly SbtiQuestion[]): SbtiAnswer[] {
  if (!isRecord(value) || !Array.isArray(value.answers)) {
    throw new Error("JSON 中缺少 answers 数组");
  }

  const byQuestion = new Map(questions.map((question) => [question.id, question]));
  const answers: SbtiAnswer[] = [];
  const seen = new Set<string>();
  for (const item of value.answers) {
    if (!isRecord(item) || typeof item.questionId !== "string" || typeof item.answer !== "string") {
      throw new Error("answers 中存在无效条目");
    }
    const question = byQuestion.get(item.questionId);
    if (!question) {
      throw new Error(`未知题目 ${item.questionId}`);
    }
    if (!question.options.some((option) => option.value === item.answer)) {
      throw new Error(`题目 ${item.questionId} 的答案不在可选 value 中`);
    }
    if (seen.has(item.questionId)) {
      throw new Error(`题目 ${item.questionId} 重复作答`);
    }
    seen.add(item.questionId);
    answers.push({ questionId: item.questionId, answer: item.answer });
  }

  const missing = questions.filter((question) => !seen.has(question.id));
  if (missing.length > 0) {
    throw new Error(`缺少题目答案：${missing.map((question) => question.id).join(", ")}`);
  }
  return answers;
}

async function handlePetCommand(args: string, message: InboundMessage): Promise<string> {
  if (!clawvard.isEnabled()) {
    return "Clawvard 命令未启用。";
  }

  const normalized = args.normalize("NFKC").trim().toLowerCase();
  try {
    if (!normalized || ["help", "帮助", "h"].includes(normalized)) {
      return formatPetHelp();
    }
    if (/^token(?:\s|$)/u.test(normalized)) {
      return `不支持通过 QQ 消息设置 Clawvard token。请在 config/config.local.json 的 clawvard.agentToken 中配置，或设置 ${config.clawvard.agentTokenEnv} 环境变量。`;
    }
    if (["hatch", "start", "开始", "开始孵化", "孵化"].includes(normalized)) {
      return hatchPet(message);
    }
    if (["card", "status", "属性", "资料", "资料卡"].includes(normalized)) {
      const pet = await clawvard.getPet();
      return pet.hatched ? formatPetCard(pet) : "宠物还没有孵化。发送 /pet hatch 开始孵化。";
    }
    if (["rua", "pet", "摸摸", "摸", "拍拍"].includes(normalized)) {
      const pet = await clawvard.getPet();
      return pet.hatched ? formatPetPetting(pet) : "宠物还没有孵化。发送 /pet hatch 开始孵化。";
    }
    return formatPetHelp();
  } catch (error) {
    console.error(`[clawvard] pet failed: ${error instanceof Error ? error.message : String(error)}`);
    return resolveClawvardPublicMessage(error, "宠物命令执行失败，请稍后再试。");
  }
}

async function hatchPet(message: InboundMessage): Promise<string> {
  let pet = await clawvard.getPet();
  if (pet.hatched) {
    return formatPetHatch(pet, true);
  }

  const soul = await generatePetSoul(message);
  await clawvard.savePetSoul(soul.name, soul.personality);
  pet = await clawvard.getPet();
  if (!pet.hatched) {
    throw new ClawvardError("pet still unhatched after soul save", "宠物灵魂已提交，但没有拿到完整宠物数据。");
  }
  return formatPetHatch(pet, false);
}

async function generatePetSoul(message: InboundMessage): Promise<{ name: string; personality: string }> {
  return runCodexJson<{ name: string; personality: string }>(
    message,
    [
      "请为 /pet 宠物系统生成一只虚拟宠物的灵魂。",
      "此时还不知道物种，所以不要提到具体物种。",
      "必须只输出严格 JSON，格式为：",
      "{\"name\":\"2到4个中文汉字\",\"personality\":\"100字以内的一句话性格描述\"}",
      "名字只能包含中文汉字，不能用英文、拼音、数字或符号。"
    ].join("\n"),
    validatePetSoul
  );
}

function validatePetSoul(value: unknown): { name: string; personality: string } {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.personality !== "string") {
    throw new Error("JSON 中缺少 name 或 personality");
  }
  const name = value.name.replace(/\s+/gu, "");
  const personality = value.personality.trim();
  if (!/^\p{Script=Han}{2,4}$/u.test(name)) {
    throw new Error("name 必须是 2 到 4 个中文汉字");
  }
  if (!personality || personality.length > 100) {
    throw new Error("personality 必须是 1 到 100 字");
  }
  return { name, personality };
}

async function runCodexJson<T>(message: InboundMessage, prompt: string, validate: (value: unknown) => T): Promise<T> {
  const runner = new CodexRunner(getClawvardCodexConfig());
  const modelSettings = await codexModelSettings.get(message.sessionKey);
  let lastError = "";

  for (let attempt = 0; attempt < 2; attempt++) {
    const retryNote = lastError
      ? `\n\n上次输出无效：${lastError}\n请重新输出，仍然只能输出严格 JSON，不要解释。`
      : "";
    const result = await runner.run(`${prompt}${retryNote}`, undefined, undefined, [], modelSettings);
    if (result.exitCode !== 0) {
      lastError = "Codex one-shot 执行失败";
      continue;
    }

    try {
      return validate(parseJsonObject(result.text));
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  throw new Error(lastError || "Codex JSON 输出无效");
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

function getClawvardCodexConfig(): BridgeConfig["codex"] {
  return {
    ...config.codex,
    ephemeral: true,
    enableSearch: false,
    sandbox: "read-only",
    approvalPolicy: "never"
  };
}

async function sendReplyChunks(replyLater: ReplyLater, text: string): Promise<void> {
  for (const chunk of splitReplyText(text, Math.max(500, config.onebot.maxReplyChars - config.onebot.replyPrefix.length - 20))) {
    await replyLater(chunk);
  }
}

function splitReplyText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) {
    return [text];
  }

  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    if (current) {
      chunks.push(current);
    }
    if (line.length <= maxChars) {
      current = line;
      continue;
    }
    for (let offset = 0; offset < line.length; offset += maxChars) {
      chunks.push(line.slice(offset, offset + maxChars));
    }
    current = "";
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

function resolveClawvardPublicMessage(error: unknown, fallback: string): string {
  return error instanceof ClawvardError ? error.publicMessage : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function handleLocalCodexOnce(task: string, message: InboundMessage, replyLater: ReplyLater): Promise<string> {
  if (!config.localCodex.enabled) {
    return "本机 Codex 转发未启用。";
  }
  if (!isLocalCodexAllowed(message)) {
    return "当前 QQ 会话未授权调用本机 Codex。";
  }

  const trimmedTask = task.trim();
  if (!trimmedTask) {
    return "请在 /codex 后面写要交给本机 Codex 的任务。";
  }

  const position = enqueueLocalCodexTask({
    message,
    replyLater,
    task: trimmedTask,
    cwd: config.localCodex.cwd,
    mode: "once"
  });
  return position <= 1 ? "已转发给本机 Codex，完成后会把结果发给你。" : `已加入本机 Codex 队列，前面还有 ${position - 1} 个任务。`;
}

async function handleLocalCodexProjectList(message: InboundMessage): Promise<string> {
  if (!config.localCodex.enabled) {
    return "本机 Codex 转发未启用。";
  }
  if (!isLocalCodexAllowed(message)) {
    return "当前 QQ 会话未授权调用本机 Codex。";
  }

  const projects = await listRecentLocalCodexProjects(config.localCodex);
  if (projects.length === 0) {
    return "没有从本机 Codex 历史会话中找到可用项目。";
  }

  pendingLocalProjectSelections.set(message.sessionKey, projects);
  await localCodexState.setSelecting(message.sessionKey);
  return [
    "请选择本机 Codex 项目（回复序号或完整路径）：",
    ...projects.map((project, index) => `${index + 1}. ${project.cwd}`),
    "选择后普通消息会默认进入该项目的本机 Codex 会话；输入 /stop 取消或退出。"
  ].join("\n");
}

async function handleLocalCodexProjectChoice(choice: string, message: InboundMessage): Promise<string> {
  if (!isLocalCodexAllowed(message)) {
    return "当前 QQ 会话未授权调用本机 Codex。";
  }

  let projects = pendingLocalProjectSelections.get(message.sessionKey);
  if (!projects) {
    projects = await listRecentLocalCodexProjects(config.localCodex);
    pendingLocalProjectSelections.set(message.sessionKey, projects);
  }

  const project = findProjectChoice(projects, choice);
  if (!project) {
    return "没有匹配到这个项目。请回复列表序号或完整路径；也可以输入 /stop 取消。";
  }

  pendingLocalProjectSelections.delete(message.sessionKey);
  await localCodexState.activate(message.sessionKey, project.cwd);
  clearLocalCodexPendingQueue(message.sessionKey);
  return [
    `已进入本机 Codex 项目：${project.cwd}`,
    "后续普通消息会进入这个项目下的新本机 Codex 会话，并按顺序排队。",
    "输入 /qq <内容> 可临时发给 QQ 前台助手；输入 /stop、/quit 或 /exit 退出。"
  ].join("\n");
}

function handleLocalCodexSessionTask(task: string, message: InboundMessage, replyLater: ReplyLater): string {
  if (!isLocalCodexAllowed(message)) {
    return "当前 QQ 会话未授权调用本机 Codex。";
  }
  const state = localCodexState.get(message.sessionKey);
  if (state?.mode !== "active" || !state.selectedProjectCwd) {
    return "当前没有已选择的本机 Codex 项目，请先发送 /codex 选择项目。";
  }

  const trimmedTask = task.trim();
  if (!trimmedTask) {
    return "";
  }

  const position = enqueueLocalCodexTask({
    message,
    replyLater,
    task: trimmedTask,
    cwd: state.selectedProjectCwd,
    mode: "session"
  });
  return position <= 1 ? "已发送到本机 Codex 项目会话，完成后会把结果发给你。" : `已加入本机 Codex 项目会话队列，前面还有 ${position - 1} 个任务。`;
}

async function stopLocalCodexSession(message: InboundMessage): Promise<string> {
  pendingLocalProjectSelections.delete(message.sessionKey);
  const dropped = clearLocalCodexPendingQueue(message.sessionKey);
  await localCodexState.stop(message.sessionKey);
  return dropped > 0
    ? `已退出本机 Codex 项目会话，并清掉 ${dropped} 个未开始的排队任务。正在运行的任务若已开始，完成后仍可能返回结果。`
    : "已退出本机 Codex 项目会话，后续普通消息会回到 QQ 前台助手。";
}

function enqueueLocalCodexTask(entry: LocalCodexQueuedEntry): number {
  const state = getLocalCodexQueue(entry.message.sessionKey);
  state.pending.push(entry);
  const position = state.running ? state.pending.length + 1 : 1;
  if (!state.running) {
    void processLocalCodexQueue(entry.message.sessionKey, state);
  }
  return position;
}

function getLocalCodexQueue(sessionKey: string): LocalCodexQueueState {
  const existing = localCodexQueues.get(sessionKey);
  if (existing) {
    return existing;
  }
  const state: LocalCodexQueueState = { running: false, pending: [] };
  localCodexQueues.set(sessionKey, state);
  return state;
}

async function processLocalCodexQueue(sessionKey: string, state: LocalCodexQueueState): Promise<void> {
  state.running = true;
  try {
    while (state.pending.length > 0) {
      const entry = state.pending.shift();
      if (!entry) {
        continue;
      }
      try {
        const reply = await runLocalCodexTask(entry);
        await entry.replyLater(reply);
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        console.error(`[local-codex] task failed: ${messageText}`);
        await entry.replyLater("本机 Codex 执行失败了，已保留本地日志供排查。");
      }
    }
  } finally {
    state.running = false;
    if (state.pending.length > 0) {
      void processLocalCodexQueue(sessionKey, state);
    } else if (localCodexQueues.get(sessionKey) === state) {
      localCodexQueues.delete(sessionKey);
    }
  }
}

async function runLocalCodexTask(entry: LocalCodexQueuedEntry): Promise<string> {
  const localCodex = getLocalCodexConfig(entry.cwd, entry.mode === "once" ? config.localCodex.ephemeral : false);
  const runner = new CodexRunner(localCodex);
  const localMessage: InboundMessage = { ...entry.message, text: entry.task };
  const preparedMedia = await mediaProcessor.prepareMessages([localMessage]);
  const promptMessages = applyMediaNotes([localMessage], preparedMedia.notesByMessageIndex);
  const taskText = (promptMessages[0]?.text ?? entry.task).slice(0, config.bridge.maxPromptChars);
  const prompt = [
    localCodex.systemPrefix,
    `任务来源：${formatMessageSource(entry.message)}`,
    entry.mode === "session"
      ? `当前本机 Codex 项目：${entry.cwd}\n请把本次任务作为同一个项目会话中的下一轮来处理。`
      : "前台 QQ 助手只负责转发和回传；你是后台本机 Codex。请直接完成下面任务。",
    `任务内容：\n${taskText}`
  ].join("\n\n");

  try {
    const sessionId = entry.mode === "session" ? localCodexState.get(entry.message.sessionKey)?.localSessionId : undefined;
    let result = await runner.run(prompt, sessionId, undefined, preparedMedia.imagePaths);
    if (entry.mode === "session" && result.exitCode !== 0 && sessionId) {
      console.error(`[local-codex] resume failed for ${entry.message.sessionKey}, starting a new local session`);
      await localCodexState.clearSessionId(entry.message.sessionKey);
      result = await runner.run(prompt, undefined, undefined, preparedMedia.imagePaths);
    }

    if (result.exitCode !== 0) {
      console.error(`[local-codex] exit=${result.exitCode} stderr=${result.stderr.trim()}`);
      return "本机 Codex 执行失败了，已保留本地日志供排查。";
    }

    if (entry.mode === "session" && result.sessionId) {
      await localCodexState.setSessionId(entry.message.sessionKey, result.sessionId);
    }
    return result.text || "本机 Codex 没有返回可用内容。";
  } finally {
    await preparedMedia.cleanup();
  }
}

function clearLocalCodexPendingQueue(sessionKey: string): number {
  const queue = localCodexQueues.get(sessionKey);
  if (!queue) {
    return 0;
  }
  const dropped = queue.pending.length;
  queue.pending = [];
  return dropped;
}

function isLocalCodexAllowed(message: InboundMessage): boolean {
  return (
    config.localCodex.sandbox === "danger-full-access" &&
    config.localCodex.allowedSessionKeys.includes(message.sessionKey)
  );
}

function getLocalCodexConfig(cwd = config.localCodex.cwd, ephemeral = config.localCodex.ephemeral): BridgeConfig["codex"] {
  const local = config.localCodex;
  return {
    ...config.codex,
    command: local.command || config.codex.command,
    codexHome: local.codexHome || path.join(os.homedir(), ".codex"),
    cwd: cwd || config.codex.cwd,
    model: local.model || config.codex.model,
    reasoningEffort: local.reasoningEffort || config.codex.reasoningEffort,
    profile: local.profile || "",
    sandbox: local.sandbox,
    approvalPolicy: local.approvalPolicy,
    enableSearch: local.enableSearch,
    ephemeral,
    skipGitRepoCheck: local.skipGitRepoCheck,
    timeoutMs: local.timeoutMs,
    systemPrefix: local.systemPrefix
  };
}

function getPendingModelCommand(message: InboundMessage): PendingModelCommand | undefined {
  const pending = pendingModelCommands.get(message.sessionKey);
  if (!pending || pending.userId !== message.userId) {
    return undefined;
  }
  if (Date.now() - pending.updatedAt > MODEL_SELECTION_TTL_MS) {
    pendingModelCommands.delete(message.sessionKey);
    return undefined;
  }
  return pending;
}

function clearPendingModelCommand(message: InboundMessage): void {
  const pending = pendingModelCommands.get(message.sessionKey);
  if (pending?.userId === message.userId) {
    pendingModelCommands.delete(message.sessionKey);
  }
}

async function startModelCommand(message: InboundMessage): Promise<string> {
  pendingModelCommands.set(message.sessionKey, {
    userId: message.userId,
    stage: "model",
    updatedAt: Date.now()
  });
  return buildModelSelectionReply(message);
}

async function handleModelFlow(message: InboundMessage, pending: PendingModelCommand): Promise<string> {
  if (pending.stage === "model") {
    const model = parseModelSelection(message.text);
    if (!model) {
      pendingModelCommands.delete(message.sessionKey);
      return "输入不符合要求，已取消 /model。";
    }

    pendingModelCommands.set(message.sessionKey, {
      ...pending,
      stage: "reasoning",
      selectedModel: model,
      updatedAt: Date.now()
    });
    return buildReasoningSelectionReply(message, model);
  }

  const reasoningEffort = parseReasoningSelection(message.text);
  if (!pending.selectedModel || !reasoningEffort) {
    pendingModelCommands.delete(message.sessionKey);
    return "输入不符合要求，已取消 /model。";
  }

  const settings: CodexModelSettings = {
    model: pending.selectedModel,
    reasoningEffort
  };
  await codexModelSettings.set(message.sessionKey, settings);
  pendingModelCommands.delete(message.sessionKey);
  return [
    `已切换当前 QQ 会话模型：${settings.model} / ${settings.reasoningEffort}`,
    "后续这个 QQ 会话会一直使用该设置，直到再次用 /model 修改。"
  ].join("\n");
}

async function buildModelSelectionReply(message: InboundMessage): Promise<string> {
  const current = await getEffectiveModelSettings(message.sessionKey);
  return [
    "请选择模型（回复序号或模型 ID）：",
    ...MODEL_OPTIONS.map((option, index) => {
      const currentMark = option.id === current.model ? "（当前）" : "";
      return `${index + 1}. ${option.id}：${option.label}${currentMark}`;
    }),
    "输入其他内容会取消本次切换。"
  ].join("\n");
}

async function buildReasoningSelectionReply(message: InboundMessage, model: string): Promise<string> {
  const current = await getEffectiveModelSettings(message.sessionKey);
  return [
    `已选择模型：${model}`,
    "请选择思考深度（回复序号或值）：",
    ...REASONING_OPTIONS.map((option, index) => {
      const currentMark = option.value === current.reasoningEffort ? "（当前）" : "";
      return `${index + 1}. ${option.label}${currentMark}`;
    }),
    "输入其他内容会取消本次切换。"
  ].join("\n");
}

function parseModelSelection(text: string): string | undefined {
  const normalized = normalizeSelection(text);
  const index = parseSelectionIndex(normalized, MODEL_OPTIONS.length);
  if (index !== undefined) {
    return MODEL_OPTIONS[index]?.id;
  }

  return MODEL_OPTIONS.find((option) => normalizeSelection(option.id) === normalized || normalizeSelection(option.label) === normalized)?.id;
}

function parseReasoningSelection(text: string): ReasoningEffort | undefined {
  const normalized = normalizeSelection(text);
  const index = parseSelectionIndex(normalized, REASONING_OPTIONS.length);
  if (index !== undefined) {
    return REASONING_OPTIONS[index]?.value;
  }

  return REASONING_OPTIONS.find(
    (option) =>
      normalizeSelection(option.value) === normalized ||
      normalizeSelection(option.label) === normalized ||
      option.aliases.some((alias) => normalizeSelection(alias) === normalized)
  )?.value;
}

function parseSelectionIndex(normalized: string, optionCount: number): number | undefined {
  if (!/^[1-9]\d*$/u.test(normalized)) {
    return undefined;
  }

  const index = Number(normalized) - 1;
  return index >= 0 && index < optionCount ? index : undefined;
}

function normalizeSelection(text: string): string {
  return text.normalize("NFKC").trim().toLowerCase();
}

async function buildStatusReply(
  message: InboundMessage,
  session: { sessionId: string; createdAt: string; updatedAt: string } | undefined
): Promise<string> {
  const source = message.messageType === "group" ? `群聊 ${message.groupId ?? "unknown"}` : "私聊";
  const sessionStatus = session ? `已建立 ${shortSessionId(session.sessionId)}` : "未建立";
  const effectiveCodex = getEffectiveCodexConfig(message.sessionKey);
  const runner = new CodexRunner(effectiveCodex);
  const [rateLimits, context, account] = await Promise.all([
    runner.getRateLimitSnapshot(session?.sessionId),
    runner.getContextSnapshot(session?.sessionId),
    readCodexAccountInfo(effectiveCodex)
  ]);
  const modelStatus = await formatEffectiveModelSettings(message.sessionKey);
  return [
    `当前会话：${source}`,
    `Codex 会话：${sessionStatus}`,
    `Account：${formatAccountInfo(account, rateLimits?.planType)}`,
    `模型：${modelStatus}`,
    `搜索：${effectiveCodex.enableSearch ? "开启" : "关闭"}`,
    `QQ Codex 环境：${formatCodexEnvironment(effectiveCodex)}`,
    `本机 Codex 转发：${formatLocalCodexStatus(message)}`,
    `定时任务：${codexScheduler?.formatStatusForSession(message.sessionKey) ?? "未启动"}`,
    `权限：${effectiveCodex.sandbox} / ${effectiveCodex.approvalPolicy}`,
    `恢复：${effectiveCodex.ephemeral ? "关闭" : "开启"}`,
    `上下文：${formatContextSnapshot(context)}`,
    `额度：${formatRateLimits(rateLimits)}`,
    `队列：当前会话 ${getSessionPendingCount(message.sessionKey)}/${config.bridge.maxQueuedMessages}；全局等待 ${getGlobalPendingCount()}`
  ].join("\n");
}

async function getEffectiveModelSettings(sessionKey: string): Promise<CodexModelSettings> {
  return (await codexModelSettings.get(sessionKey)) ?? { model: config.codex.model || "默认", reasoningEffort: config.codex.reasoningEffort };
}

async function formatEffectiveModelSettings(sessionKey: string): Promise<string> {
  const settings = await getEffectiveModelSettings(sessionKey);
  const source = (await codexModelSettings.has(sessionKey)) ? "当前会话持久设置" : "配置默认";
  return `${settings.model} / ${settings.reasoningEffort}（${source}）`;
}

function getSessionPendingCount(sessionKey: string): number {
  return sessionQueues.get(sessionKey)?.pending.length ?? 0;
}

function getLocalCodexPendingCount(sessionKey: string): number {
  return localCodexQueues.get(sessionKey)?.pending.length ?? 0;
}

function isLocalCodexRunning(sessionKey: string): boolean {
  return localCodexQueues.get(sessionKey)?.running ?? false;
}

function getGlobalPendingCount(): number {
  let total = 0;
  for (const state of sessionQueues.values()) {
    total += state.pending.length;
  }
  return total;
}

function getEffectiveCodexConfig(sessionKey: string): BridgeConfig["codex"] {
  const override = getSessionOverride(sessionKey);
  if (!override) {
    return config.codex;
  }

  return {
    ...config.codex,
    codexHome: override.codexHome ?? config.codex.codexHome,
    cwd: override.cwd ?? config.codex.cwd,
    profile: override.profile ?? config.codex.profile,
    sandbox: override.sandbox ?? config.codex.sandbox,
    approvalPolicy: override.approvalPolicy ?? config.codex.approvalPolicy
  };
}

function getSessionOverride(sessionKey: string): CodexSessionOverride | undefined {
  return config.codex.sessionOverrides[sessionKey];
}

function getSessionPermissions(sessionKey: string): Required<CodexPermissionOverride> {
  const override = getSessionOverride(sessionKey);
  return {
    sandbox: override?.sandbox ?? config.codex.sandbox,
    approvalPolicy: override?.approvalPolicy ?? config.codex.approvalPolicy
  };
}

function formatCodexEnvironment(codexConfig: BridgeConfig["codex"]): string {
  if (isSamePath(codexConfig.codexHome, config.codex.codexHome)) {
    return "QQ 隔离";
  }

  const globalCodexHome = path.join(os.homedir(), ".codex");
  if (isSamePath(codexConfig.codexHome, globalCodexHome)) {
    return "本机全局";
  }

  return "自定义";
}

function buildRuntimeContext(codexConfig: BridgeConfig["codex"]): string {
  const environment = formatCodexEnvironment(codexConfig);
  if (environment === "本机全局") {
    return [
      "运行环境：当前 QQ 会话使用自定义 Codex 配置。",
      "除非本轮由 bridge 显式触发本机 Codex 转发，否则你仍是 QQ 前台助手，不要声称自己就是后台本机 Codex。",
      "回复 QQ 时不得泄露密钥、令牌、私有记忆原文或完整内部路径。"
    ].join("\n");
  }

  if (environment === "QQ 隔离") {
    return "运行环境：当前是 QQ 前台助手会话，默认使用 QQ 专用隔离 Codex。只有 bridge 识别到显式本机 Codex 转发命令时，才会另外调用后台本机 Codex。";
  }

  return "运行环境：当前 QQ 会话使用自定义 Codex 环境，具体范围以 bridge 配置为准。";
}

function formatLocalCodexStatus(message: InboundMessage): string {
  if (!config.localCodex.enabled) {
    return "关闭";
  }

  if (!isLocalCodexAllowed(message)) {
    return "开启，当前会话未授权";
  }

  const state = localCodexState.get(message.sessionKey);
  const queue = `队列 ${getLocalCodexPendingCount(message.sessionKey)}，${isLocalCodexRunning(message.sessionKey) ? "运行中" : "空闲"}`;
  if (state?.mode === "active") {
    return [
      `active，项目 ${state.selectedProjectCwd ?? "未选择"}`,
      state.localSessionId ? `会话 ${shortSessionId(state.localSessionId)}` : "新会话待创建",
      queue
    ].join("；");
  }
  if (state?.mode === "selecting") {
    return `选择项目中；${queue}`;
  }
  return `开启，当前会话可用；${queue}`;
}

function isSamePath(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) {
    return false;
  }

  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

async function compactSession(message: InboundMessage): Promise<string> {
  const effectiveCodex = getEffectiveCodexConfig(message.sessionKey);
  const runner = new CodexRunner(effectiveCodex);
  if (effectiveCodex.ephemeral) {
    return "当前是临时会话模式，不需要压缩。";
  }

  const existingSessionId = await codexSessions.get(message.sessionKey);
  if (!existingSessionId) {
    return "当前还没有可压缩的 Codex 会话。";
  }

  const permissions = getSessionPermissions(message.sessionKey);
  const modelSettings = await codexModelSettings.get(message.sessionKey);
  const summaryPrompt = [
    buildRuntimeContext(effectiveCodex),
    "请把当前 QQ 会话到目前为止的重要上下文压缩成一段短摘要，供后续新会话继续使用。",
    "只保留用户明确要求、长期偏好、当前任务状态、关键配置和仍需记住的结论。",
    "删除寒暄、重复内容和无关细节；不要泄露密钥、令牌、Cookie、完整堆栈或敏感本机路径。",
    "输出中文，控制在 800 字以内，只输出摘要本身。"
  ].join("\n");
  const summaryResult = await runner.run(summaryPrompt, existingSessionId, permissions, [], modelSettings);
  if (summaryResult.exitCode !== 0 || !summaryResult.text.trim()) {
    console.error(`[codex] compact summary failed: ${summaryResult.stderr.trim()}`);
    return "压缩失败：旧会话摘要生成失败，当前会话未改变。";
  }

  const summary = summaryResult.text.trim().slice(0, 2400);
  sessions.reset(message.sessionKey);
  await codexSessions.reset(message.sessionKey);
  clearSuppressedGroupContext(message.sessionKey);

  const seedPrompt = [
    effectiveCodex.systemPrefix,
    buildRuntimeContext(effectiveCodex),
    `消息来源：${formatMessageSource(message)}`,
    `以下是旧会话压缩摘要，请把它当作当前 QQ 会话的历史上下文：\n${summary}`,
    "请只回复：会话已压缩。"
  ].join("\n\n");
  const seedResult = await runner.run(seedPrompt, undefined, permissions, [], modelSettings);
  if (seedResult.exitCode !== 0 || !seedResult.sessionId) {
    console.error(`[codex] compact seed failed: ${seedResult.stderr.trim()}`);
    return "压缩摘要已生成，但新会话创建失败；下一条消息会重新开会话。";
  }

  await codexSessions.set(message.sessionKey, seedResult.sessionId);
  console.log(`[codex] compacted ${message.sessionKey}: ${existingSessionId} -> ${seedResult.sessionId}`);
  return `会话已压缩，后续会接到新的 Codex 会话 ${shortSessionId(seedResult.sessionId)}。`;
}

function formatMessageSource(message: InboundMessage): string {
  return message.messageType === "group"
    ? `QQ群 ${message.groupId ?? "unknown"}，发送者 ${message.userId}`
    : `QQ私聊，发送者 ${message.userId}`;
}

function shortSessionId(sessionId: string): string {
  return sessionId.length > 13 ? `${sessionId.slice(0, 8)}...${sessionId.slice(-4)}` : sessionId;
}

function formatAccountInfo(account: CodexAccountInfo, planType: string | undefined): string {
  const accountLabel =
    account.email ?? (account.loginType === "api-key" ? "API Key 登录" : account.loginType === "chatgpt" ? "ChatGPT 登录" : "未知");
  const plan = formatPlanType(planType);
  return plan ? `${accountLabel} (${plan})` : accountLabel;
}

function formatPlanType(planType: string | undefined): string | undefined {
  const rawPlan = planType?.trim();
  if (!rawPlan) {
    return undefined;
  }

  return PLAN_TYPE_DISPLAY_NAMES[rawPlan.toLowerCase()] ?? rawPlan;
}

function formatContextSnapshot(snapshot: CodexContextSnapshot | undefined): string {
  if (!snapshot) {
    return "暂无上下文快照";
  }

  const current = snapshot.totalTokenUsage;
  const last = snapshot.lastTokenUsage;
  const parts: string[] = [];
  if (current) {
    parts.push(`当前 ${formatTokenCount(current.totalTokens)}${formatContextWindow(current, snapshot.modelContextWindow)}`);
  }
  if (last) {
    parts.push(
      `上轮 输入 ${formatTokenCount(last.inputTokens)} / 输出 ${formatTokenCount(last.outputTokens)} / 缓存 ${formatTokenCount(last.cachedInputTokens)}`
    );
  }
  return parts.length > 0 ? parts.join("；") : "暂无上下文快照";
}

function formatContextWindow(usage: CodexTokenUsage, contextWindow: number | undefined): string {
  if (!contextWindow || contextWindow <= 0) {
    return "";
  }

  const percent = (usage.totalTokens / contextWindow) * 100;
  return ` / ${formatTokenCount(contextWindow)} (${formatPercent(percent)})`;
}

function formatRateLimits(snapshot: CodexRateLimitSnapshot | undefined): string {
  if (!snapshot) {
    return "暂无额度快照";
  }

  const windows = [formatRateLimitWindow("短期", snapshot.primary), formatRateLimitWindow("长期", snapshot.secondary)]
    .filter(Boolean)
    .join("；");
  return windows || "暂无额度快照";
}

function formatRateLimitWindow(label: string, window: CodexRateLimitWindow | undefined): string {
  if (!window) {
    return "";
  }

  const period = window.windowMinutes ? formatWindowMinutes(window.windowMinutes) : "窗口";
  const reset = window.resetsAt ? `，${formatResetTime(window.resetsAt)}重置` : "";
  return `${label}${period}已用 ${formatPercent(window.usedPercent)}${reset}`;
}

function formatWindowMinutes(minutes: number): string {
  if (minutes % 1440 === 0) {
    return `${minutes / 1440}天`;
  }
  if (minutes % 60 === 0) {
    return `${minutes / 60}小时`;
  }
  return `${minutes}分钟`;
}

function formatPercent(value: number): string {
  return `${Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1)}%`;
}

function formatTokenCount(value: number): string {
  return value.toLocaleString("zh-CN");
}

function formatResetTime(epochSeconds: number): string {
  return new Date(epochSeconds * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
}

async function runOnce(): Promise<void> {
  await localCodexState.load();
  const text = process.argv.slice(3).join(" ") || (await readStdin());
  const message: InboundMessage = {
    sessionKey: "cli",
    messageType: "private",
    userId: "cli",
    text: text.trim() || "你好，简短介绍你是谁。"
  };
  const reply = await handleMessage(message);
  console.log(reply);
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    if (process.stdin.isTTY) {
      resolve("");
    }
  });
}

async function main(): Promise<void> {
  await localCodexState.load();
  if (process.argv[2] === "--once") {
    await runOnce();
    return;
  }

  if (!config.onebot.enabled) {
    console.log("OneBot is disabled. Use `npm run codex:ping` for a local Codex test.");
    return;
  }

  const adapter = new OneBotAdapter(config.onebot, handleMessage, shouldAcceptBridgeControlMessage, shouldBypassOneBotAllowlist);
  adapter.start();
  codexScheduler = new CodexScheduler(config, codexSessions, adapter);
  codexScheduler.start();

  process.on("SIGINT", () => {
    codexScheduler?.stop();
    adapter.stop();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    codexScheduler?.stop();
    adapter.stop();
    process.exit(0);
  });
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});
