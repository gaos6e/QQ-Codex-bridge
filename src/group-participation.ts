import type { BridgeConfig, InboundMessage } from "./types.js";

export type GroupParticipationDecisionReason =
  | "private"
  | "disabled"
  | "control"
  | "mentioned-bot"
  | "direct-address"
  | "public-question"
  | "delayed";

export type GroupParticipationDecision = {
  replyMode: "immediate" | "delayed";
  reason: GroupParticipationDecisionReason;
};

export class GroupParticipationManager {
  constructor(
    private readonly config: BridgeConfig["groupParticipation"],
    private readonly defaultSelfId: string
  ) {}

  decide(message: InboundMessage, isControlMessage: boolean): GroupParticipationDecision {
    if (message.messageType !== "group") {
      return immediateDecision("private");
    }
    if (!this.config.enabled) {
      return immediateDecision("disabled");
    }
    if (isControlMessage) {
      return immediateDecision("control");
    }
    if (this.mentionsBot(message)) {
      return immediateDecision("mentioned-bot");
    }
    if (this.isDirectAddress(message.text)) {
      return immediateDecision("direct-address");
    }
    if (this.isPublicQuestion(message.text) && !this.isLikelyPeerDirectedQuestion(message.text)) {
      return immediateDecision("public-question");
    }

    return {
      replyMode: "delayed",
      reason: "delayed"
    };
  }

  private mentionsBot(message: InboundMessage): boolean {
    const selfId = message.botSelfId || this.defaultSelfId;
    return !!selfId && !!message.mentions?.includes(selfId);
  }

  private isDirectAddress(text: string): boolean {
    const compact = normalizeCompact(text);
    if (!compact) {
      return false;
    }

    for (const keyword of this.config.directAddressKeywords) {
      const normalizedKeyword = normalizeCompact(keyword);
      if (!normalizedKeyword) {
        continue;
      }
      if (normalizedKeyword === "codex" && compact.includes("codex")) {
        return true;
      }
      if (normalizedKeyword === "ai") {
        if (/\bai\b/iu.test(text) && /(?:你|帮|看|总结|评价|分析|回答|来|觉得|怎么|如何)/u.test(text)) {
          return true;
        }
        continue;
      }
      if (
        compact.includes(normalizedKeyword) &&
        /(?:你|帮|看|总结|评价|分析|回答|来|觉得|怎么|如何|说|解释)/u.test(compact)
      ) {
        return true;
      }
    }

    return false;
  }

  private isPublicQuestion(text: string): boolean {
    const compact = normalizeCompact(text);
    if (!compact) {
      return false;
    }
    if (this.config.publicQuestionKeywords.some((keyword) => compact.includes(normalizeCompact(keyword)))) {
      return true;
    }
    return /[?？]/u.test(text) && !this.isLikelyPeerDirectedQuestion(text);
  }

  private isLikelyPeerDirectedQuestion(text: string): boolean {
    const compact = normalizeCompact(text);
    return /^(?:你|你们|他|她|他们|她们|这个人|那个人)/u.test(compact);
  }
}

function immediateDecision(reason: GroupParticipationDecisionReason): GroupParticipationDecision {
  return {
    replyMode: "immediate",
    reason
  };
}

function normalizeCompact(text: string): string {
  return text.normalize("NFKC").trim().toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
}
