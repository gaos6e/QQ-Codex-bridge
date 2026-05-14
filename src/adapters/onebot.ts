import WebSocket from "ws";
import type { BridgeConfig, InboundMedia, InboundMediaKind, InboundMessage, ReplyLater } from "../types.js";

type OneBotSegment = {
  type?: string;
  data?: Record<string, unknown>;
};

type OneBotEvent = {
  post_type?: string;
  message_type?: "private" | "group";
  user_id?: number | string;
  group_id?: number | string;
  self_id?: number | string;
  raw_message?: string;
  message?: string | OneBotSegment[];
};

type OneBotActionResponse = {
  echo?: string;
  status?: string;
  retcode?: number;
  message?: unknown;
  wording?: unknown;
};

type MessageContent = {
  text: string;
  media: InboundMedia[];
  mentions: string[];
};

type OneBotSendTarget =
  | {
      messageType: "private";
      userId: string;
    }
  | {
      messageType: "group";
      groupId: string;
    };

type PendingSend = {
  target: OneBotSendTarget;
  text: string;
};

type PendingSendAck = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  target: OneBotSendTarget;
};

export class OneBotAdapter {
  private static readonly lowInformationPatterns = [
    /^[嗯恩哦噢喔啊呀呃额唔]+$/u,
    /^[哈呵嘿嘻笑乐]+$/u,
    /^(?:o+k+|ok+|okay+|k+|y+|yes+)$/u,
    /^(?:好|行|可以|成|对|是)+$/u,
    /^(?:1+|6+)$/u
  ];

  private ws?: WebSocket;
  private reconnectTimer?: NodeJS.Timeout;
  private readonly pendingSends: PendingSend[] = [];
  private readonly pendingSendAcks = new Map<string, PendingSendAck>();
  private readonly config: BridgeConfig["onebot"];
  private readonly ignoredTexts: Set<string>;

  constructor(
    config: BridgeConfig["onebot"],
    private readonly onMessage: (message: InboundMessage, replyLater: ReplyLater) => Promise<string>,
    private readonly shouldBypassIgnore?: (message: InboundMessage) => boolean,
    private readonly shouldBypassAllowlist?: (message: InboundMessage) => boolean
  ) {
    this.config = config;
    this.ignoredTexts = new Set(config.ignoredTexts.map((text) => OneBotAdapter.normalizeText(text)).filter(Boolean));
  }

  start(): void {
    const headers: Record<string, string> = {};
    if (this.config.accessToken) {
      headers.Authorization = `Bearer ${this.config.accessToken}`;
    }

    console.log(`[onebot] connecting ${this.config.wsUrl}`);
    this.ws = new WebSocket(this.config.wsUrl, { headers });

    this.ws.on("open", () => {
      console.log("[onebot] connected");
      this.flushPendingSends();
    });
    this.ws.on("message", (data) => {
      void this.handleRawMessage(data.toString("utf8"));
    });
    this.ws.on("close", () => {
      console.log("[onebot] disconnected, reconnecting soon");
      this.rejectPendingSendAcks("websocket closed before send ack");
      this.scheduleReconnect();
    });
    this.ws.on("error", (error) => {
      console.error(`[onebot] websocket error: ${error.message}`);
    });
  }

  stop(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.ws?.close();
  }

