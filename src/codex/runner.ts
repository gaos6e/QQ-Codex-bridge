import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  BridgeConfig,
  CodexPermissionOverride,
  CodexModelSettings,
  CodexContextSnapshot,
  CodexRateLimitSnapshot,
  CodexRateLimitWindow,
  CodexRunResult,
  CodexTokenUsage
} from "../types.js";

type SessionFileInfo = {
  path: string;
  mtimeMs: number;
};

export class CodexRunner {
  constructor(private readonly config: BridgeConfig["codex"]) {}

  async run(
    prompt: string,
    sessionId?: string,
    permissions?: CodexPermissionOverride,
    imagePaths: string[] = [],
    modelSettings?: CodexModelSettings
  ): Promise<CodexRunResult> {
    const startedAt = Date.now();
    const outputPath = path.join(os.tmpdir(), `qq-codex-${randomUUID()}.txt`);
    const args = this.buildArgs(outputPath, sessionId, permissions, imagePaths, modelSettings);

    const { stdout, stderr, exitCode } = await this.spawnCodex(args, prompt);
    const text = await this.readLastMessage(outputPath, stdout);
    await fs.rm(outputPath, { force: true }).catch(() => undefined);
    const resolvedSessionId = sessionId ?? (exitCode === 0 ? await this.findLatestSessionId(startedAt) : undefined);

    return {
      text,
      sessionId: resolvedSessionId,
      exitCode,
      stderr,
      stdout,
      durationMs: Date.now() - startedAt
    };
  }

  async getRateLimitSnapshot(sessionId?: string): Promise<CodexRateLimitSnapshot | undefined> {
    const files = await this.listSessionFiles(this.getSessionsDir()).catch(() => []);
    const candidates = sessionId
      ? await this.findSessionFilesById(files, sessionId)
      : files.sort((left, right) => right.mtimeMs - left.mtimeMs);

    for (const candidate of candidates) {
      const snapshot = await this.readRateLimitSnapshot(candidate.path);
      if (snapshot) {
        return snapshot;
      }
    }

    return undefined;
  }

  async getContextSnapshot(sessionId?: string): Promise<CodexContextSnapshot | undefined> {
    const files = await this.listSessionFiles(this.getSessionsDir()).catch(() => []);
    const candidates = sessionId
      ? await this.findSessionFilesById(files, sessionId)
      : files.sort((left, right) => right.mtimeMs - left.mtimeMs);

    for (const candidate of candidates) {
      const snapshot = await this.readContextSnapshot(candidate.path);
      if (snapshot) {
        return snapshot;
      }
    }

    return undefined;
  }

  private buildArgs(
    outputPath: string,
    sessionId?: string,
    permissions?: CodexPermissionOverride,
    imagePaths: string[] = [],
    modelSettings?: CodexModelSettings
  ): string[] {
    const args = this.config.enableSearch ? ["--search"] : [];
    args.push(...(sessionId ? ["exec", "resume"] : ["exec"]));
    const sandbox = permissions?.sandbox ?? this.config.sandbox;
    const approvalPolicy = permissions?.approvalPolicy ?? this.config.approvalPolicy;
    const model = modelSettings?.model ?? this.config.model;
    const reasoningEffort = modelSettings?.reasoningEffort ?? this.config.reasoningEffort;

    args.push(
      "-c",
      `approval_policy="${approvalPolicy}"`,
      "-c",
      `sandbox_mode="${sandbox}"`,
      "--output-last-message",
      outputPath
    );

    for (const imagePath of imagePaths) {
      args.push("--image", imagePath);
    }

    if (!sessionId) {
      args.push("--cd", this.config.cwd, "--sandbox", sandbox);
    }

    if (model) {
      args.push("--model", model);
    }
    if (reasoningEffort) {
      args.push("-c", `model_reasoning_effort="${reasoningEffort}"`);
    }
    if (!sessionId && this.config.profile) {
      args.push("--profile", this.config.profile);
    }
    if (this.config.ephemeral) {
      args.push("--ephemeral");
    }
    if (this.config.skipGitRepoCheck) {
      args.push("--skip-git-repo-check");
    }

    if (sessionId) {
      args.push(sessionId);
    }
    args.push("-");
    return args;
  }

