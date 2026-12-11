import { useMemo, useState } from "react";
import { Terminal } from "lucide-react";
import {
  adaptSvgToTheme,
  getIcon,
  getIconMetadata,
  getIconUrl,
  hasIcon,
  isDarkInk,
  isTileIcon,
  isUrlIcon,
  needsLightBacking,
} from "@/icons/ccswitch";
import type { Provider } from "@/lib/ipc/types";
import { cn } from "@/lib/utils";

const CUSTOM_ICON_PREFIX = "data:image/png;base64,";
const MAX_CUSTOM_ICON_LENGTH = 64 * 1024;
const MAX_CUSTOM_ICON_DIMENSION = 256;
const PNG_HEADER_PREFIX = "\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR";

const PROVIDER_PALETTE = [
  "bg-[#e8f0fe] text-[#1a56db] dark:bg-[#1e3a5f] dark:text-[#93c5fd]",
  "bg-[#fce8e6] text-[#c93b00] dark:bg-[#4a2018] dark:text-[#fda4af]",
  "bg-[#e6f4ea] text-[#137333] dark:bg-[#163b28] dark:text-[#86efac]",
  "bg-[#f3e8fd] text-[#7e22ce] dark:bg-[#351c4d] dark:text-[#d8b4fe]",
  "bg-[#fef3c7] text-[#b45309] dark:bg-[#453112] dark:text-[#fcd34d]",
] as const;

const SIZE_CONFIG = {
  sm: {
    box: "h-4.5 w-4.5 text-[9.5px] rounded-[5px]",
    glyphPx: 14,
    terminalClass: "h-3 w-3",
  },
  md: {
    box: "h-6 w-6 text-[10.5px] rounded-[6px]",
    glyphPx: 18,
    terminalClass: "h-3.5 w-3.5",
  },
} as const;

/**
 * Validates CC Switch user-uploaded custom PNG data URIs before rendering.
 * Rejects oversized payloads, non-PNG bytes, or images declaring huge dimensions.
 */
export function isValidCustomIconDataUri(icon?: string | null): icon is string {
  if (
    !icon ||
    !icon.startsWith(CUSTOM_ICON_PREFIX) ||
    icon.length > MAX_CUSTOM_ICON_LENGTH
  ) {
    return false;
  }
  let header: string;
  try {
    header = atob(
      icon.slice(CUSTOM_ICON_PREFIX.length, CUSTOM_ICON_PREFIX.length + 32),
    );
  } catch {
    return false;
  }
  if (header.length < 24 || !header.startsWith(PNG_HEADER_PREFIX)) {
    return false;
  }
  const readU32 = (offset: number) =>
    ((header.charCodeAt(offset) << 24) |
      (header.charCodeAt(offset + 1) << 16) |
      (header.charCodeAt(offset + 2) << 8) |
      header.charCodeAt(offset + 3)) >>>
    0;
  const width = readU32(16);
  const height = readU32(20);
  return (
    width > 0 &&
    height > 0 &&
    width <= MAX_CUSTOM_ICON_DIMENSION &&
    height <= MAX_CUSTOM_ICON_DIMENSION
  );
}

const INFERRED_ICON_RULES: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["deepseek", ["deepseek"]],
  ["huoshan", ["volcengine", "volces.com", "huoshan", "火山", "doubao", "豆包"]],
  ["openrouter", ["openrouter"]],
  ["claude", ["claude"]],
  ["anthropic", ["anthropic"]],
  ["openai", ["openai", "chatgpt.com"]],
  ["gemini", ["gemini", "generativelanguage.googleapis.com"]],
  ["kimi", ["kimi", "moonshot"]],
  ["minimax", ["minimax"]],
  ["qwen", ["qwen", "dashscope", "bailian", "百炼"]],
  ["zhipu", ["zhipu", "bigmodel", "智谱", "chatglm"]],
  ["siliconflow", ["siliconflow", "硅基"]],
  ["vercel", ["vercel"]],
  ["groq", ["groq"]],
  ["mistral", ["mistral"]],
  ["xai", ["x.ai", "grok"]],
  ["ollama", ["ollama"]],
];

export function resolveProviderIconKey(provider: Provider): string | null {
  const explicit = provider.icon?.trim();
  if (explicit) {
    if (hasIcon(explicit)) {
      return explicit.toLowerCase();
    }
    return null;
  }

  const hay = `${provider.name} ${provider.baseUrl}`.toLowerCase();
  for (const [iconKey, patterns] of INFERRED_ICON_RULES) {
    if (patterns.some((pattern) => hay.includes(pattern)) && hasIcon(iconKey)) {
      return iconKey;
    }
  }
  return null;
}

function providerTone(provider: Provider): string {
  const hay = `${provider.name} ${provider.baseUrl}`.toLowerCase();
  if (hay.includes("deepseek")) return PROVIDER_PALETTE[0];
  if (hay.includes("anthropic") || hay.includes("claude"))
    return PROVIDER_PALETTE[1];
  if (hay.includes("openai")) return PROVIDER_PALETTE[2];
  if (hay.includes("openrouter")) return PROVIDER_PALETTE[3];
  if (hay.includes("gemini") || hay.includes("google"))
    return PROVIDER_PALETTE[0];
  let hash = 0;
  for (let i = 0; i < provider.id.length; i++) {
    hash = (hash * 31 + provider.id.charCodeAt(i)) >>> 0;
  }
  return PROVIDER_PALETTE[hash % PROVIDER_PALETTE.length];
}

function providerMonogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "P";
  const words = trimmed.split(/[\s\-_/]+/).filter(Boolean);
  if (
    words.length >= 2 &&
    /^[a-z0-9]/i.test(words[0]) &&
    /^[a-z0-9]/i.test(words[1])
  ) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  const chars = Array.from(trimmed);
  return chars
    .slice(0, /^[a-z0-9]{2}/i.test(trimmed) ? 2 : 1)
    .join("")
    .toUpperCase();
}

export function ProviderGlyph({
  provider,
  unavailable,
  size = "sm",
  className,
}: {
  provider?: Provider;
  unavailable?: boolean;
  size?: "sm" | "md";
  className?: string;
}) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  const cfg = SIZE_CONFIG[size];

  const customIconDataUri = useMemo(() => {
    const raw = provider?.icon?.trim();
    return isValidCustomIconDataUri(raw) ? raw : null;
  }, [provider?.icon]);

  const iconKey = useMemo(() => {
    if (!provider || customIconDataUri) return null;
    return resolveProviderIconKey(provider);
  }, [provider, customIconDataUri]);

  const svgResult = useMemo(() => {
    if (!iconKey || isUrlIcon(iconKey)) return null;
    const raw = getIcon(iconKey);
    if (!raw) return null;
    const themed = isTileIcon(iconKey) ? raw : adaptSvgToTheme(raw);
    return { svg: themed, adapted: themed !== raw };
  }, [iconKey]);

  const imageUrl = useMemo(() => {
    if (customIconDataUri) return customIconDataUri;
    if (iconKey && isUrlIcon(iconKey)) {
      return getIconUrl(iconKey) || null;
    }
    return null;
  }, [customIconDataUri, iconKey]);

  const effectiveColor = useMemo(() => {
    if (!svgResult || svgResult.adapted) return undefined;
    const explicitColor = provider?.iconColor?.trim();
    let resolved: string | undefined;
    if (explicitColor && explicitColor !== "currentColor") {
      resolved = explicitColor;
    } else if (iconKey) {
      const metadata = getIconMetadata(iconKey);
      if (metadata?.defaultColor && metadata.defaultColor !== "currentColor") {
        resolved = metadata.defaultColor;
      }
    }
    return isDarkInk(resolved) ? undefined : resolved;
  }, [svgResult, provider?.iconColor, iconKey]);

  if (unavailable) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center bg-danger-soft font-semibold text-destructive",
          cfg.box,
          className,
        )}
      >
        !
      </span>
    );
  }

  if (!provider) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-flex shrink-0 items-center justify-center bg-soft-cloud text-ink",
          cfg.box,
          className,
        )}
      >
        <Terminal className={cfg.terminalClass} />
      </span>
    );
  }

  const isTile = Boolean(customIconDataUri) || isTileIcon(iconKey ?? undefined);
  const useLightBacking = !isTile && needsLightBacking(iconKey ?? undefined);

  if (svgResult) {
    return (
      <span
        aria-hidden="true"
        data-provider-icon={iconKey ?? undefined}
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden text-ink",
          cfg.box,
          !isTile &&
            "border border-black/[0.06] bg-white shadow-[0_0.5px_1px_rgba(0,0,0,0.04)]",
          !isTile &&
            (useLightBacking
              ? "dark:border-white/10 dark:bg-white/95"
              : "dark:border-white/[0.08] dark:bg-white/[0.08]"),
          className,
        )}
      >
        <span
          className="inline-flex items-center justify-center leading-none"
          style={{
            width: isTile ? "100%" : `${cfg.glyphPx}px`,
            height: isTile ? "100%" : `${cfg.glyphPx}px`,
            fontSize: isTile
              ? size === "md"
                ? "24px"
                : "18px"
              : `${cfg.glyphPx}px`,
            color: effectiveColor,
          }}
          dangerouslySetInnerHTML={{ __html: svgResult.svg }}
        />
      </span>
    );
  }

  if (imageUrl && imageUrl !== brokenUrl) {
    return (
      <span
        aria-hidden="true"
        data-provider-icon={iconKey ?? "custom-data-uri"}
        className={cn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden",
          cfg.box,
          !isTile &&
            "border border-black/[0.06] bg-white shadow-[0_0.5px_1px_rgba(0,0,0,0.04)]",
          !isTile &&
            (useLightBacking
              ? "dark:border-white/10 dark:bg-white/95"
              : "dark:border-white/[0.08] dark:bg-white/[0.08]"),
          className,
        )}
      >
        <img
          src={imageUrl}
          alt=""
          onError={() => setBrokenUrl(imageUrl)}
          className={cn(
            "shrink-0 select-none",
            isTile ? "h-full w-full object-cover" : "object-contain",
          )}
          style={
            isTile
              ? undefined
              : { width: `${cfg.glyphPx}px`, height: `${cfg.glyphPx}px` }
          }
          loading="lazy"
        />
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex shrink-0 items-center justify-center font-semibold tracking-tight",
        cfg.box,
        providerTone(provider),
        className,
      )}
    >
      {providerMonogram(provider.name)}
    </span>
  );
}
