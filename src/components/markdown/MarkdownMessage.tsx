import React, { memo, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { MermaidBlock } from "@/components/markdown/MermaidBlock";
import { cn } from "@/lib/utils";
import { messageLinkTarget, remarkFileLinks } from "@/lib/messageLinks";
import { MessageLink } from "./MessageLink";

type MarkdownVariant = "default" | "human" | "process";

interface MarkdownMessageProps {
  text: string;
  className?: string;
  variant?: MarkdownVariant;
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

const messageUrlTransform: NonNullable<Parameters<typeof ReactMarkdown>[0]["urlTransform"]> = (url, key) => {
  return key === "href" ? (messageLinkTarget(url) ? url : "") : defaultUrlTransform(url);
};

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
  variant: MarkdownVariant;
}) {
  const { language, rawCode } = parseCodeBlock(children);

  if (language.toLowerCase() === "mermaid") {
    return (
      <MermaidBlock
        code={rawCode}
        variant={variant === "human" ? "human" : "default"}
      />
    );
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
  variant: MarkdownVariant;
}) {
  const [copied, setCopied] = useState(false);
  const isProcess = variant === "process";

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
        "orbit-code-block overflow-hidden rounded-[6px] border border-hairline",
        isProcess ? "my-2 bg-surface-code/70" : "my-3",
        variant === "human"
          ? "bg-canvas"
          : !isProcess && "bg-surface-code",
      )}
    >
      <div
        className={cn(
          "flex items-center justify-between border-b border-hairline bg-soft-cloud px-3.5 text-steel",
          isProcess ? "py-1 text-[10.5px] text-mute" : "py-1.5 text-[11px]",
        )}
      >
        <span
          className={cn(
            "font-mono font-medium lowercase tracking-tight",
            isProcess ? "text-steel" : "text-graphite",
          )}
        >
          {language}
        </span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className={cn(
            "inline-flex cursor-pointer items-center gap-1 rounded-[4px] px-2 py-0.5 font-medium transition-colors hover:bg-surface-pill hover:text-ink",
            isProcess ? "text-[10.5px] text-mute" : "text-[11px] text-steel",
          )}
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
      <pre
        className={cn(
          "m-0 overflow-x-auto font-mono",
          isProcess
            ? "px-3 py-2 text-[11px] leading-[1.55] text-steel"
            : "px-3.5 py-2.5 text-[12px] leading-[1.6] text-ink",
        )}
      >
        {children}
      </pre>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks, remarkFileLinks];
const REHYPE_PLUGINS: Parameters<typeof ReactMarkdown>[0]["rehypePlugins"] = [
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
];

