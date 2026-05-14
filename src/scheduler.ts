import { CronJob } from "cron";
import { CodexSessionIndex } from "./codex/session-index.js";
import { CodexRunner } from "./codex/runner.js";
import { splitReplyText } from "./reply-text.js";
import type { BridgeConfig, CodexModelSettings, ScheduledCodexTaskConfig } from "./types.js";

export interface ScheduledReplySender {
  sendToSession(sessionKey: string, text: string): Promise<void>;
}

export interface ScheduledTaskSummary {
  id: string;
  name: string;
  schedule: string;
  targetSessionKeys: string[];
}

export type ManualScheduledTaskTriggerResult =
  | {
      started: true;
      taskId: string;
    }
  | {
      started: false;
      message: string;
    };

type IntervalTaskHandle = {
  timer?: NodeJS.Timeout;
  stopped: boolean;
};

export class CodexScheduler {
  private readonly cronJobs = new Map<string, CronJob>();
  private readonly intervalTasks = new Map<string, IntervalTaskHandle>();
  private readonly runningTaskIds = new Set<string>();
  private started = false;

  constructor(
    private readonly config: BridgeConfig,
    private readonly codexSessions: CodexSessionIndex,
    private readonly sender: ScheduledReplySender
  ) {}

  start(): void {
    if (this.started) {
      return;
    }
    this.started = true;

    if (!this.config.scheduler.enabled) {
      console.log("[scheduler] disabled");
      return;
    }

    const taskIds = new Set<string>();
    let startedCount = 0;
    for (const task of this.config.scheduler.tasks) {
      if (!this.isRunnableTask(task)) {
        continue;
      }
      if (taskIds.has(task.id)) {
        console.error(`[scheduler] duplicated task id skipped: ${task.id}`);
        continue;
      }
      taskIds.add(task.id);

      const started = task.cron ? this.startCronTask(task) : this.startIntervalTask(task);
      if (started) {
        startedCount++;
      }
    }

    console.log(`[scheduler] started ${startedCount} task(s)`);
  }

  stop(): void {
    for (const job of this.cronJobs.values()) {
      void job.stop();
    }
    this.cronJobs.clear();

    for (const handle of this.intervalTasks.values()) {
      handle.stopped = true;
      if (handle.timer) {
        clearTimeout(handle.timer);
      }
    }
    this.intervalTasks.clear();
    this.started = false;
  }

  formatStatusForSession(sessionKey: string): string {
    if (!this.config.scheduler.enabled) {
      return "关闭";
    }

    const enabledTasks = this.config.scheduler.tasks.filter((task) => task.enabled);
    const targetTasks = enabledTasks.filter((task) => isScheduledTaskEnabledForSession(task, sessionKey));
    if (targetTasks.length === 0) {
      return enabledTasks.length > 0 ? `开启，当前会话无任务；全局 ${enabledTasks.length} 个` : "开启，无任务";
    }

    const running = targetTasks.filter((task) => this.runningTaskIds.has(task.id)).length;
    return running > 0 ? `开启，当前会话 ${targetTasks.length} 个，运行中 ${running} 个` : `开启，当前会话 ${targetTasks.length} 个`;
  }

  listEnabledTasks(sessionKey?: string): ScheduledTaskSummary[] {
    if (!this.config.scheduler.enabled) {
      return [];
    }

    return this.config.scheduler.tasks
      .filter((task) => task.enabled && this.isRunnableTask(task, false))
      .filter((task) => !sessionKey || isScheduledTaskEnabledForSession(task, sessionKey))
      .map((task) => ({
        id: task.id,
        name: this.resolveTaskName(task),
        schedule: this.formatTaskSchedule(task),
        targetSessionKeys: resolveScheduledTaskTargets(task)
      }));
  }

