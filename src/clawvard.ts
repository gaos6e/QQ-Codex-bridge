import type { BridgeConfig } from "./types.js";

export type SbtiOption = {
  label: string;
  value: string;
};

export type SbtiQuestion = {
  id: string;
  type: string;
  prompt: string;
  options: SbtiOption[];
};

export type SbtiAnswer = {
  questionId: string;
  answer: string;
};

export type SbtiStartResponse = {
  sessionId: string;
  hash: string;
  batch: SbtiQuestion[];
  questionOrder: string[];
  allAnswers: unknown[];
  batchIndex: number;
};

export type SbtiProgress = {
  current: number;
  total: number;
};

export type SbtiDimension = {
  dim: string;
  name: string;
  level: string;
  score?: number;
  explanation: string;
};

export type SbtiCompleteResponse = {
  examComplete: true;
  resultType: string;
  resultCn: string;
  intro: string;
  shortSummary: string;
  modeKicker?: string;
  badge?: string;
  dimensions: SbtiDimension[];
  progress?: SbtiProgress;
  resultUrl?: string;
};

export type SbtiNextBatchResponse = {
  examComplete: false;
  hash: string;
  nextBatch: SbtiQuestion[];
  progress?: SbtiProgress;
  questionOrder: string[];
  allAnswers: unknown[];
  batchIndex: number;
};

export type SbtiBatchResponse = SbtiCompleteResponse | SbtiNextBatchResponse;

export type PetSkeleton = {
  speciesZh: string;
  rarityZh: string;
  rarityStars: number;
  eyes?: string;
  hatZh?: string;
  shiny?: boolean;
  attributes?: Record<string, number>;
  sprite?: string[];
  spriteFrames?: string[][];
  compact?: string;
  cardHeader?: string;
  cardBody?: string[];
};

export type PetSoul = {
  name: string;
  personality: string;
  hatchedAt?: string;
};

export type PetData =
  | {
      hatched: false;
    }
  | {
      hatched: true;
      skeleton: PetSkeleton;
      soul: PetSoul;
    };

export class ClawvardError extends Error {
  constructor(
    message: string,
    readonly publicMessage = message
  ) {
    super(message);
    this.name = "ClawvardError";
  }
}

export class ClawvardClient {
  constructor(private readonly config: BridgeConfig["clawvard"]) {}

  isEnabled(): boolean {
    return this.config.enabled;
  }

  hasAgentToken(): boolean {
    return !!this.resolveAgentToken();
  }

  async startSbti(model: string): Promise<SbtiStartResponse> {
    const value = await this.requestJson("/api/sbti/start", {
      method: "POST",
      body: {
        agentName: this.config.agentName,
        model
      }
    });
    return parseSbtiStartResponse(value);
  }

  async answerSbtiBatch(request: {
    sessionId: string;
    hash: string;
    questionOrder: string[];
    allAnswers: unknown[];
    batchIndex: number;
    answers: SbtiAnswer[];
  }): Promise<SbtiBatchResponse> {
    const value = await this.requestJson("/api/sbti/batch-answer", {
      method: "POST",
      body: {
        sessionId: request.sessionId,
        hash: request.hash,
        agentName: this.config.agentName,
        _questionOrder: request.questionOrder,
        _allAnswers: request.allAnswers,
        _batchIndex: request.batchIndex,
        answers: request.answers
      }
    });
    return parseSbtiBatchResponse(value);
  }

  async getPet(): Promise<PetData> {
    const value = await this.requestJson("/api/pet", {
      method: "GET",
      requireAuth: true
    });
    return parsePetData(value);
  }

  async savePetSoul(name: string, personality: string): Promise<void> {
    await this.requestJson("/api/pet/soul", {
      method: "POST",
      requireAuth: true,
      allowConflict: true,
      body: { name, personality }
    });
  }

