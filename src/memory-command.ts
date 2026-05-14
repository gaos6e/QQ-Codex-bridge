export function parseRememberCommand(text: string): string | undefined {
  const trimmed = text.normalize("NFKC").trim();
  const slashMatch = /^\/remember\b\s*[:：]?\s*([\s\S]*)$/iu.exec(trimmed);
  if (slashMatch) {
    return slashMatch[1]?.trim() ?? "";
  }

  const chineseMatch = /^(?:记住|新增记忆)\s*[:：]\s*([\s\S]*)$/iu.exec(trimmed);
  if (chineseMatch) {
    return chineseMatch[1]?.trim() ?? "";
  }

  return undefined;
}
