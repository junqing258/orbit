import { memo, useEffect, useId, useRef, useState } from "react";
import { Check, Code2, Copy, Eye, Maximize2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

interface MermaidBlockProps {
  code: string;
  variant: "default" | "human";
}

type ThemeKey = "light" | "dark";

const MAX_CACHE_ENTRIES = 64;
const svgCache = new Map<string, string>();
let renderSequence = 0;
let renderQueue: Promise<unknown> = Promise.resolve();
let initializedTheme: ThemeKey | null = null;

function readDocumentDark(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.classList.contains("dark");
}

function getThemeConfig(theme: ThemeKey) {
  const fontFamily =
    '"OpenAI Sans", "Söhne", "Inter", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif';

  if (theme === "dark") {
    return {
      startOnLoad: false,
      securityLevel: "strict" as const,
      suppressErrorRendering: true,
      theme: "base" as const,
      fontFamily,
      themeVariables: {
        darkMode: true,
        background: "#171717",
        fontFamily,
        fontSize: "13px",
        primaryColor: "#242424",
        primaryTextColor: "#ffffff",
        primaryBorderColor: "#404040",
        secondaryColor: "#1e1e1e",
        secondaryTextColor: "#f5f5f5",
        secondaryBorderColor: "#3a3a3a",
        tertiaryColor: "#1a1a1a",
        tertiaryTextColor: "#e5e5e5",
        tertiaryBorderColor: "#333333",
        lineColor: "#a3a3a3",
        textColor: "#f5f5f5",
        mainBkg: "#242424",
        nodeBorder: "#404040",
        clusterBkg: "#1a1a1a",
        clusterBorder: "#333333",
        edgeLabelBackground: "#171717",
        actorBkg: "#242424",
        actorBorder: "#404040",
        actorTextColor: "#ffffff",
        actorLineColor: "#525252",
        signalColor: "#d4d4d4",
        signalTextColor: "#f5f5f5",
        noteBkgColor: "#262626",
        noteBorderColor: "#404040",
        noteTextColor: "#f5f5f5",
      },
    };
  }

  return {
    startOnLoad: false,
    securityLevel: "strict" as const,
    suppressErrorRendering: true,
    theme: "base" as const,
    fontFamily,
    themeVariables: {
      darkMode: false,
      background: "#ffffff",
      fontFamily,
      fontSize: "13px",
      primaryColor: "#f5f5f5",
      primaryTextColor: "#000000",
      primaryBorderColor: "#d4d4d8",
      secondaryColor: "#f1f1f1",
      secondaryTextColor: "#111111",
      secondaryBorderColor: "#d4d4d8",
      tertiaryColor: "#fafafa",
      tertiaryTextColor: "#111111",
      tertiaryBorderColor: "#e5e7eb",
      lineColor: "#47484f",
      textColor: "#111111",
      mainBkg: "#f7f7f8",
      nodeBorder: "#d4d4d8",
      clusterBkg: "#fafafa",
      clusterBorder: "#e5e7eb",
      edgeLabelBackground: "#ffffff",
      actorBkg: "#f7f7f8",
      actorBorder: "#d4d4d8",
      actorTextColor: "#000000",
      actorLineColor: "#a1a1aa",
      signalColor: "#333333",
      signalTextColor: "#111111",
      noteBkgColor: "#f1f1f1",
      noteBorderColor: "#d4d4d8",
      noteTextColor: "#111111",
    },
  };
}

function setCachedSvg(key: string, svg: string) {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  }
  svgCache.set(key, svg);
  if (svgCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = svgCache.keys().next().value;
    if (oldestKey !== undefined) {
      svgCache.delete(oldestKey);
    }
  }
}

export function clearMermaidCacheForTests() {
  svgCache.clear();
  initializedTheme = null;
}

function enqueueMermaidRender(
  code: string,
  theme: ThemeKey,
  idPrefix: string,
): Promise<string> {
  const cacheKey = `${theme}\0${code}`;
  const cached = svgCache.get(cacheKey);
  if (cached) {
    return Promise.resolve(cached);
  }

  const task = renderQueue.then(async () => {
    const hitAfterWait = svgCache.get(cacheKey);
    if (hitAfterWait) {
      return hitAfterWait;
    }

    const { default: mermaid } = await import("mermaid");
    if (initializedTheme !== theme) {
      mermaid.initialize(getThemeConfig(theme));
      initializedTheme = theme;
    }

    const renderId = `orbit-mermaid-${idPrefix}-${++renderSequence}`;
    try {
      const { svg } = await mermaid.render(renderId, code);
      setCachedSvg(cacheKey, svg);
      return svg;
    } catch (err) {
      // Clean up any detached error container mermaid may have created
      if (typeof document !== "undefined") {
        document.getElementById(`d${renderId}`)?.remove();
        document.getElementById(renderId)?.remove();
      }
      throw err;
    }
  });

  renderQueue = task.catch(() => undefined);
  return task;
}