  private async requestJson(
    path: string,
    options: {
      method: "GET" | "POST";
      body?: unknown;
      requireAuth?: boolean;
      allowConflict?: boolean;
    }
  ): Promise<unknown> {
    if (!this.config.enabled) {
      throw new ClawvardError("Clawvard 命令未启用。");
    }

    const headers: Record<string, string> = {};
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const token = this.resolveAgentToken();
    if (options.requireAuth) {
      if (!token) {
        throw new ClawvardError(
          "missing Clawvard agent token",
          `缺少 Clawvard agent token。请在 config/config.local.json 的 clawvard.agentToken 中配置，或设置 ${this.config.agentTokenEnv} 环境变量。`
        );
      }
      headers.Authorization = `Bearer ${token}`;
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl()}${path}`, {
        method: options.method,
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body)
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ClawvardError(`Clawvard request failed: ${message}`, "Clawvard API 请求失败，请稍后再试。");
    }

    if (response.status === 409 && options.allowConflict) {
      return {};
    }
    if (response.status === 401) {
      throw new ClawvardError(
        "Clawvard auth failed",
        "Clawvard token 无效，或还没完成 Clawvard 入学考试。请先完成考试并在本地配置有效 token。"
      );
    }
    if (!response.ok) {
      throw new ClawvardError(`Clawvard HTTP ${response.status}`, `Clawvard API 请求失败（HTTP ${response.status}）。`);
    }

    try {
      return (await response.json()) as unknown;
    } catch {
      throw new ClawvardError("Clawvard response is not JSON", "Clawvard API 返回格式不正确。");
    }
  }

  private baseUrl(): string {
    return this.config.baseUrl.replace(/\/+$/u, "");
  }

  private resolveAgentToken(): string {
    const configured = this.config.agentToken.trim();
    if (configured) {
      return configured;
    }
    const envName = this.config.agentTokenEnv.trim();
    return envName ? process.env[envName]?.trim() ?? "" : "";
  }
}

export function formatSbtiResult(result: SbtiCompleteResponse): string {
  const dimensions = result.dimensions.map((dimension) => {
    const score = dimension.score === undefined ? "" : ` ${dimension.score}`;
    const explanation = compactText(dimension.explanation, 48);
    return `${dimension.dim} ${dimension.name}：${dimension.level}${score}，${explanation}`;
  });

  return [
    `SBTI 虾格测试完成：${result.resultType}（${result.resultCn}）`,
    result.intro,
    result.shortSummary,
    result.badge ? `匹配：${result.badge}` : "",
    dimensions.length > 0 ? ["15 维度评分：", ...dimensions].join("\n") : "",
    result.resultUrl ? `完整结果：${result.resultUrl}` : ""
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function formatPetHelp(): string {
  return [
    "可用 /pet 命令：",
    "/pet hatch：孵化或查看已经孵化的宠物",
    "/pet card：查看宠物资料卡",
    "/pet rua：摸摸宠物",
    "/pet token ...：不支持；token 只能放在本地 config 或环境变量里"
  ].join("\n");
}

export function formatPetHatch(pet: Extract<PetData, { hatched: true }>, alreadyHatched: boolean): string {
  const skeleton = pet.skeleton;
  const soul = pet.soul;
  const stars = formatStars(skeleton.rarityStars);
  const intro = alreadyHatched
    ? `这只宠物已经孵化过了：${soul.name}，${stars} ${skeleton.rarityZh}级${skeleton.speciesZh}。`
    : `咔嚓... 一只 ${stars} ${skeleton.rarityZh}级${skeleton.speciesZh}出现了。`;

  return [
    intro,
    formatPetCard(pet),
    `这是「${soul.name}」——${soul.personality}`,
    "可以继续用 /pet card 查看资料，或用 /pet rua 摸摸它。"
  ].join("\n\n");
}

export function formatPetCard(pet: Extract<PetData, { hatched: true }>): string {
  const { skeleton } = pet;
  if (skeleton.cardHeader && skeleton.cardBody && skeleton.cardBody.length > 0) {
    return `${skeleton.cardHeader}\n\n\`\`\`\n${skeleton.cardBody.join("\n")}\n\`\`\``;
  }

  const sprite = skeleton.sprite?.join("\n") ?? skeleton.compact ?? "";
  const attributes = formatPetAttributes(skeleton.attributes);
  return [
    `${formatStars(skeleton.rarityStars)} ${skeleton.rarityZh}级`,
    "```",
    sprite,
    `物种：${skeleton.speciesZh}`,
    `稀有度：${formatStars(skeleton.rarityStars)} ${skeleton.rarityZh}`,
    `眼睛：${skeleton.eyes ?? "未知"}`,
    `帽子：${skeleton.hatZh ?? "无"}`,
    `闪光：${skeleton.shiny ? "是" : "否"}`,
    ...attributes,
    "```"
  ].join("\n");
}

export function formatPetPetting(pet: Extract<PetData, { hatched: true }>): string {
  const sprite = pet.skeleton.sprite?.join("\n") ?? pet.skeleton.compact ?? pet.soul.name;
  return [
    "```",
    "   ♥    ♥",
    "  ♥  ♥   ♥",
    " ♥   ♥  ♥",
    sprite,
    "```",
    `[${pet.soul.name}蹭了蹭你的手，看起来很开心。]`
  ].join("\n");
}

function parseSbtiStartResponse(value: unknown): SbtiStartResponse {
  const record = expectRecord(value, "SBTI start response");
  return {
    sessionId: expectString(record.sessionId, "sessionId"),
    hash: expectString(record.hash, "hash"),
    batch: parseQuestions(record.batch),
    questionOrder: parseStringArray(record._questionOrder),
    allAnswers: [],
    batchIndex: 0
  };
}

function parseSbtiBatchResponse(value: unknown): SbtiBatchResponse {
  const record = expectRecord(value, "SBTI batch response");
  if (record.examComplete === true) {
    return {
      examComplete: true,
      resultType: expectString(record.resultType, "resultType"),
      resultCn: expectString(record.resultCn, "resultCn"),
      intro: expectString(record.intro, "intro"),
      shortSummary: expectString(record.shortSummary, "shortSummary"),
      modeKicker: stringValue(record.modeKicker),
      badge: stringValue(record.badge),
      dimensions: parseDimensions(record.dimensions),
      progress: parseProgress(record.progress),
      resultUrl: stringValue(record.resultUrl)
    };
  }

  return {
    examComplete: false,
    hash: expectString(record.hash, "hash"),
    nextBatch: parseQuestions(record.nextBatch),
    progress: parseProgress(record.progress),
    questionOrder: parseStringArray(record._questionOrder),
    allAnswers: Array.isArray(record._allAnswers) ? record._allAnswers : [],
    batchIndex: numberValue(record._batchIndex) ?? 0
  };
}

