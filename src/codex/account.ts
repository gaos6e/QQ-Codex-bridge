import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BridgeConfig } from "../types.js";

export interface CodexAccountInfo {
  email?: string;
  loginType: "chatgpt" | "api-key" | "unknown";
}

export async function readCodexAccountInfo(config: BridgeConfig["codex"]): Promise<CodexAccountInfo> {
  const authPath = path.join(config.codexHome || path.join(os.homedir(), ".codex"), "auth.json");
  const text = await fs.readFile(authPath, "utf8").catch(() => "");
  if (!text.trim()) {
    return { loginType: "unknown" };
  }

  try {
    const auth = JSON.parse(text) as unknown;
    if (!isRecord(auth)) {
      return { loginType: "unknown" };
    }

    if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim()) {
      return { loginType: "api-key" };
    }

    if (isRecord(auth.tokens)) {
      const email = typeof auth.tokens.id_token === "string" ? extractEmailFromJwt(auth.tokens.id_token) : undefined;
      return { loginType: "chatgpt", email };
    }
  } catch {
    return { loginType: "unknown" };
  }

  return { loginType: "unknown" };
}

function extractEmailFromJwt(token: string): string | undefined {
  const [, payload] = token.split(".");
  if (!payload) {
    return undefined;
  }

  try {
    // 只解码 JWT payload 中的公开账号信息，不记录或返回 access/refresh token。
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    if (!isRecord(decoded) || typeof decoded.email !== "string") {
      return undefined;
    }
    const email = decoded.email.trim();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
