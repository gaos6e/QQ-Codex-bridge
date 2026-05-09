import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { LocalCodexConfig } from "./types.js";

export type LocalCodexMode = "selecting" | "active";

export type LocalCodexSessionState = {
  mode: LocalCodexMode;
  selectedProjectCwd?: string;
  localSessionId?: string;
  updatedAt: string;
};

export type LocalCodexProject = {
  cwd: string;
  sessionId: string;
  timestamp: string;
  mtimeMs: number;
};

type LocalCodexStateFile = {
  version: 1;
  sessions: Record<string, LocalCodexSessionState>;
};

type SessionFileInfo = {
  path: string;
  mtimeMs: number;
};

export class LocalCodexStateStore {
  private readonly sessions = new Map<string, LocalCodexSessionState>();
  private loaded = false;

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    this.loaded = true;

    const raw = await fs.readFile(this.filePath, "utf8").catch(() => "");
    if (!raw.trim()) {
      return;
    }

    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!isRecord(parsed) || !isRecord(parsed.sessions)) {
        return;
      }
      for (const [sessionKey, value] of Object.entries(parsed.sessions)) {
        if (isSessionState(value)) {
          this.sessions.set(sessionKey, { ...value });
        }
      }
    } catch {
      return;
    }
  }

  get(sessionKey: string): LocalCodexSessionState | undefined {
    const state = this.sessions.get(sessionKey);
    return state ? { ...state } : undefined;
  }

  isSelecting(sessionKey: string): boolean {
    return this.sessions.get(sessionKey)?.mode === "selecting";
  }

  isActive(sessionKey: string): boolean {
    return this.sessions.get(sessionKey)?.mode === "active";
  }

  async setSelecting(sessionKey: string): Promise<void> {
    const current = this.sessions.get(sessionKey);
    this.sessions.set(sessionKey, {
      mode: "selecting",
      selectedProjectCwd: current?.selectedProjectCwd,
      localSessionId: current?.localSessionId,
      updatedAt: new Date().toISOString()
    });
    await this.save();
  }

  async activate(sessionKey: string, cwd: string): Promise<void> {
    this.sessions.set(sessionKey, {
      mode: "active",
      selectedProjectCwd: cwd,
      updatedAt: new Date().toISOString()
    });
    await this.save();
  }

  async setSessionId(sessionKey: string, sessionId: string): Promise<void> {
    const current = this.sessions.get(sessionKey);
    if (!current || current.mode !== "active" || !current.selectedProjectCwd) {
      return;
    }
    this.sessions.set(sessionKey, {
      ...current,
      localSessionId: sessionId,
      updatedAt: new Date().toISOString()
    });
    await this.save();
  }

  async clearSessionId(sessionKey: string): Promise<void> {
    const current = this.sessions.get(sessionKey);
    if (!current || current.mode !== "active") {
      return;
    }
    this.sessions.set(sessionKey, {
      mode: "active",
      selectedProjectCwd: current.selectedProjectCwd,
      updatedAt: new Date().toISOString()
    });
    await this.save();
  }

  async stop(sessionKey: string): Promise<void> {
    this.sessions.delete(sessionKey);
    await this.save();
  }

  private async save(): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    const payload: LocalCodexStateFile = {
      version: 1,
      sessions: Object.fromEntries([...this.sessions.entries()].sort(([left], [right]) => left.localeCompare(right)))
    };
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    await fs.rename(tmpPath, this.filePath);
  }
}

export async function listRecentLocalCodexProjects(config: LocalCodexConfig): Promise<LocalCodexProject[]> {
  const sessionsDir = path.join(config.codexHome || path.join(os.homedir(), ".codex"), "sessions");
  const scanLimit = Math.max(1, config.projectScanLimit ?? 80);
  const listLimit = Math.max(1, config.projectListLimit ?? 10);
  const files = (await listJsonlFiles(sessionsDir).catch(() => []))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, scanLimit);

  const projects = new Map<string, LocalCodexProject>();
  for (const file of files) {
    const meta = await readSessionMeta(file.path);
    if (!meta?.cwd || !meta.sessionId || projects.has(normalizePathKey(meta.cwd))) {
      continue;
    }
    if (!(await isExistingDirectory(meta.cwd))) {
      continue;
    }
    projects.set(normalizePathKey(meta.cwd), {
      cwd: meta.cwd,
      sessionId: meta.sessionId,
      timestamp: meta.timestamp,
      mtimeMs: file.mtimeMs
    });
    if (projects.size >= listLimit) {
      break;
    }
  }

  return [...projects.values()].sort((left, right) => right.mtimeMs - left.mtimeMs);
}

export function findProjectChoice(projects: readonly LocalCodexProject[], text: string): LocalCodexProject | undefined {
  const normalized = text.normalize("NFKC").trim();
  if (!normalized) {
    return undefined;
  }

  if (/^[1-9]\d*$/u.test(normalized)) {
    const index = Number(normalized) - 1;
    return index >= 0 && index < projects.length ? projects[index] : undefined;
  }

  const choiceKey = normalizePathKey(normalized);
  return projects.find((project) => normalizePathKey(project.cwd) === choiceKey);
}

function normalizePathKey(value: string): string {
  return path.resolve(value).toLowerCase();
}

async function listJsonlFiles(dirPath: string): Promise<SessionFileInfo[]> {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const files: SessionFileInfo[] = [];
  for (const entry of entries) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listJsonlFiles(entryPath)));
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

async function readSessionMeta(filePath: string): Promise<{ cwd: string; sessionId: string; timestamp: string } | undefined> {
  const firstLine = await readFirstLine(filePath);
  if (!firstLine) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(firstLine) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.payload)) {
      return undefined;
    }
    const payload = parsed.payload;
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const sessionId = typeof payload.id === "string" ? payload.id : "";
    const timestamp = typeof payload.timestamp === "string" ? payload.timestamp : "";
    return cwd && sessionId ? { cwd, sessionId, timestamp } : undefined;
  } catch {
    return undefined;
  }
}

async function readFirstLine(filePath: string): Promise<string | undefined> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      lines.close();
      stream.destroy();
      return line;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return undefined;
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  const stat = await fs.stat(dirPath).catch(() => undefined);
  return stat?.isDirectory() ?? false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSessionState(value: unknown): value is LocalCodexSessionState {
  return (
    isRecord(value) &&
    (value.mode === "selecting" || value.mode === "active") &&
    typeof value.updatedAt === "string" &&
    (value.selectedProjectCwd === undefined || typeof value.selectedProjectCwd === "string") &&
    (value.localSessionId === undefined || typeof value.localSessionId === "string")
  );
}