  triggerTask(taskId: string, targetSessionKey: string): ManualScheduledTaskTriggerResult {
    if (!this.config.scheduler.enabled) {
      return { started: false, message: "定时任务调度器未启用。" };
    }
    if (!this.isValidTargetSession(targetSessionKey)) {
      return { started: false, message: "当前 QQ 会话不能作为定时任务手动触发目标。" };
    }

    const task = this.config.scheduler.tasks.find((item) => item.enabled && item.id === taskId);
    if (!task || !this.isRunnableTask(task, false)) {
      return { started: false, message: "没有找到可手动触发的定时任务。" };
    }
    if (!isScheduledTaskEnabledForSession(task, targetSessionKey)) {
      return { started: false, message: "当前 QQ 会话未启用这个定时任务。" };
    }
    if (!(task.allowOverlap ?? false) && this.runningTaskIds.has(task.id)) {
      return { started: false, message: `定时任务 ${task.id} 正在运行，暂时不能重复触发。` };
    }

    void this.runTask(task, "manual", targetSessionKey);
    return { started: true, taskId: task.id };
  }

  private isRunnableTask(task: ScheduledCodexTaskConfig, logErrors = true): boolean {
    if (!task.enabled) {
      return false;
    }
    if (typeof task.id !== "string" || !task.id.trim()) {
      if (logErrors) {
        console.error("[scheduler] task without id skipped");
      }
      return false;
    }
    const invalidTarget = resolveScheduledTaskTargets(task).find((sessionKey) => !this.isValidTargetSession(sessionKey));
    if (typeof task.sessionKey !== "string" || !this.isValidTargetSession(task.sessionKey) || invalidTarget) {
      if (logErrors) {
        console.error(`[scheduler] task ${task.id} has invalid sessionKey: ${invalidTarget ?? task.sessionKey}`);
      }
      return false;
    }
    if (typeof task.prompt !== "string" || !task.prompt.trim()) {
      if (logErrors) {
        console.error(`[scheduler] task ${task.id} has empty prompt`);
      }
      return false;
    }
    if (!task.cron && !this.resolveIntervalMs(task)) {
      if (logErrors) {
        console.error(`[scheduler] task ${task.id} needs cron, intervalMs, or intervalMinutes`);
      }
      return false;
    }
    return true;
  }

  private startCronTask(task: ScheduledCodexTaskConfig): boolean {
    const timezone = task.timezone || this.config.scheduler.timezone || "Asia/Shanghai";
    try {
      const job = CronJob.from({
        cronTime: task.cron ?? "",
        onTick: async () => {
          await this.runTask(task, "cron");
        },
        start: false,
        timeZone: timezone,
        waitForCompletion: !(task.allowOverlap ?? false),
        errorHandler: (error: unknown) => {
          console.error(`[scheduler] task ${task.id} cron failed: ${formatError(error)}`);
        },
        name: task.id
      });
      this.cronJobs.set(task.id, job);
      job.start();
      if (task.runOnStart) {
        void this.runTask(task, "runOnStart");
      }
      console.log(`[scheduler] cron task ${task.id} scheduled: ${task.cron} (${timezone})`);
      return true;
    } catch (error) {
      console.error(`[scheduler] task ${task.id} invalid cron: ${formatError(error)}`);
      return false;
    }
  }

  private startIntervalTask(task: ScheduledCodexTaskConfig): boolean {
    const intervalMs = this.resolveIntervalMs(task);
    if (!intervalMs) {
      return false;
    }

    const handle: IntervalTaskHandle = { stopped: false };
    this.intervalTasks.set(task.id, handle);
    const scheduleNext = (delayMs: number): void => {
      handle.timer = setTimeout(() => {
        handle.timer = undefined;
        void this.runTask(task, "interval").finally(() => {
          if (!handle.stopped) {
            scheduleNext(intervalMs);
          }
        });
      }, delayMs);
    };

    scheduleNext(task.runOnStart ? 0 : intervalMs);
    console.log(`[scheduler] interval task ${task.id} scheduled: ${intervalMs}ms`);
    return true;
  }

