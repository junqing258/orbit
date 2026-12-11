export function textParts(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(textParts).filter(text => text.trim()).join("\n\n");
  }
  if (value && typeof value === "object") {
    const part = value as Record<string, unknown>;
    return textParts(part.text ?? part.content);
  }
  return "";
}

export function reasoningText(content: Record<string, unknown>): string {
  return [content.summary, content.text, content.content]
    .map(textParts)
    .find(text => text.trim()) ?? "";
}
