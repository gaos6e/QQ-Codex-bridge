import fs from "node:fs/promises";
import path from "node:path";

type CodexSessionEntry = {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
};

type CodexSessionIndexFile = {
  version: 1;
  sessions: Record<string, CodexSessionEntry>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSessionEntry(value: unknown): value is CodexSessionEntry {
  return (
    isRecord(value) &&
    typeof value.sessionId === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.updatedAt === "string"
  );
}

export class CodexSessionIndex {
  private readonly sessions = new Map<string, CodexSessionEntry>();
  private loaded = false;

  constructor(private readonly filePath: string) {}

  async get(sessionKey: string): Promise<string | undefined> {
    await this.load();
    return this.sessions.get(sessionKey)?.sessionId;
  }

  async getEntry(sessionKey: string): Promise<CodexSessionEntry | undefined> {
    await this.load();
    const entry = this.sessions.get(sessionKey);
    return entry ? { ...entry } : undefined;
  }

  async set(sessionKey: string, sessionId: string): Promise<void> {
    await this.load();
    const now = new Date().toISOString();
    const current = this.sessions.get(sessionKey);
    this.sessions.set(sessionKey, {
      sessionId,
      createdAt: current?.createdAt ?? now,
      updatedAt: now
    });
    await this.save();
  }

  async reset(sessionKey: string): Promise<void> {
    await this.load();
    this.sessions.delete(sessionKey);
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
      if (isSessionEntry(entry)) {
        this.sessions.set(sessionKey, entry);
      }
    }
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: CodexSessionIndexFile = {
      version: 1,
      sessions: Object.fromEntries([...this.sessions.entries()].sort(([left], [right]) => left.localeCompare(right)))
    };
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }
}