  private resolveIntervalMs(task: ScheduledCodexTaskConfig): number | undefined {
    const rawIntervalMs =
      typeof task.intervalMs === "number" && Number.isFinite(task.intervalMs)
        ? task.intervalMs
        : typeof task.intervalMinutes === "number" && Number.isFinite(task.intervalMinutes)
          ? task.intervalMinutes * 60_000
          : undefined;

    if (rawIntervalMs === undefined) {
      return undefined;
    }

    const intervalMs = Math.floor(rawIntervalMs);
    return intervalMs > 0 ? intervalMs : undefined;
  }

  private async runTask(task: ScheduledCodexTaskConfig, trigger: string, targetSessionKey?: string): Promise<void> {
    if (!(task.allowOverlap ?? false) && this.runningTaskIds.has(task.id)) {
      console.log(`[scheduler] task ${task.id} skipped because previous run is still active`);
      return;
    }

    this.runningTaskIds.add(task.id);
    const startedAt = Date.now();
    console.log(`[scheduler] task ${task.id} triggered by ${trigger}`);
    try {
      const codexConfig = {
        ...this.config.codex,
        ephemeral: task.ephemeral ?? this.config.codex.ephemeral,
        timeoutMs: resolveScheduledTaskTimeoutMs(task, this.config.codex.timeoutMs)
      };
      const runner = new CodexRunner(codexConfig);
      const sessionKey = task.codexSessionKey?.trim() || `scheduled:${task.id}`;
      const existingSessionId = codexConfig.ephemeral ? undefined : await this.codexSessions.get(sessionKey);
      const modelSettings = this.buildTaskModelSettings(task);
      const result = await runner.run(this.buildPrompt(task), existingSessionId, undefined, [], modelSettings);

      if (result.exitCode !== 0) {
        console.error(`[scheduler] task ${task.id} exit=${result.exitCode} stderr=${result.stderr.trim()}`);
        if (task.notifyOnError ?? true) {
          await this.sendToTaskTargets(task, formatScheduledReplyForDelivery(this.resolveTaskName(task), "执行失败，已保留本地日志供排查。"), targetSessionKey);
        }
        return;
      }

      if (!codexConfig.ephemeral && result.sessionId) {
        await this.codexSessions.set(sessionKey, result.sessionId);
      }

      const reply = result.text.trim() || "Codex 没有返回可用内容。";
      await this.sendToTaskTargets(task, formatScheduledReplyForDelivery(this.resolveTaskName(task), reply), targetSessionKey);
      console.log(`[scheduler] task ${task.id} completed in ${Date.now() - startedAt}ms`);
    } catch (error) {
      console.error(`[scheduler] task ${task.id} failed: ${formatError(error)}`);
      if (task.notifyOnError ?? true) {
        await this.sendToTaskTargets(task, formatScheduledReplyForDelivery(this.resolveTaskName(task), "执行失败，已保留本地日志供排查。"), targetSessionKey);
      }
    } finally {
      this.runningTaskIds.delete(task.id);
    }
  }

  private buildPrompt(task: ScheduledCodexTaskConfig): string {
    const taskPrompt = task.prompt.trim().slice(0, this.config.bridge.maxPromptChars);
    return [
      this.config.codex.systemPrefix,
      "你正在执行 QQ bridge 配置文件中的定时任务。",
      "安全边界：只根据任务内容生成结果；不要请求 bridge 改变发送对象、权限、工作目录或读取敏感凭据。",
      `任务 ID：${task.id}`,
      `任务名：${this.resolveTaskName(task)}`,
      `触发计划：${this.formatTaskSchedule(task)}`,
      `目标 QQ 会话：${resolveScheduledTaskTargets(task).join(", ")}`,
      `任务内容：\n${taskPrompt}`,
      "输出要求：不要输出 URL 链接；来源只写媒体、机构或平台名称。",
      "请直接给出可以发回 QQ 的最终回复。"
    ].join("\n\n");
  }

