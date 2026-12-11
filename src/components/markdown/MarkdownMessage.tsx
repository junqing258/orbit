import React, { memo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { MermaidBlock } from "@/components/markdown/MermaidBlock";
import { cn } from "@/lib/utils";

interface MarkdownMessageProps {
  text: string;
  className?: string;
  variant?: "default" | "human";
}

function extractTextFromNode(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractTextFromNode).join("");
  }
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextFromNode(node.props.children);
  }
  return "";
}

function isSafeHref(href?: string): boolean {
  if (!href) return false;
  const trimmed = href.trim().toLowerCase();
  return (
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("#")
  );
}

function parseCodeBlock(children?: React.ReactNode) {
  const codeElement = React.Children.toArray(children).find((child) =>
    React.isValidElement<{ className?: string; children?: React.ReactNode }>(
      child,
    ),
  ) as
    | React.ReactElement<{ className?: string; children?: React.ReactNode }>
    | undefined;

  const className = codeElement?.props.className ?? "";
  const langMatch = className.match(/language-([\w#+.-]+)/i);
  const language = langMatch?.[1] ?? "text";
  const rawCode = extractTextFromNode(
    codeElement?.props.children ?? children,
  ).replace(/\n$/, "");

  return { language, rawCode };
}

function CodeBlock({
  children,
  variant,
}: {
  children?: React.ReactNode;
  variant: "default" | "human";
}) {
  const { language, rawCode } = parseCodeBlock(children);

  if (language.toLowerCase() === "mermaid") {
    return <MermaidBlock code={rawCode} variant={variant} />;
  }

  return (
    <StandardCodeBlock
      language={language}
      rawCode={rawCode}
      variant={variant}
    >
      {children}
    </StandardCodeBlock>
  );
}

function StandardCodeBlock({
  children,
  language,
  rawCode,
  variant,
}: {
  children?: React.ReactNode;
  language: string;
  rawCode: string;
  variant: "default" | "human";
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!rawCode) return;
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <div
      className={cn(
        "orbit-code-block my-3 overflow-hidden rounded-[6px] border border-hairline",
        variant === "human" ? "bg-canvas" : "bg-surface-code",
      )}
    >
      <div className="flex items-center justify-between border-b border-hairline bg-soft-cloud px-3.5 py-1.5 text-[11px] text-steel">
        <span className="font-mono font-medium lowercase tracking-tight text-graphite">
          {language}
        </span>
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
      <pre className="m-0 overflow-x-auto px-3.5 py-2.5 font-mono text-[12px] leading-[1.6] text-ink">
        {children}
      </pre>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks];
const REHYPE_PLUGINS: Parameters<typeof ReactMarkdown>[0]["rehypePlugins"] = [
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
];

function createMarkdownComponents(variant: "default" | "human"): Components {
  const inlineCodeClass =
    variant === "human"
      ? "rounded-[6px] bg-canvas px-1.5 py-0.5 font-mono text-[0.92em] text-ink [overflow-wrap:anywhere]"
      : "rounded-[6px] bg-soft-cloud px-1.5 py-0.5 font-mono text-[0.92em] text-ink [overflow-wrap:anywhere]";

  return {
    p: ({ children }) => (
      <p className="my-3 break-words leading-[1.8] first:mt-0 last:mb-0">
        {children}
      </p>
    ),
    h1: ({ children }) => (
      <h1 className="mt-4 mb-2 border-b border-hairline pb-1.5 text-[1.25em] font-semibold tracking-[-0.02em] text-ink first:mt-0">
        {children}
      </h1>
    ),
    h2: ({ children }) => (
      <h2 className="mt-4 mb-2 text-[1.12em] font-semibold tracking-[-0.015em] text-ink first:mt-0">
        {children}
      </h2>
    ),
    h3: ({ children }) => (
      <h3 className="mt-3 mb-1.5 text-[1.03em] font-semibold tracking-[-0.01em] text-ink first:mt-0">
        {children}
      </h3>
    ),
    h4: ({ children }) => (
      <h4 className="mt-2.5 mb-1 text-[0.98em] font-semibold text-ink first:mt-0">
        {children}
      </h4>
    ),
    h5: ({ children }) => (
      <h5 className="mt-2 mb-1 text-[0.94em] font-semibold text-ink first:mt-0">
        {children}
      </h5>
    ),
    h6: ({ children }) => (
      <h6 className="mt-2 mb-1 text-[0.9em] font-medium text-graphite first:mt-0">
        {children}
      </h6>
    ),
    ul: ({ children, className }) => {
      const isTaskList = className?.includes("contains-task-list");
      return (
        <ul
          className={cn(
            "my-3 space-y-1.5 first:mt-0 last:mb-0",
            isTaskList ? "list-none pl-1" : "list-disc pl-7",
          )}
        >
          {children}
        </ul>
      );
    },
    ol: ({ children }) => (
      <ol className="my-3 list-decimal space-y-1.5 pl-7 first:mt-0 last:mb-0">
        {children}
      </ol>
    ),
    li: ({ children, className }) => {
      const isTaskItem = className?.includes("task-list-item");
      return (
        <li
          className={cn(
            "break-words leading-[1.8]",
            isTaskItem && "flex items-start gap-2",
          )}
        >
          {children}
        </li>
      );
    },
    input: ({ node: _node, type, checked, ...rest }) => {
      if (type === "checkbox") {
        return (
          <input
            type="checkbox"
            checked={Boolean(checked)}
            readOnly
            disabled
            className="mt-1 h-3.5 w-3.5 shrink-0 rounded-[3px] border-hairline accent-primary"
          />
        );
      }
      return <input type={type} checked={checked} {...rest} />;
    },
    blockquote: ({ children }) => (
      <blockquote className="my-2.5 border-l-2 border-ink/25 pl-3.5 text-graphite first:mt-0 last:mb-0">
        {children}
      </blockquote>
    ),
    hr: () => <hr className="my-4 border-hairline" />,
    a: ({ href, children }) => {
      if (!isSafeHref(href)) {
        return (
          <span className="text-graphite underline decoration-dotted">
            {children}
          </span>
        );
      }
      const isExternal =
        href?.startsWith("http://") ||
        href?.startsWith("https://") ||
        href?.startsWith("mailto:");
      return (
        <a
          href={href}
          target={isExternal ? "_blank" : undefined}
          rel={isExternal ? "noopener noreferrer" : undefined}
          className="font-medium text-link no-underline underline-offset-[3px] transition-colors hover:text-link-hover hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring [&_strong]:text-inherit [&_code]:text-inherit [overflow-wrap:anywhere]"
        >
          {children}
        </a>
      );
    },
    strong: ({ children }) => (
      <strong className="font-semibold text-ink">{children}</strong>
    ),
    em: ({ children }) => <em className="italic">{children}</em>,
    del: ({ children }) => (
      <del className="text-steel line-through">{children}</del>
    ),
    pre: ({ children }) => <CodeBlock variant={variant}>{children}</CodeBlock>,
    code: ({ node: _node, className, children, ...props }) => {
      const isBlock = Boolean(
        className && /(?:language-|hljs)/.test(className),
      );
      if (isBlock) {
        return (
          <code
            className={cn("font-mono text-[12px] leading-[1.6]", className)}
            {...props}
          >
            {children}
          </code>
        );
      }
      return (
        <code className={inlineCodeClass} {...props}>
          {children}
        </code>
      );
    },
    table: ({ children }) => (
      <div className="my-3 overflow-x-auto rounded-[6px] border border-hairline first:mt-0 last:mb-0">
        <table className="w-full border-collapse text-left text-[12px] leading-[1.5]">
          {children}
        </table>
      </div>
    ),
    thead: ({ children }) => (
      <thead className="bg-soft-cloud text-ink">{children}</thead>
    ),
    tbody: ({ children }) => (
      <tbody className="divide-y divide-hairline">{children}</tbody>
    ),
    tr: ({ children }) => (
      <tr className="border-b border-hairline last:border-b-0">{children}</tr>
    ),
    th: ({ children }) => (
      <th className="whitespace-nowrap px-3 py-2 font-medium text-ink">
        {children}
      </th>
    ),
    td: ({ children }) => (
      <td className="px-3 py-2 align-top text-charcoal">{children}</td>
    ),
    img: ({ src, alt }) => (
      <img
        src={src}
        alt={alt ?? ""}
        loading="lazy"
        className="my-2 max-h-96 max-w-full rounded-[6px] border border-hairline object-contain"
      />
    ),
  };
}

const MARKDOWN_COMPONENTS_BY_VARIANT: Record<"default" | "human", Components> =
  {
    default: createMarkdownComponents("default"),
    human: createMarkdownComponents("human"),
  };

const MAX_MARKDOWN_CACHE_ENTRIES = 200;
const MAX_MARKDOWN_CACHE_CHARS = 2_000_000;
const MAX_SINGLE_CACHED_TEXT_CHARS = 100_000;
const markdownElementCache = new Map<
  string,
  { element: React.ReactElement; length: number }
>();
let markdownCacheChars = 0;

function renderCachedMarkdown(
  text: string,
  variant: "default" | "human",
): React.ReactElement {
  const components = MARKDOWN_COMPONENTS_BY_VARIANT[variant];
  if (text.length > MAX_SINGLE_CACHED_TEXT_CHARS) {
    return ReactMarkdown({
      remarkPlugins: REMARK_PLUGINS,
      rehypePlugins: REHYPE_PLUGINS,
      components,
      children: text,
    }) as React.ReactElement;
  }

  const cacheKey = `${variant}\0${text}`;
  const cached = markdownElementCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    markdownElementCache.delete(cacheKey);
    markdownElementCache.set(cacheKey, cached);
    return cached.element;
  }

  const element = ReactMarkdown({
    remarkPlugins: REMARK_PLUGINS,
    rehypePlugins: REHYPE_PLUGINS,
    components,
    children: text,
  }) as React.ReactElement;

  markdownElementCache.set(cacheKey, { element, length: text.length });
  markdownCacheChars += text.length;

  while (
    markdownElementCache.size > MAX_MARKDOWN_CACHE_ENTRIES ||
    markdownCacheChars > MAX_MARKDOWN_CACHE_CHARS
  ) {
    const oldestKey = markdownElementCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = markdownElementCache.get(oldestKey);
    markdownElementCache.delete(oldestKey);
    if (oldest) {
      markdownCacheChars -= oldest.length;
    }
  }

  return element;
}

export function clearMarkdownCacheForTests() {
  markdownElementCache.clear();
  markdownCacheChars = 0;
}

export function getMarkdownCacheSizeForTests() {
  return markdownElementCache.size;
}

export const MarkdownMessage = memo(function MarkdownMessage({
  text,
  className,
  variant = "default",
}: MarkdownMessageProps) {
  const rendered = renderCachedMarkdown(text, variant);

  return (
    <div
      className={cn(
        "orbit-markdown min-w-0 text-[14px] leading-[1.8] tracking-normal",
        className,
      )}
    >
      {rendered}
    </div>
  );
});