export const MermaidBlock = memo(function MermaidBlock({
  code,
  variant,
}: MermaidBlockProps) {
  const reactId = useId();
  const safeIdPrefix = reactId.replace(/[^a-zA-Z0-9_-]/g, "");

  const [isDark, setIsDark] = useState<boolean>(readDocumentDark);
  const theme: ThemeKey = isDark ? "dark" : "light";
  const cacheKey = `${theme}\0${code}`;

  const [svg, setSvg] = useState<string | null>(() => svgCache.get(cacheKey) ?? null);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState<boolean>(() => !svgCache.has(cacheKey));
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const hasRenderedOnceRef = useRef<boolean>(svgCache.has(cacheKey));

  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setIsDark(readDocumentDark());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const trimmed = code.trim();
    if (!trimmed) {
      setSvg(null);
      setError(null);
      setRendering(false);
      return;
    }

    const cached = svgCache.get(`${theme}\0${code}`);
    if (cached) {
      hasRenderedOnceRef.current = true;
      setSvg(cached);
      setError(null);
      setRendering(false);
      return;
    }

    let cancelled = false;
    setRendering(true);

    // Debounce slightly longer during streaming updates once we've rendered once
    const delayMs = hasRenderedOnceRef.current ? 180 : 40;
    const timer = window.setTimeout(() => {
      void enqueueMermaidRender(code, theme, safeIdPrefix)
        .then((renderedSvg) => {
          if (cancelled) return;
          hasRenderedOnceRef.current = true;
          setSvg(renderedSvg);
          setError(null);
          setRendering(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          const message =
            err instanceof Error ? err.message : "无法解析 Mermaid 图表语法";
          setError(message);
          setRendering(false);
        });
    }, delayMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, theme, safeIdPrefix]);

  const handleCopy = async () => {
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const showDiagram = viewMode === "diagram" && Boolean(svg) && !error;

  return (
    <>
      <div
        className={cn(
          "orbit-mermaid-block my-3 overflow-hidden rounded-[12px] border border-hairline",
          variant === "human" ? "bg-canvas" : "bg-surface-code",
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-hairline bg-soft-cloud px-3.5 py-1.5 text-[11px] text-steel">
          <span className="font-mono font-medium lowercase tracking-tight text-graphite">
            mermaid
          </span>
          <div className="flex items-center gap-1">
            {svg && !error && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    setViewMode((prev) =>
                      prev === "diagram" ? "source" : "diagram",
                    )
                  }
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11px] font-medium text-steel transition-colors hover:bg-surface-pill hover:text-ink"
                  aria-label={viewMode === "diagram" ? "查看 Mermaid 源码" : "查看 Mermaid 图表"}
                >
                  {viewMode === "diagram" ? (
                    <>
                      <Code2 className="h-3 w-3" />
                      <span>源码</span>
                    </>
                  ) : (
                    <>
                      <Eye className="h-3 w-3" />
                      <span>图表</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11px] font-medium text-steel transition-colors hover:bg-surface-pill hover:text-ink"
                  aria-label="放大查看 Mermaid 图表"
                >
                  <Maximize2 className="h-3 w-3" />
                  <span>放大</span>
                </button>
              </>
            )}
            <button
              type="button"
              onClick={() => void handleCopy()}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[4px] px-2 py-0.5 text-[11px] font-medium text-steel transition-colors hover:bg-surface-pill hover:text-ink"
              aria-label="复制代码"
            >
              {copied ? (
                <>
                  <Check className="h-3 w-3 text-ink" />
                  <span className="text-ink">已复制</span>
                </>
              ) : (
                <>
                  <Copy className="h-3 w-3" />
                  <span>复制</span>
                </>
              )}
            </button>
          </div>
        </div>

        {showDiagram ? (
          <div
            className="orbit-mermaid-svg overflow-x-auto bg-canvas p-4"
            // Safe because mermaid is initialized with securityLevel: "strict"
            dangerouslySetInnerHTML={{ __html: svg ?? "" }}
          />
        ) : (
          <div className="space-y-0">
            {error && viewMode === "diagram" && (
              <div className="border-b border-danger-border bg-danger-soft px-3.5 py-2 text-[11.5px] text-destructive">
                Mermaid 图表渲染失败，已回退显示源码：{error}
              </div>
            )}
            {rendering && !svg && !error && (
              <div className="border-b border-hairline bg-canvas/70 px-3.5 py-2 text-[11.5px] text-steel">
                正在渲染 Mermaid 图表…
              </div>
            )}
            <pre className="m-0 overflow-x-auto px-3.5 py-2.5 font-mono text-[12px] leading-[1.6] text-ink">
              <code className="font-mono text-[12px] leading-[1.6]">{code}</code>
            </pre>
          </div>
        )}
      </div>

      <Dialog open={expanded} onOpenChange={setExpanded}>
        <DialogContent className="max-w-5xl">
          <DialogHeader>
            <DialogTitle>Mermaid 图表预览</DialogTitle>
            <DialogDescription>
              使用滚轮或横向滚动查看完整图表结构
            </DialogDescription>
          </DialogHeader>
          <div
            className="orbit-mermaid-svg max-h-[68vh] overflow-auto rounded-[10px] border border-hairline bg-canvas p-6"
            dangerouslySetInnerHTML={{ __html: svg ?? "" }}
          />
        </DialogContent>
      </Dialog>
    </>
  );
});