  private buildTaskModelSettings(task: ScheduledCodexTaskConfig): CodexModelSettings | undefined {
    if (!task.model && !task.reasoningEffort) {
      return undefined;
    }

    return {
      model: task.model || this.config.codex.model,
      reasoningEffort: task.reasoningEffort || this.config.codex.reasoningEffort
    };
  }

  private formatTaskSchedule(task: ScheduledCodexTaskConfig): string {
    if (task.cron) {
      return `cron ${task.cron} (${task.timezone || this.config.scheduler.timezone || "Asia/Shanghai"})`;
    }
    const intervalMs = this.resolveIntervalMs(task);
    return intervalMs ? `interval ${intervalMs}ms` : "unknown";
  }

  private resolveTaskName(task: ScheduledCodexTaskConfig): string {
    return task.name?.trim() || task.id;
  }

  private async sendChunks(sessionKey: string, text: string): Promise<void> {
    const maxChars = Math.max(500, Math.min(1100, this.config.onebot.maxReplyChars - this.config.onebot.replyPrefix.length - 20));
    for (const chunk of splitScheduledReplyText(text, maxChars)) {
      await this.sender.sendToSession(sessionKey, chunk);
    }
  }

  private async sendToTaskTargets(task: ScheduledCodexTaskConfig, text: string, targetSessionKey?: string): Promise<void> {
    const targets = targetSessionKey ? [targetSessionKey] : resolveScheduledTaskTargets(task);
    for (const sessionKey of targets) {
      try {
        await this.sendChunks(sessionKey, text);
      } catch (error) {
        console.error(`[scheduler] task ${task.id} send to ${sessionKey} failed: ${formatError(error)}`);
      }
    }
  }

  private isValidTargetSession(sessionKey: string): boolean {
    return /^private:\d+$/u.test(sessionKey) || /^group:\d+$/u.test(sessionKey);
  }
}

export function formatScheduledReplyForDelivery(taskName: string, reply: string): string {
  const safeTaskName = taskName.trim() || "未命名任务";
  const cleanedReply = stripUrls(reply).trim() || "Codex 没有返回可用内容。";
  return `【定时任务：${safeTaskName}】\n${cleanedReply}`;
}

export function resolveScheduledTaskTargets(task: ScheduledCodexTaskConfig): string[] {
  const candidates = task.sessionKeys?.length ? task.sessionKeys : [task.sessionKey];
  return [...new Set(candidates.map((sessionKey) => sessionKey.trim()).filter(Boolean))];
}

export function isScheduledTaskEnabledForSession(task: ScheduledCodexTaskConfig, sessionKey: string): boolean {
  return resolveScheduledTaskTargets(task).includes(sessionKey);
}

export function resolveScheduledTaskTimeoutMs(task: ScheduledCodexTaskConfig, defaultTimeoutMs: number): number {
  return typeof task.timeoutMs === "number" && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0
    ? Math.floor(task.timeoutMs)
    : defaultTimeoutMs;
}

function stripUrls(text: string): string {
  return text
    .replace(/https?:\/\/[^\s，。；；、）)】]+/giu, "")
    .replace(/\bwww\.[^\s，。；；、）)】]+/giu, "")
    .replace(/[ \t]+\n/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n");
}

export function splitScheduledReplyText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) {
    return [text];
  }

  const headerMatch = /^【定时任务：([^】]+)】\n?/u.exec(text);
  const taskName = headerMatch?.[1]?.trim();
  const body = headerMatch ? text.slice(headerMatch[0].length) : text;
  if (!taskName) {
    return splitReplyText(body || text, maxChars);
  }

  const marker = `【定时任务：${taskName} 1/999】\n`;
  const bodyMaxChars = Math.max(1, maxChars - marker.length);
  const bodyChunks = splitReplyText(body, bodyMaxChars);
  if (bodyChunks.length <= 1) {
    return [`【定时任务：${taskName}】\n${bodyChunks[0] ?? ""}`.trim()];
  }

  const total = bodyChunks.length;
  return bodyChunks.map((chunk, index) => `【定时任务：${taskName} ${index + 1}/${total}】\n${chunk}`.trim());
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
