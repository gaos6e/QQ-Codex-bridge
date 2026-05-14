export type BridgeCommand = "help" | "status" | "compact" | "reset" | "model";

export type PendingModelCommand = {
  userId: string;
  stage: "model" | "reasoning";
  updatedAt: number;
  selectedModel?: string;
};

export type BridgeAction =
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
      type: "remember";
      text: string;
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

export function parseBridgeCommand(text: string): BridgeCommand | undefined {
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

export function parseSbtiCommand(text: string): boolean {
  return /^\/sbti(?:\s|[:：]|$)/iu.test(text.normalize("NFKC").trim());
}

export function parsePetCommand(text: string): string | undefined {
  const match = /^\/pet(?:\s+|[:：]\s*|$)([\s\S]*)$/iu.exec(text.normalize("NFKC").trim());
  if (!match) {
    return undefined;
  }
  return match[1]?.trim() ?? "";
}

export function parseScheduledTaskCommand(text: string): string | undefined {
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

export function parseLocalCodexTask(text: string): string | undefined {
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

export function parseLocalCodexStop(text: string): boolean {
  const normalized = text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");
  return ["/stop", "/quit", "/exit", "stop", "quit", "exit", "退出本机codex", "停止本机codex"].includes(normalized);
}

export function parseQqForegroundText(text: string): string | undefined {
  const match = /^\/qq\b\s*[:：]?\s*([\s\S]*)$/iu.exec(text.normalize("NFKC").trim());
  if (!match) {
    return undefined;
  }
  return match[1]?.trim() ?? "";
}
