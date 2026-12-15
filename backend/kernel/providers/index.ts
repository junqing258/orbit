import type { ModelProvider, ProviderFormat } from "../types";
import { AnthropicProvider } from "./anthropic";
import { ChatProvider } from "./chat";
import { ResponsesProvider } from "./responses";

export function getProvider(format: ProviderFormat | null | undefined): ModelProvider {
  switch (format ?? "openai-responses") {
    case "openai-responses":
      return new ResponsesProvider();
    case "openai-chat":
      return new ChatProvider();
    case "anthropic":
      return new AnthropicProvider();
    default:
      throw new Error(`unknown provider ${String(format)}`);
  }
}

export function isProviderFormat(value: unknown): value is ProviderFormat {
  return (
    value === "openai-responses" ||
    value === "openai-chat" ||
    value === "anthropic"
  );
}

export { AnthropicProvider } from "./anthropic";
export { ChatProvider } from "./chat";
export { ResponsesProvider } from "./responses";
export * from "./base";
export * from "./convert";
