export type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type ApprovalPolicy = "untrusted" | "on-failure" | "on-request" | "never";
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ReplyLater = (text: string) => Promise<void>;

export interface CodexPermissionOverride {
  sandbox?: SandboxMode;
  approvalPolicy?: ApprovalPolicy;
}

export interface CodexSessionOverride extends CodexPermissionOverride {
  codexHome?: string;
  cwd?: string;
  profile?: string;
}

export interface CodexModelSettings {
  model: string;
  reasoningEffort: ReasoningEffort;
}

export interface LocalCodexConfig {
  enabled: boolean;
  allowedSessionKeys: string[];
  command: string;
  codexHome: string;
  cwd: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  profile: string;
  sandbox: SandboxMode;
  approvalPolicy: ApprovalPolicy;
  enableSearch: boolean;
  ephemeral: boolean;
  skipGitRepoCheck: boolean;
  timeoutMs: number;
  systemPrefix: string;
  projectScanLimit?: number;
  projectListLimit?: number;
  statePath?: string;
}

export interface ClawvardConfig {
  enabled: boolean;
  baseUrl: string;
  agentName: string;
  agentToken: string;
  agentTokenEnv: string;
}

export interface ScheduledCodexTaskConfig {
  id: string;
  name?: string;
  enabled: boolean;
  sessionKey: string;
  sessionKeys?: string[];
  prompt: string;
  cron?: string;
  intervalMs?: number;
  intervalMinutes?: number;
  timezone?: string;
  runOnStart?: boolean;
  allowOverlap?: boolean;
  codexSessionKey?: string;
  ephemeral?: boolean;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  timeoutMs?: number;
  notifyOnError?: boolean;
}

export interface SchedulerConfig {
  enabled: boolean;
  timezone: string;
  tasks: ScheduledCodexTaskConfig[];
}

export interface MemoryConfig {
  enabled: boolean;
  rootPath: string;
  autoExtractFromReplies: boolean;
  explicitCommandEnabled: boolean;
  maxInputChars: number;
  maxItemsPerBatch: number;
  extractionTimeoutMs: number;
}

export interface GroupParticipationConfig {
  enabled: boolean;
  delayedReplyMs: number;
  maxDelayedMessages: number;
  decisionEnabled: boolean;
  decisionTimeoutMs: number;
  suppressedContextMaxBatches: number;
  directAddressKeywords: string[];
  publicQuestionKeywords: string[];
}

export interface BridgeConfig {
  bridge: {
    maxPromptChars: number;
    conversationTurns: number;
    maxQueuedMessages: number;
  };
  codex: {
    command: string;
    codexHome: string;
    cwd: string;
    model: string;
    reasoningEffort: ReasoningEffort;
    profile: string;
    sandbox: SandboxMode;
    approvalPolicy: ApprovalPolicy;
    enableSearch: boolean;
    ephemeral: boolean;
    sessionMapPath: string;
    sessionOverrides: Record<string, CodexSessionOverride>;
    skipGitRepoCheck: boolean;
    timeoutMs: number;
    systemPrefix: string;
  };
  localCodex: LocalCodexConfig;
  clawvard: ClawvardConfig;
  scheduler: SchedulerConfig;
  memory: MemoryConfig;
  groupParticipation: GroupParticipationConfig;
  onebot: {
    enabled: boolean;
    wsUrl: string;
    accessToken: string;
    selfId: string;
    allowedGroups: string[];
    allowedUsers: string[];
    ignoredTexts: string[];
    replyPrefix: string;
    maxReplyChars: number;
  };
}

export type InboundMediaKind = "image" | "animation" | "video";
export type InboundMediaSourceType = "url" | "base64";

export interface InboundMedia {
  kind: InboundMediaKind;
  source?: string;
  sourceType?: InboundMediaSourceType;
  fileName?: string;
  mimeType?: string;
  label?: string;
}

export interface InboundMessage {
  sessionKey: string;
  messageType: "private" | "group";
  userId: string;
  groupId?: string;
  text: string;
  media?: InboundMedia[];
  mentions?: string[];
  botSelfId?: string;
}

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export interface CodexRunResult {
  text: string;
  sessionId?: string;
  exitCode: number;
  stderr: string;
  stdout: string;
  durationMs: number;
}

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: number;
}

export interface CodexRateLimitSnapshot {
  primary?: CodexRateLimitWindow;
  secondary?: CodexRateLimitWindow;
  planType?: string;
  capturedAt?: string;
}

export interface CodexTokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface CodexContextSnapshot {
  totalTokenUsage?: CodexTokenUsage;
  lastTokenUsage?: CodexTokenUsage;
  modelContextWindow?: number;
  capturedAt?: string;
}
