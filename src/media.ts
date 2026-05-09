import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InboundMedia, InboundMessage } from "./types.js";

const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_ATTACHMENTS = 8;
const FETCH_TIMEOUT_MS = 30_000;
const FFMPEG_TIMEOUT_MS = 60_000;

type PreparedSingleMedia = {
  imagePaths: string[];
  note: string;
};

export type PreparedMediaBatch = {
  imagePaths: string[];
  notesByMessageIndex: string[][];
  cleanup: () => Promise<void>;
};

export class MediaProcessor {
  async prepareMessages(messages: InboundMessage[]): Promise<PreparedMediaBatch> {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "qq-codex-media-"));
    const notesByMessageIndex = messages.map(() => [] as string[]);
    const imagePaths: string[] = [];

    for (const [messageIndex, message] of messages.entries()) {
      for (const [mediaIndex, media] of (message.media ?? []).entries()) {
        const label = this.formatMediaLabel(media, mediaIndex + 1);
        if (imagePaths.length >= MAX_IMAGE_ATTACHMENTS) {
          notesByMessageIndex[messageIndex]?.push(`${label}：超过本次最多 ${MAX_IMAGE_ATTACHMENTS} 张图像附件上限，未传给 Codex。`);
          continue;
        }

        try {
          const prepared = await this.prepareSingleMedia(media, rootDir, imagePaths.length);
          const availableSlots = MAX_IMAGE_ATTACHMENTS - imagePaths.length;
          const acceptedPaths = prepared.imagePaths.slice(0, availableSlots);
          imagePaths.push(...acceptedPaths);
          notesByMessageIndex[messageIndex]?.push(prepared.note);
          if (prepared.imagePaths.length > acceptedPaths.length) {
            notesByMessageIndex[messageIndex]?.push(`${label}：因附件上限，后续 ${prepared.imagePaths.length - acceptedPaths.length} 帧未传入。`);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          notesByMessageIndex[messageIndex]?.push(`${label}：读取失败，${message}`);
        }
      }
    }

    return {
      imagePaths,
      notesByMessageIndex,
      cleanup: async () => {
        await fs.rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
      }
    };
  }

  private async prepareSingleMedia(media: InboundMedia, rootDir: string, ordinal: number): Promise<PreparedSingleMedia> {
    const label = this.formatMediaLabel(media, ordinal + 1);
    if (!media.source || !media.sourceType) {
      return {
        imagePaths: [],
        note: `${label}：OneBot 事件里没有可下载地址或 base64 内容，无法传给 Codex 读取。`
      };
    }

    const inputPath = await this.materializeMedia(media, rootDir, ordinal);
    if (media.kind === "video") {
      const frames = await this.extractFrames(inputPath, rootDir, `video-${ordinal}`, 4, "fps=1/3");
      return {
        imagePaths: frames,
        note: `${label}：已抽取 ${frames.length} 帧作为图像附件传给 Codex。`
      };
    }

    if (media.kind === "animation") {
      const frames = await this.extractFrames(inputPath, rootDir, `animation-${ordinal}`, 4, "fps=1");
      return {
        imagePaths: frames,
        note: `${label}：已抽取 ${frames.length} 帧作为图像附件传给 Codex。`
      };
    }

    const imagePath = await this.normalizeImage(inputPath, rootDir, `image-${ordinal}`);
    return {
      imagePaths: [imagePath],
      note: `${label}：已作为图像附件传给 Codex。`
    };
  }

  private async materializeMedia(media: InboundMedia, rootDir: string, ordinal: number): Promise<string> {
    const source = media.source;
    const sourceType = media.sourceType;
    if (!source || !sourceType) {
      throw new Error("缺少媒体来源");
    }

    const extension = this.inferExtension(media);
    const filePath = path.join(rootDir, `source-${ordinal}-${randomUUID()}${extension}`);
    if (sourceType === "base64") {
      const raw = source.startsWith("base64://") ? source.slice("base64://".length) : source;
      const buffer = Buffer.from(raw, "base64");
      if (buffer.length > MAX_MEDIA_BYTES) {
        throw new Error(`大小超过 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`);
      }
      await fs.writeFile(filePath, buffer);
      return filePath;
    }

    const url = new URL(source);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`不支持的媒体地址协议：${url.protocol}`);
    }

    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      throw new Error(`下载失败 HTTP ${response.status}`);
    }

    const contentLength = Number(response.headers.get("content-length") ?? 0);
    if (contentLength > MAX_MEDIA_BYTES) {
      throw new Error(`大小超过 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`);
    }
    if (!response.body) {
      throw new Error("下载响应没有内容");
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_MEDIA_BYTES) {
        throw new Error(`大小超过 ${Math.round(MAX_MEDIA_BYTES / 1024 / 1024)}MB 上限`);
      }
      chunks.push(chunk);
    }

    await fs.writeFile(filePath, Buffer.concat(chunks));
    return filePath;
  }

  private async normalizeImage(inputPath: string, rootDir: string, prefix: string): Promise<string> {
    const outputPath = path.join(rootDir, `${prefix}.png`);
    try {
      await runFfmpeg(["-hide_banner", "-loglevel", "error", "-y", "-i", inputPath, "-frames:v", "1", outputPath]);
      return outputPath;
    } catch {
      // 如果 ffmpeg 不支持该静态图片格式，仍尝试把原始文件直接交给 Codex。
      return inputPath;
    }
  }

  private async extractFrames(
    inputPath: string,
    rootDir: string,
    prefix: string,
    maxFrames: number,
    frameFilter: string
  ): Promise<string[]> {
    const outputPattern = path.join(rootDir, `${prefix}-%03d.png`);
    await runFfmpeg([
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-i",
      inputPath,
      "-vf",
      frameFilter,
      "-frames:v",
      String(maxFrames),
      outputPattern
    ]);

    const frames = await this.findFrames(rootDir, prefix);
    if (frames.length > 0) {
      return frames;
    }

    const firstFrame = path.join(rootDir, `${prefix}-fallback.png`);
    await runFfmpeg(["-hide_banner", "-loglevel", "error", "-y", "-i", inputPath, "-frames:v", "1", firstFrame]);
    return [firstFrame];
  }

  private async findFrames(rootDir: string, prefix: string): Promise<string[]> {
    const entries = await fs.readdir(rootDir);
    return entries
      .filter((entry) => entry.startsWith(`${prefix}-`) && entry.endsWith(".png"))
      .sort()
      .map((entry) => path.join(rootDir, entry));
  }

  private inferExtension(media: InboundMedia): string {
    const fileExtension = extensionFromName(media.fileName);
    if (fileExtension) {
      return fileExtension;
    }

    if (media.sourceType === "url" && media.source) {
      try {
        const urlExtension = extensionFromName(new URL(media.source).pathname);
        if (urlExtension) {
          return urlExtension;
        }
      } catch {
        // 地址已经在下载阶段校验，这里只用于猜扩展名。
      }
    }

    if (media.mimeType) {
      const mimeExtension = extensionFromMime(media.mimeType);
      if (mimeExtension) {
        return mimeExtension;
      }
    }

    return media.kind === "video" ? ".mp4" : media.kind === "animation" ? ".gif" : ".img";
  }

  private formatMediaLabel(media: InboundMedia, ordinal: number): string {
    const kind = media.kind === "video" ? "视频" : media.kind === "animation" ? "动图" : "图片";
    const name = media.fileName ? ` ${media.fileName}` : "";
    return `${kind}${ordinal}${name}`;
  }
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"]
    });

    let stderr = "";
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      child.kill();
      reject(new Error("ffmpeg 处理超时"));
    }, FFMPEG_TIMEOUT_MS);

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(new Error(`ffmpeg 不可用：${error.message}`));
    });
    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`ffmpeg 处理失败${stderr.trim() ? `：${stderr.trim().slice(0, 120)}` : ""}`));
    });
  });
}

function extensionFromName(name: string | undefined): string {
  if (!name) {
    return "";
  }
  const extension = path.extname(name.split("?")[0] ?? "").toLowerCase();
  return /^[.][a-z0-9]{1,8}$/u.test(extension) ? extension : "";
}

function extensionFromMime(mimeType: string): string {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase();
  switch (normalized) {
    case "image/jpeg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/gif":
      return ".gif";
    case "image/webp":
      return ".webp";
    case "video/mp4":
      return ".mp4";
    case "video/quicktime":
      return ".mov";
    case "video/webm":
      return ".webm";
    default:
      return "";
  }
}