function createMarkdownComponents(variant: MarkdownVariant): Components {
  const isProcess = variant === "process";
  const inlineCodeClass =
    variant === "human"
      ? "rounded-[6px] bg-canvas px-1.5 py-0.5 font-mono text-[0.92em] text-ink [overflow-wrap:anywhere]"
      : isProcess
        ? "rounded-[5px] bg-soft-cloud/80 px-1 py-0.5 font-mono text-[0.92em] text-steel [overflow-wrap:anywhere]"
        : "rounded-[6px] bg-soft-cloud px-1.5 py-0.5 font-mono text-[0.92em] text-ink [overflow-wrap:anywhere]";

  return {
    p: ({ children }) => (
      <p
        className={cn(
          "break-words first:mt-0 last:mb-0",
          isProcess ? "my-1.5 leading-[1.65]" : "my-3 leading-[1.8]",
        )}
      >
        {children}
      </p>
    ),
    h1: ({ children }) => (
      <h1
        className={cn(
          "border-b border-hairline font-semibold tracking-[-0.02em] first:mt-0",
          isProcess
            ? "mt-2.5 mb-1 pb-1 text-[1.12em] text-steel"
            : "mt-4 mb-2 pb-1.5 text-[1.25em] text-ink",
        )}
      >
        {children}
      </h1>
    ),
    h2: ({ children }) => (
      <h2
        className={cn(
          "font-semibold tracking-[-0.015em] first:mt-0",
          isProcess
            ? "mt-2.5 mb-1 text-[1.06em] text-steel"
            : "mt-4 mb-2 text-[1.12em] text-ink",
        )}
      >
        {children}
      </h2>
    ),
    h3: ({ children }) => (
      <h3
        className={cn(
          "font-semibold tracking-[-0.01em] first:mt-0",
          isProcess
            ? "mt-2 mb-1 text-[1.02em] text-steel"
            : "mt-3 mb-1.5 text-[1.03em] text-ink",
        )}
      >
        {children}
      </h3>
    ),
    h4: ({ children }) => (
      <h4
        className={cn(
          "font-semibold first:mt-0",
          isProcess
            ? "mt-2 mb-1 text-[1em] text-steel"
            : "mt-2.5 mb-1 text-[0.98em] text-ink",
        )}
      >
        {children}
      </h4>
    ),
    h5: ({ children }) => (
      <h5
        className={cn(
          "font-semibold first:mt-0",
          isProcess
            ? "mt-1.5 mb-0.5 text-[0.96em] text-steel"
            : "mt-2 mb-1 text-[0.94em] text-ink",
        )}
      >
        {children}
      </h5>
    ),
    h6: ({ children }) => (
      <h6
        className={cn(
          "font-medium first:mt-0",
          isProcess
            ? "mt-1.5 mb-0.5 text-[0.92em] text-mute"
            : "mt-2 mb-1 text-[0.9em] text-graphite",
        )}
      >
        {children}
      </h6>
    ),
    ul: ({ children, className }) => {
      const isTaskList = className?.includes("contains-task-list");
      return (
        <ul
          className={cn(
            "first:mt-0 last:mb-0",
            isProcess ? "my-1.5 space-y-1" : "my-3 space-y-1.5",
            isTaskList ? "list-none pl-1" : isProcess ? "list-disc pl-5" : "list-disc pl-7",
          )}
        >
          {children}
        </ul>
      );
    },
    ol: ({ children }) => (
      <ol
        className={cn(
          "list-decimal first:mt-0 last:mb-0",
          isProcess ? "my-1.5 space-y-1 pl-5" : "my-3 space-y-1.5 pl-7",
        )}
      >
        {children}
      </ol>
    ),
    li: ({ children, className }) => {
      const isTaskItem = className?.includes("task-list-item");
      return (
        <li
          className={cn(
            "break-words",
            isProcess ? "leading-[1.65]" : "leading-[1.8]",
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
      <blockquote
        className={cn(
          "border-l-2 first:mt-0 last:mb-0",
          isProcess
            ? "my-1.5 border-hairline pl-3 text-mute/85"
            : "my-2.5 border-ink/25 pl-3.5 text-graphite",
        )}
      >
        {children}
      </blockquote>
    ),
    hr: () => (
      <hr
        className={cn(
          isProcess ? "my-2.5 border-hairline/70" : "my-4 border-hairline",
        )}
      />
    ),
    a: ({ href, children }) => <MessageLink href={href}>{children}</MessageLink>,
    strong: ({ children }) => (
      <strong
        className={cn(
          isProcess ? "font-medium text-steel" : "font-semibold text-ink",
        )}
      >
        {children}
      </strong>
    ),
    em: ({ children }) => <em className="italic">{children}</em>,
    del: ({ children }) => (
      <del
        className={cn(
          "line-through",
          isProcess ? "text-mute/75" : "text-steel",
        )}
      >
        {children}
      </del>
    ),
    pre: ({ children }) => <CodeBlock variant={variant}>{children}</CodeBlock>,
    code: ({ node: _node, className, children, ...props }) => {
      const isBlock = Boolean(
        className && /(?:language-|hljs)/.test(className),
      );
      if (isBlock) {
        return (
          <code
            className={cn(
              "font-mono",
              isProcess
                ? "text-[11px] leading-[1.55]"
                : "text-[12px] leading-[1.6]",
              className,
            )}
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
      <div
        className={cn(
          "overflow-x-auto rounded-[6px] border border-hairline first:mt-0 last:mb-0",
          isProcess ? "my-2" : "my-3",
        )}
      >
        <table
          className={cn(
            "w-full border-collapse text-left leading-[1.5]",
            isProcess ? "text-[11.5px]" : "text-[12px]",
          )}
        >
          {children}
        </table>
      </div>
    ),
    thead: ({ children }) => (
      <thead
        className={cn("bg-soft-cloud", isProcess ? "text-steel" : "text-ink")}
      >
        {children}
      </thead>
    ),
    tbody: ({ children }) => (
      <tbody className="divide-y divide-hairline">{children}</tbody>
    ),
    tr: ({ children }) => (
      <tr className="border-b border-hairline last:border-b-0">{children}</tr>
    ),
    th: ({ children }) => (
      <th
        className={cn(
          "whitespace-nowrap px-3 py-2 font-medium",
          isProcess ? "text-steel" : "text-ink",
        )}
      >
        {children}
      </th>
    ),
    td: ({ children }) => (
      <td
        className={cn(
          "px-3 py-2 align-top",
          isProcess ? "text-mute/90" : "text-charcoal",
        )}
      >
        {children}
      </td>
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

const MARKDOWN_COMPONENTS_BY_VARIANT: Record<MarkdownVariant, Components> = {
  default: createMarkdownComponents("default"),
  human: createMarkdownComponents("human"),
  process: createMarkdownComponents("process"),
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
  variant: MarkdownVariant,
): React.ReactElement {
  const components = MARKDOWN_COMPONENTS_BY_VARIANT[variant];
  if (text.length > MAX_SINGLE_CACHED_TEXT_CHARS) {
    return ReactMarkdown({
      remarkPlugins: REMARK_PLUGINS,
      rehypePlugins: REHYPE_PLUGINS,
      urlTransform: messageUrlTransform,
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
    urlTransform: messageUrlTransform,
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
        "orbit-markdown min-w-0 tracking-normal",
        variant === "process"
          ? "text-[12px] leading-[1.65] text-mute/90"
          : "text-[14px] leading-[1.8]",
        className,
      )}
    >
      {rendered}
    </div>
  );
});
