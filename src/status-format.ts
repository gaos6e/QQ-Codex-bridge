import type { CodexAccountInfo } from "./codex/account.js";
import type {
  CodexContextSnapshot,
  CodexRateLimitSnapshot,
  CodexRateLimitWindow,
  CodexTokenUsage
} from "./types.js";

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

export function shortSessionId(sessionId: string): string {
  return sessionId.length > 13 ? `${sessionId.slice(0, 8)}...${sessionId.slice(-4)}` : sessionId;
}

export function formatAccountInfo(account: CodexAccountInfo, planType: string | undefined): string {
  const accountLabel =
    account.email ?? (account.loginType === "api-key" ? "API Key 登录" : account.loginType === "chatgpt" ? "ChatGPT 登录" : "未知");
  const plan = formatPlanType(planType);
  return plan ? `${accountLabel} (${plan})` : accountLabel;
}

export function formatContextSnapshot(snapshot: CodexContextSnapshot | undefined): string {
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

export function formatRateLimits(snapshot: CodexRateLimitSnapshot | undefined): string {
  if (!snapshot) {
    return "暂无额度快照";
  }

  const windows = [formatRateLimitWindow("短期", snapshot.primary), formatRateLimitWindow("长期", snapshot.secondary)]
    .filter(Boolean)
    .join("；");
  return windows || "暂无额度快照";
}

function formatPlanType(planType: string | undefined): string | undefined {
  const rawPlan = planType?.trim();
  if (!rawPlan) {
    return undefined;
  }

  return PLAN_TYPE_DISPLAY_NAMES[rawPlan.toLowerCase()] ?? rawPlan;
}

function formatContextWindow(usage: CodexTokenUsage, contextWindow: number | undefined): string {
  if (!contextWindow || contextWindow <= 0) {
    return "";
  }

  const percent = (usage.totalTokens / contextWindow) * 100;
  return ` / ${formatTokenCount(contextWindow)} (${formatPercent(percent)})`;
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
