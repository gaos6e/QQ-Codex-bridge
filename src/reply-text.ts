import type { InboundMessage, ReplyLater } from "./types.js";

export async function sendReplyChunks(replyLater: ReplyLater, text: string, maxChars: number): Promise<void> {
  for (const chunk of splitReplyText(text, maxChars)) {
    await replyLater(chunk);
  }
}

export function splitReplyText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) {
    return [text];
  }

  const chunks: string[] = [];
  let current = "";
  for (const line of text.split("\n")) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length <= maxChars) {
      current = next;
      continue;
    }
    if (current) {
      chunks.push(current);
    }
    if (line.length <= maxChars) {
      current = line;
      continue;
    }
    for (let offset = 0; offset < line.length; offset += maxChars) {
      chunks.push(line.slice(offset, offset + maxChars));
    }
    current = "";
  }
  if (current) {
    chunks.push(current);
  }
  return chunks;
}

export function formatMessageSource(message: InboundMessage): string {
  return message.messageType === "group" ? `QQ群 ${message.groupId ?? "unknown"}，发送者 ${message.userId}` : `QQ私聊，发送者 ${message.userId}`;
}
