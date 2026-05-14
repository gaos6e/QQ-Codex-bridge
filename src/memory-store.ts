import fs from "node:fs/promises";
import path from "node:path";

export type MemoryWriteMode = "explicit" | "auto";

export type MemorySource = {
  sessionKey: string;
  messageType: "private" | "group";
  userId: string;
  groupId?: string;
};

export type MemoryCandidate = {
  text: string;
  keywords?: string[];
};

export type MemoryWriteRequest = {
  mode: MemoryWriteMode;
  source: MemorySource;
  originalText: string;
  memories: MemoryCandidate[];
  createdAt?: string;
};

export type MemoryWriteResult = {
  written: number;
  duplicates: number;
  skipped: number;
};

const SUMMARY_FILE = "memory_summary.md";
const REGISTRY_FILE = "MEMORY.md";
const RAW_FILE = "raw_memories.md";
const AUTO_SECTION = "## 自动沉淀记忆";

const SECRET_PATTERN = /(api\s*key|token|cookie|password|secret|access[_-]?token|密码|密钥|令牌|访问令牌|私钥)/iu;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /\b[A-Z]:\\[^\s，。；;]+/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeMemoryText(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/gu, "").toLowerCase();
}

function sanitizeKeywords(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean))].slice(0, 8);
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(trimmed);
  return fenceMatch ? fenceMatch[1]?.trim() ?? "" : trimmed;
}

export function parseMemoryExtractionResult(text: string): MemoryCandidate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(text));
  } catch {
    return [];
  }

  const rawMemories = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.memories) ? parsed.memories : [];
  return rawMemories
    .map((item): MemoryCandidate | undefined => {
      if (!isRecord(item) || typeof item.text !== "string") {
        return undefined;
      }
      const memoryText = item.text.trim();
      if (!memoryText) {
        return undefined;
      }
      return {
        text: memoryText,
        keywords: sanitizeKeywords(item.keywords)
      };
    })
    .filter((item): item is MemoryCandidate => item !== undefined);
}

export class QqBridgeMemoryStore {
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly rootPath: string) {}

  write(request: MemoryWriteRequest): Promise<MemoryWriteResult> {
    const run = this.writeQueue.then(() => this.writeNow(request), () => this.writeNow(request));
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private async writeNow(request: MemoryWriteRequest): Promise<MemoryWriteResult> {
    await fs.mkdir(this.rootPath, { recursive: true });
    const summaryPath = path.join(this.rootPath, SUMMARY_FILE);
    const registryPath = path.join(this.rootPath, REGISTRY_FILE);
    const rawPath = path.join(this.rootPath, RAW_FILE);

    let summary = await readTextFile(summaryPath, "# QQ bridge memories\n\nQQ bridge 专用 Codex memories。\n");
    let registry = await readTextFile(registryPath, "# QQ bridge memory registry\n");
    let raw = await readTextFile(rawPath, "# Raw Memories\n");

    const seen = new Set<string>();
    for (const content of [summary, registry, raw]) {
      for (const line of content.split(/\r?\n/u)) {
        const normalized = normalizeMemoryText(line.replace(/^[-*]\s*/u, "").replace(/^- desc:\s*/u, ""));
        if (normalized) {
          seen.add(normalized);
        }
      }
    }

    const createdAt = request.createdAt ?? new Date().toISOString();
    const accepted: Required<MemoryCandidate>[] = [];
    let duplicates = 0;
    let skipped = 0;

    for (const candidate of request.memories) {
      const normalized = normalizeMemoryText(candidate.text);
      if (!normalized || shouldSkipCandidate(candidate.text, request.mode)) {
        skipped += 1;
        continue;
      }
      if (seen.has(normalized)) {
        duplicates += 1;
        continue;
      }
      seen.add(normalized);
      accepted.push({
        text: candidate.text.trim(),
        keywords: [...new Set((candidate.keywords ?? []).map((item) => item.trim()).filter(Boolean))].slice(0, 8)
      });
    }

    if (accepted.length === 0) {
      return { written: 0, duplicates, skipped };
    }

    summary = appendSectionLines(
      summary,
      AUTO_SECTION,
      accepted.map((item) => `- ${item.text}`)
    );
    registry = appendSectionLines(
      registry,
      AUTO_SECTION,
      accepted.flatMap((item) => [
        "",
        `- keywords: ${formatKeywords(item)}`,
        `- desc: ${item.text}`
      ])
    );
    raw = appendRawEntries(
      raw,
      request,
      accepted.map((item) => item.text),
      createdAt
    );

    await writeTextFile(summaryPath, summary);
    await writeTextFile(registryPath, registry);
    await writeTextFile(rawPath, raw);

    return { written: accepted.length, duplicates, skipped };
  }
}

function shouldSkipCandidate(text: string, mode: MemoryWriteMode): boolean {
  if (SECRET_PATTERN.test(text)) {
    return true;
  }
  return mode === "auto" && WINDOWS_ABSOLUTE_PATH_PATTERN.test(text);
}

async function readTextFile(filePath: string, fallback: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return fallback;
  }
}

async function writeTextFile(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${content.trimEnd()}\n`, "utf8");
  await fs.rename(tmpPath, filePath);
}

function appendSectionLines(content: string, sectionHeader: string, lines: string[]): string {
  const normalized = `${content.trimEnd()}\n`;
  const block = lines.join("\n").trimEnd();
  if (!normalized.includes(sectionHeader)) {
    return `${normalized}\n${sectionHeader}\n\n${block}\n`;
  }
  return `${normalized}${block}\n`;
}

function appendRawEntries(content: string, request: MemoryWriteRequest, memoryTexts: string[], createdAt: string): string {
  const source = formatSource(request.source);
  const original = request.originalText.trim().replace(/\s+/gu, " ").slice(0, 500);
  const lines = memoryTexts.flatMap((text) => [
    "",
    `## ${createdAt}`,
    "",
    `- mode: ${request.mode}`,
    `- sessionKey: ${request.source.sessionKey}`,
    `- source: ${source}`,
    `- original: ${original}`,
    `- memory: ${text}`
  ]);
  return `${content.trimEnd()}\n${lines.join("\n")}\n`;
}

function formatKeywords(candidate: Required<MemoryCandidate>): string {
  const keywords = candidate.keywords.length > 0 ? candidate.keywords : candidate.text.split(/[，,。；;\s]+/u).filter(Boolean).slice(0, 5);
  return keywords.join(", ");
}

function formatSource(source: MemorySource): string {
  if (source.messageType === "group") {
    return `group ${source.groupId ?? "unknown"}, user ${source.userId}`;
  }
  return `private user ${source.userId}`;
}