  private spawnCodex(
    args: string[],
    prompt: string
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> {
    return new Promise((resolve, reject) => {
      const command = this.resolveCommand(args);
      const child = spawn(command.command, command.args, {
        cwd: this.config.cwd,
        env: this.buildEnv(),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.killProcessTree(child.pid);
        reject(new Error(`Codex run timed out after ${this.config.timeoutMs}ms`));
      }, this.config.timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        reject(error);
      });
      child.on("close", (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        resolve({ stdout, stderr, exitCode: code ?? -1 });
      });

      child.stdin.end(prompt, "utf8");
    });
  }

  private killProcessTree(pid: number | undefined): void {
    if (!pid) {
      return;
    }
    if (process.platform === "win32") {
      spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore"
      }).on("error", () => undefined);
      return;
    }
    try {
      process.kill(pid);
    } catch {
      // The process may have exited between timeout detection and cleanup.
    }
  }

  private resolveCommand(args: string[]): { command: string; args: string[] } {
    if (process.platform !== "win32" || this.config.command !== "codex") {
      return { command: this.config.command, args };
    }

    const appData = process.env.APPDATA;
    const psShim = appData ? path.join(appData, "npm", "codex.ps1") : "";
    if (psShim && existsSync(psShim)) {
      return {
        command: "pwsh.exe",
        args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psShim, ...args]
      };
    }

    return { command: "codex.cmd", args };
  }

  private buildEnv(): NodeJS.ProcessEnv {
    if (!this.config.codexHome) {
      return process.env;
    }

    return {
      ...process.env,
      CODEX_HOME: this.config.codexHome
    };
  }

  private async readLastMessage(outputPath: string, stdout: string): Promise<string> {
    try {
      const text = await fs.readFile(outputPath, "utf8");
      if (text.trim()) {
        return text.trim();
      }
    } catch {
      // Codex 旧版本或异常退出时可能没有写出最后消息文件，退回 stdout。
    }

    return stdout.trim();
  }

  private async findLatestSessionId(startedAt: number): Promise<string | undefined> {
    const sessionsDir = this.getSessionsDir();
    const files = await this.listSessionFiles(sessionsDir).catch(() => []);
    const candidates = files
      .filter((file) => file.mtimeMs >= startedAt - 5000)
      .sort((left, right) => right.mtimeMs - left.mtimeMs);

    for (const candidate of candidates) {
      const sessionId = await this.readSessionId(candidate.path);
      if (sessionId) {
        return sessionId;
      }
    }

    return undefined;
  }

  private getSessionsDir(): string {
    return path.join(this.config.codexHome || path.join(os.homedir(), ".codex"), "sessions");
  }

  private async listSessionFiles(dirPath: string): Promise<SessionFileInfo[]> {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const files: SessionFileInfo[] = [];
    for (const entry of entries) {
      const entryPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        files.push(...(await this.listSessionFiles(entryPath)));
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }
      const stat = await fs.stat(entryPath);
      files.push({ path: entryPath, mtimeMs: stat.mtimeMs });
    }
    return files;
  }

  private async findSessionFilesById(files: SessionFileInfo[], sessionId: string): Promise<SessionFileInfo[]> {
    const matches: SessionFileInfo[] = [];
    for (const file of files) {
      const fileSessionId = await this.readSessionId(file.path);
      if (fileSessionId === sessionId) {
        matches.push(file);
      }
    }
    return matches.sort((left, right) => right.mtimeMs - left.mtimeMs);
  }

  private async readSessionId(filePath: string): Promise<string | undefined> {
    const text = await fs.readFile(filePath, "utf8").catch(() => "");
    const firstLine = text.split(/\r?\n/, 1)[0];
    if (!firstLine) {
      return undefined;
    }

    try {
      const parsed = JSON.parse(firstLine) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "payload" in parsed &&
        typeof parsed.payload === "object" &&
        parsed.payload !== null &&
        "id" in parsed.payload &&
        typeof parsed.payload.id === "string"
      ) {
        return parsed.payload.id;
      }
    } catch {
      return undefined;
    }

    return undefined;
  }

  private async readRateLimitSnapshot(filePath: string): Promise<CodexRateLimitSnapshot | undefined> {
    const text = await fs.readFile(filePath, "utf8").catch(() => "");
    let latest: CodexRateLimitSnapshot | undefined;

    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        const snapshot = this.toRateLimitSnapshot(parsed);
        if (snapshot) {
          latest = snapshot;
        }
      } catch {
        // Session files are append-only JSONL; ignore partial or unrelated lines.
      }
    }

    return latest;
  }

  private async readContextSnapshot(filePath: string): Promise<CodexContextSnapshot | undefined> {
    const text = await fs.readFile(filePath, "utf8").catch(() => "");
    let latest: CodexContextSnapshot | undefined;

    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as unknown;
        const snapshot = this.toContextSnapshot(parsed);
        if (snapshot) {
          latest = snapshot;
        }
      } catch {
        // Session files are append-only JSONL; ignore partial or unrelated lines.
      }
    }

    return latest;
  }

  private toRateLimitSnapshot(value: unknown): CodexRateLimitSnapshot | undefined {
    if (!isRecord(value) || value.type !== "event_msg" || !isRecord(value.payload)) {
      return undefined;
    }
    if (value.payload.type !== "token_count" || !isRecord(value.payload.rate_limits)) {
      return undefined;
    }

    const rateLimits = value.payload.rate_limits;
    return {
      primary: this.toRateLimitWindow(rateLimits.primary),
      secondary: this.toRateLimitWindow(rateLimits.secondary),
      planType: typeof rateLimits.plan_type === "string" ? rateLimits.plan_type : undefined,
      capturedAt: typeof value.timestamp === "string" ? value.timestamp : undefined
    };
  }

  private toRateLimitWindow(value: unknown): CodexRateLimitWindow | undefined {
    if (!isRecord(value) || typeof value.used_percent !== "number") {
      return undefined;
    }

    return {
      usedPercent: value.used_percent,
      windowMinutes: typeof value.window_minutes === "number" ? value.window_minutes : undefined,
      resetsAt: typeof value.resets_at === "number" ? value.resets_at : undefined
    };
  }

  private toContextSnapshot(value: unknown): CodexContextSnapshot | undefined {
    if (!isRecord(value) || value.type !== "event_msg" || !isRecord(value.payload)) {
      return undefined;
    }
    if (value.payload.type !== "token_count" || !isRecord(value.payload.info)) {
      return undefined;
    }

    const info = value.payload.info;
    const totalTokenUsage = this.toTokenUsage(info.total_token_usage);
    const lastTokenUsage = this.toTokenUsage(info.last_token_usage);
    const modelContextWindow =
      typeof info.model_context_window === "number" ? info.model_context_window : undefined;
    if (!totalTokenUsage && !lastTokenUsage && modelContextWindow === undefined) {
      return undefined;
    }

    return {
      totalTokenUsage,
      lastTokenUsage,
      modelContextWindow,
      capturedAt: typeof value.timestamp === "string" ? value.timestamp : undefined
    };
  }

  private toTokenUsage(value: unknown): CodexTokenUsage | undefined {
    if (!isRecord(value)) {
      return undefined;
    }

    return {
      inputTokens: numberOrZero(value.input_tokens),
      cachedInputTokens: numberOrZero(value.cached_input_tokens),
      outputTokens: numberOrZero(value.output_tokens),
      reasoningOutputTokens: numberOrZero(value.reasoning_output_tokens),
      totalTokens: numberOrZero(value.total_tokens)
    };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" ? value : 0;
}