  async sendToSession(sessionKey: string, text: string): Promise<void> {
    const target = this.parseSendTarget(sessionKey);
    if (!target) {
      console.error(`[onebot] invalid target sessionKey: ${sessionKey}`);
      return;
    }
    await this.sendTarget(target, text);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.start();
    }, 5000);
  }

  private async handleRawMessage(raw: string): Promise<void> {
    let event: OneBotEvent;
    try {
      event = JSON.parse(raw) as OneBotEvent;
    } catch {
      return;
    }

    if (this.resolveSendAck(event as OneBotActionResponse)) {
      return;
    }

    const inbound = this.toInboundMessage(event);
    if (!inbound || (!this.isAllowed(inbound) && !this.shouldBypassAllowlist?.(inbound))) {
      return;
    }
    if (this.shouldIgnore(inbound.text) && !this.shouldBypassIgnore?.(inbound)) {
      return;
    }

    try {
      const mediaCount = inbound.media?.length ? ` media=${inbound.media.length}` : "";
      console.log(`[onebot] ${inbound.sessionKey}${mediaCount}: ${inbound.text}`);
      const replyLater: ReplyLater = (text) => this.sendReply(inbound, text);
      const reply = await this.onMessage(inbound, replyLater);
      await this.sendReply(inbound, reply);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[onebot] handler failed: ${message}`);
      await this.sendReply(inbound, "这次 Codex 调用失败了，稍后再试。");
    }
  }

  private toInboundMessage(event: OneBotEvent): InboundMessage | undefined {
    if (event.post_type !== "message" || !event.message_type || !event.user_id) {
      return undefined;
    }

    const content = this.extractMessageContent(event);
    const text = content.text.trim();
    if (!text) {
      return undefined;
    }

    const userId = String(event.user_id);
    const selfId = this.config.selfId || (event.self_id === undefined ? "" : String(event.self_id));
    if (selfId && userId === selfId) {
      return undefined;
    }

    if (event.message_type === "private") {
      return {
        sessionKey: `private:${userId}`,
        messageType: "private",
        userId,
        text,
        media: content.media,
        mentions: content.mentions,
        botSelfId: selfId || undefined
      };
    }

    if (!event.group_id) {
      return undefined;
    }

    const groupId = String(event.group_id);
    return {
      sessionKey: `group:${groupId}`,
      messageType: "group",
      userId,
      groupId,
      text,
      media: content.media,
      mentions: content.mentions,
      botSelfId: selfId || undefined
    };
  }

  private extractMessageContent(event: OneBotEvent): MessageContent {
    if (Array.isArray(event.message)) {
      const content = this.extractStructuredContent(event.message);
      if (typeof event.raw_message === "string") {
        return this.mergeMediaSources(content, this.extractCqContent(event.raw_message));
      }
      return content;
    }
    if (typeof event.message === "string") {
      return this.extractCqContent(event.message);
    }
    if (typeof event.raw_message === "string") {
      return this.extractCqContent(event.raw_message);
    }
    return { text: "", media: [], mentions: [] };
  }

  private mergeMediaSources(primary: MessageContent, fallback: MessageContent): MessageContent {
    const mentions = [...new Set([...primary.mentions, ...fallback.mentions])];
    if (primary.media.length === 0 || fallback.media.length === 0) {
      return { ...primary, mentions };
    }

    const media = primary.media.map((item, index) => {
      if (item.source && item.sourceType) {
        return item;
      }
      const fallbackItem = fallback.media[index];
      if (!fallbackItem || fallbackItem.kind !== item.kind || !fallbackItem.source || !fallbackItem.sourceType) {
        return item;
      }
      return {
        ...item,
        source: fallbackItem.source,
        sourceType: fallbackItem.sourceType
      };
    });

    return { ...primary, media, mentions };
  }

  private extractStructuredContent(segments: OneBotSegment[]): MessageContent {
    const parts: string[] = [];
    const media: InboundMedia[] = [];
    const mentions: string[] = [];

    for (const segment of segments) {
      const type = segment.type?.toLowerCase() ?? "";
      const data = segment.data ?? {};
      if (type === "text") {
        parts.push(String(data.text ?? ""));
        continue;
      }

      const mediaSegment = this.toMediaSegment(type, data);
      if (mediaSegment) {
        media.push(mediaSegment);
        parts.push(this.formatMediaPlaceholder(mediaSegment));
        continue;
      }

      if (type === "at") {
        const qq = stringValue(data.qq);
        if (qq) {
          mentions.push(qq);
        }
      }
      parts.push(this.formatNonMediaPlaceholder(type, data));
    }

    return { text: parts.join(""), media, mentions };
  }

  private extractCqContent(raw: string): MessageContent {
    const parts: string[] = [];
    const media: InboundMedia[] = [];
    const mentions: string[] = [];
    const cqPattern = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^\]]*)?)\]/g;
    let cursor = 0;
    let match: RegExpExecArray | null;

    while ((match = cqPattern.exec(raw)) !== null) {
      parts.push(decodeCqText(raw.slice(cursor, match.index)));
      const type = match[1]?.toLowerCase() ?? "";
      const data = parseCqData(match[2] ?? "");
      const mediaSegment = this.toMediaSegment(type, data);
      if (mediaSegment) {
        media.push(mediaSegment);
        parts.push(this.formatMediaPlaceholder(mediaSegment));
      } else {
        if (type === "at") {
          const qq = stringValue(data.qq);
          if (qq) {
            mentions.push(qq);
          }
        }
        parts.push(this.formatNonMediaPlaceholder(type, data));
      }
      cursor = match.index + match[0].length;
    }

    parts.push(decodeCqText(raw.slice(cursor)));
    return { text: parts.join(""), media, mentions };
  }

  private toMediaSegment(type: string, data: Record<string, unknown>): InboundMedia | undefined {
    const kind = this.inferMediaKind(type, data);
    if (!kind) {
      return undefined;
    }

    const source = this.pickMediaSource(data);
    return {
      kind,
      source: source?.source,
      sourceType: source?.sourceType,
      fileName: stringValue(data.file) ?? stringValue(data.name) ?? stringValue(data.filename),
      mimeType: stringValue(data.mime) ?? stringValue(data.mime_type),
      label: stringValue(data.summary)
    };
  }

  private inferMediaKind(type: string, data: Record<string, unknown>): InboundMediaKind | undefined {
    const fileName = stringValue(data.file) ?? stringValue(data.name) ?? stringValue(data.filename) ?? stringValue(data.url);
    if (type === "video") {
      return "video";
    }
    if (type === "image") {
      return isAnimationName(fileName) || hasAnimationFlag(data) ? "animation" : "image";
    }
    if (type === "file") {
      if (isVideoName(fileName)) {
        return "video";
      }
      if (isAnimationName(fileName)) {
        return "animation";
      }
      if (isImageName(fileName)) {
        return "image";
      }
    }
    return undefined;
  }

  private pickMediaSource(data: Record<string, unknown>): Pick<InboundMedia, "source" | "sourceType"> | undefined {
    for (const key of ["url", "file", "path"]) {
      const value = stringValue(data[key]);
      if (!value) {
        continue;
      }
      if (value.startsWith("base64://")) {
        return { source: value, sourceType: "base64" };
      }
      if (/^https?:\/\//iu.test(value)) {
        return { source: value, sourceType: "url" };
      }
    }
    return undefined;
  }

  private formatMediaPlaceholder(media: InboundMedia): string {
    const label = media.label ? `：${media.label}` : "";
    if (media.kind === "video") {
      return `[视频${label}]`;
    }
    if (media.kind === "animation") {
      return `[动图${label}]`;
    }
    return `[图片${label}]`;
  }

  private formatNonMediaPlaceholder(type: string, data: Record<string, unknown>): string {
    if (type === "at") {
      const qq = stringValue(data.qq);
      return qq ? `[@${qq}]` : "[@]";
    }
    if (type === "record") {
      return "[语音]";
    }
    if (type === "face" || type === "emoji" || type === "mface") {
      return "[表情]";
    }
    return "";
  }

  private isAllowed(message: InboundMessage): boolean {
    if (
      message.messageType === "private" &&
      this.config.allowedUsers.length > 0 &&
      !this.config.allowedUsers.includes(message.userId)
    ) {
      return false;
    }
    if (
      message.messageType === "group" &&
      this.config.allowedGroups.length > 0 &&
      !this.config.allowedGroups.includes(message.groupId ?? "")
    ) {
      return false;
    }
    return true;
  }

  private shouldIgnore(text: string): boolean {
    const normalized = OneBotAdapter.normalizeText(text);
    return (
      !normalized ||
      this.ignoredTexts.has(normalized) ||
      OneBotAdapter.lowInformationPatterns.some((pattern) => pattern.test(normalized))
    );
  }

  private static normalizeText(text: string): string {
    return text.normalize("NFKC").trim().toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, "");
  }

  private async sendReply(message: InboundMessage, text: string): Promise<void> {
    const target: OneBotSendTarget =
      message.messageType === "group"
        ? { messageType: "group", groupId: message.groupId ?? "" }
        : { messageType: "private", userId: message.userId };
    await this.sendTarget(target, text);
  }

  private parseSendTarget(sessionKey: string): OneBotSendTarget | undefined {
    const privateMatch = /^private:(\d+)$/u.exec(sessionKey);
    if (privateMatch?.[1]) {
      return { messageType: "private", userId: privateMatch[1] };
    }

    const groupMatch = /^group:(\d+)$/u.exec(sessionKey);
    if (groupMatch?.[1]) {
      return { messageType: "group", groupId: groupMatch[1] };
    }

    return undefined;
  }

  private async sendTarget(target: OneBotSendTarget, text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      this.queuePendingSend(target, trimmed);
      return;
    }
    await this.sendNow(target, trimmed);
  }

  private sendNow(target: OneBotSendTarget, text: string): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.queuePendingSend(target, text);
      return Promise.resolve();
    }

    const reply = `${this.config.replyPrefix}${text}`.slice(0, this.config.maxReplyChars);
    const action = target.messageType === "group" ? "send_group_msg" : "send_private_msg";
    const params =
      target.messageType === "group" ? { group_id: target.groupId, message: reply } : { user_id: target.userId, message: reply };
    const echo = `qq-codex-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingSendAcks.delete(echo);
        reject(new Error(`OneBot send ack timed out for ${formatSendTarget(target)}`));
      }, 10000);
      this.pendingSendAcks.set(echo, { resolve, reject, timer, target });

      ws.send(
        JSON.stringify({
          action,
          params,
          echo
        }),
        (error) => {
          if (!error) {
            return;
          }
          const pending = this.pendingSendAcks.get(echo);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingSendAcks.delete(echo);
          }
          reject(error);
        }
      );
    });
  }

  private queuePendingSend(target: OneBotSendTarget, text: string): void {
    this.pendingSends.push({ target, text });
    while (this.pendingSends.length > 50) {
      this.pendingSends.shift();
    }
  }

  private flushPendingSends(): void {
    while (this.pendingSends.length > 0 && this.ws?.readyState === WebSocket.OPEN) {
      const pending = this.pendingSends.shift();
      if (pending) {
        void this.sendNow(pending.target, pending.text).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          console.error(`[onebot] pending send failed: ${message}`);
        });
      }
    }
  }

  private resolveSendAck(response: OneBotActionResponse): boolean {
    if (!response.echo || !response.echo.startsWith("qq-codex-")) {
      return false;
    }

    const pending = this.pendingSendAcks.get(response.echo);
    if (!pending) {
      return true;
    }

    clearTimeout(pending.timer);
    this.pendingSendAcks.delete(response.echo);

    if (response.status === "ok" && (response.retcode === undefined || response.retcode === 0)) {
      pending.resolve();
      return true;
    }

    const reason = typeof response.wording === "string" ? response.wording : typeof response.message === "string" ? response.message : "unknown error";
    pending.reject(new Error(`OneBot send failed for ${formatSendTarget(pending.target)}: ${reason}`));
    return true;
  }

  private rejectPendingSendAcks(reason: string): void {
    for (const [echo, pending] of this.pendingSendAcks.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`OneBot send failed for ${formatSendTarget(pending.target)}: ${reason}`));
      this.pendingSendAcks.delete(echo);
    }
  }
}

