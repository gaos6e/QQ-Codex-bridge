import fs from "node:fs/promises";
import path from "node:path";
import type { CodexModelSettings, ReasoningEffort } from "../types.js";

type CodexModelSettingsEntry = CodexModelSettings & {
  createdAt: string;
  updatedAt: string;
};

type CodexModelSettingsFile = {
  version: 1;
  sessions: Record<string, CodexModelSettingsEntry>;
};

const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "minimal", "low", "medium", "high", "xhigh"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSettingsEntry(value: unknown): value is CodexModelSettingsEntry {
  return (
    isRecord(value) &&
    typeof value.model === "string" &&
    value.model.trim().length > 0 &&
    typeof value.reasoningEffort === "string" &&
    REASONING_EFFORTS.has(value.reasoningEffort as ReasoningEffort) &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

export class CodexModelSettingsStore {
  private readonly sessions = new Map<string, CodexModelSettingsEntry>();
  private loaded = false;

  constructor(private readonly filePath: string) {}

  async get(sessionKey: string): Promise<CodexModelSettings | undefined> {
    await this.load();
    const entry = this.sessions.get(sessionKey);
    return entry ? { model: entry.model, reasoningEffort: entry.reasoningEffort } : undefined;
  }

  async has(sessionKey: string): Promise<boolean> {
    await this.load();
    return this.sessions.has(sessionKey);
  }

  async set(sessionKey: string, settings: CodexModelSettings): Promise<void> {
    await this.load();
    const now = new Date().toISOString();
    const current = this.sessions.get(sessionKey);
    this.sessions.set(sessionKey, {
      ...settings,
      createdAt: current?.createdAt ?? now,
      updatedAt: now
    });
    await this.save();
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }

    this.loaded = true;
    let raw = "";
    try {
      raw = await fs.readFile(this.filePath, "utf8");
    } catch {
      return;
    }

    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
      return;
    }

    for (const [sessionKey, entry] of Object.entries(parsed.sessions)) {
      if (isSettingsEntry(entry)) {
        this.sessions.set(sessionKey, entry);
      }
    }
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: CodexModelSettingsFile = {
      version: 1,
      sessions: Object.fromEntries([...this.sessions.entries()].sort(([left], [right]) => left.localeCompare(right)))
    };
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }
}