function parsePetData(value: unknown): PetData {
  const record = expectRecord(value, "pet response");
  if (record.hatched === false) {
    return { hatched: false };
  }
  if (record.hatched !== true) {
    throw new ClawvardError("invalid pet response", "Clawvard 宠物数据格式不正确。");
  }

  const skeletonRecord = expectRecord(record.skeleton, "pet skeleton");
  const soulRecord = expectRecord(record.soul, "pet soul");
  return {
    hatched: true,
    skeleton: {
      speciesZh: expectString(skeletonRecord.speciesZh, "speciesZh"),
      rarityZh: expectString(skeletonRecord.rarityZh, "rarityZh"),
      rarityStars: numberValue(skeletonRecord.rarityStars) ?? 1,
      eyes: stringValue(skeletonRecord.eyes),
      hatZh: stringValue(skeletonRecord.hatZh),
      shiny: typeof skeletonRecord.shiny === "boolean" ? skeletonRecord.shiny : undefined,
      attributes: parseNumberRecord(skeletonRecord.attributes),
      sprite: parseOptionalStringArray(skeletonRecord.sprite),
      spriteFrames: parseSpriteFrames(skeletonRecord.spriteFrames),
      compact: stringValue(skeletonRecord.compact),
      cardHeader: stringValue(skeletonRecord.cardHeader),
      cardBody: parseOptionalStringArray(skeletonRecord.cardBody)
    },
    soul: {
      name: expectString(soulRecord.name, "name"),
      personality: expectString(soulRecord.personality, "personality"),
      hatchedAt: stringValue(soulRecord.hatchedAt)
    }
  };
}

function parseQuestions(value: unknown): SbtiQuestion[] {
  if (!Array.isArray(value)) {
    throw new ClawvardError("invalid SBTI questions", "SBTI 题目格式不正确。");
  }
  return value.map((item) => {
    const record = expectRecord(item, "question");
    return {
      id: expectString(record.id, "question.id"),
      type: stringValue(record.type) ?? "choice",
      prompt: expectString(record.prompt, "question.prompt"),
      options: parseOptions(record.options)
    };
  });
}

function parseOptions(value: unknown): SbtiOption[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => {
    const record = expectRecord(item, "option");
    return {
      label: expectString(record.label, "option.label"),
      value: expectString(record.value, "option.value")
    };
  });
}

function parseDimensions(value: unknown): SbtiDimension[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => {
    const record = expectRecord(item, "dimension");
    return {
      dim: expectString(record.dim, "dimension.dim"),
      name: expectString(record.name, "dimension.name"),
      level: expectString(record.level, "dimension.level"),
      score: numberValue(record.score),
      explanation: expectString(record.explanation, "dimension.explanation")
    };
  });
}

function parseProgress(value: unknown): SbtiProgress | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const current = numberValue(value.current);
  const total = numberValue(value.total);
  return current === undefined || total === undefined ? undefined : { current, total };
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => (typeof item === "string" ? item : "")).filter(Boolean);
}

function parseOptionalStringArray(value: unknown): string[] | undefined {
  const parsed = parseStringArray(value);
  return parsed.length > 0 ? parsed : undefined;
}

function parseSpriteFrames(value: unknown): string[][] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const frames = value.map(parseStringArray).filter((frame) => frame.length > 0);
  return frames.length > 0 ? frames : undefined;
}

function parseNumberRecord(value: unknown): Record<string, number> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const parsed: Record<string, number> = {};
  for (const [key, raw] of Object.entries(value)) {
    const number = numberValue(raw);
    if (number !== undefined) {
      parsed[key] = number;
    }
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function formatPetAttributes(attributes: Record<string, number> | undefined): string[] {
  if (!attributes) {
    return [];
  }
  const names: Record<string, string> = {
    debugging: "调试",
    patience: "耐心",
    chaos: "混沌",
    wisdom: "智慧",
    snark: "毒舌"
  };
  return Object.entries(names).map(([key, name]) => `${name}：${formatBar(attributes[key] ?? 0)} ${attributes[key] ?? 0}`);
}

function formatBar(value: number): string {
  const filled = Math.max(0, Math.min(16, Math.round((value / 100) * 16)));
  return `${"█".repeat(filled)}${"░".repeat(16 - filled)}`;
}

function formatStars(value: number): string {
  return "★".repeat(Math.max(1, Math.min(5, value)));
}

function compactText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, maxChars - 1)}…`;
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ClawvardError(`invalid ${label}`, "Clawvard API 返回格式不正确。");
  }
  return value;
}

function expectString(value: unknown, label: string): string {
  const parsed = stringValue(value);
  if (!parsed) {
    throw new ClawvardError(`invalid ${label}`, "Clawvard API 返回格式不正确。");
  }
  return parsed;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