function formatSendTarget(target: OneBotSendTarget): string {
  return target.messageType === "group" ? `group:${target.groupId}` : `private:${target.userId}`;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseCqData(rawParams: string): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const item of rawParams.replace(/^,/u, "").split(",")) {
    if (!item) {
      continue;
    }
    const separatorIndex = item.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }
    const key = item.slice(0, separatorIndex);
    const value = decodeCqText(item.slice(separatorIndex + 1));
    data[key] = value;
  }
  return data;
}

function decodeCqText(text: string): string {
  return text
    .replace(/&#44;/gu, ",")
    .replace(/&#91;/gu, "[")
    .replace(/&#93;/gu, "]")
    .replace(/&amp;/gu, "&");
}

function hasAnimationFlag(data: Record<string, unknown>): boolean {
  const subtype = stringValue(data.sub_type) ?? stringValue(data.subtype) ?? stringValue(data.type);
  return subtype ? /gif|flash|animation|animated/iu.test(subtype) : false;
}

function isImageName(name: string | undefined): boolean {
  return !!name && /\.(?:jpe?g|png|webp|bmp|heic|heif)$/iu.test(stripQuery(name));
}

function isAnimationName(name: string | undefined): boolean {
  return !!name && /\.(?:gif|apng)$/iu.test(stripQuery(name));
}

function isVideoName(name: string | undefined): boolean {
  return !!name && /\.(?:mp4|mov|m4v|webm|mkv|avi)$/iu.test(stripQuery(name));
}

function stripQuery(value: string): string {
  return value.split("?")[0] ?? value;
}
