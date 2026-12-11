export type MessageLinkTarget =
  | { kind: "web" | "anchor"; value: string }
  | { kind: "file"; value: string };

export function messageLinkTarget(href: string): MessageLinkTarget | null {
  const value = href.trim();
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.startsWith("#")) return { kind: "anchor", value };
  if (/^(https?:|mailto:)/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol !== "mailto:" && !url.hostname) return null;
      return { kind: "web", value: url.href };
    } catch { return null; }
  }
  let path = value;
  if (/^file:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return null;
      path = decodeURIComponent(url.pathname);
      if (/^\/[a-z]:\//i.test(path)) path = path.slice(1);
    } catch { return null; }
  } else {
    if (/^[a-z][\w+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
    try { path = decodeURIComponent(path); } catch { return null; }
  }
  // Line references remain visible, but the system opener receives the file itself.
  path = path.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
  const unsupportedScheme = /^(?:[\\/]{2}|[a-z][\w+.-]*:)/i.test(path) && !/^[a-z]:[\\/]/i.test(path);
  if (/[\u0000-\u001f\u007f]/.test(path) || unsupportedScheme) return null;
  const explicit = /^(?:\/|~\/|\.\.?[\\/]|[a-z]:[\\/])/i.test(path);
  const filename = /(?:^|[\\/])[^\\/]+\.[a-z\d][a-z\d._-]*$/i.test(path);
  const directory = /[\\/]$/.test(path);
  return path && (explicit || filename || directory) ? { kind: "file", value: path } : null;
}

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
}

// Work on the Markdown tree so code blocks, existing links and images stay intact.
export function remarkFileLinks() {
  return (tree: MarkdownNode) => {
    function visit(node: MarkdownNode) {
      if (!node.children || ["link", "linkReference", "image", "imageReference"].includes(node.type)) return;
      node.children = node.children.flatMap((child): MarkdownNode[] => {
        if (child.type === "inlineCode" && child.value && messageLinkTarget(child.value)
          && (!/\s/.test(child.value) || /^(?:\/|~\/|\.\.?\/|[a-z]:[\\/]|file:)/i.test(child.value) || !/\s/.test(child.value.split(/[\\/]/)[0]))) {
          return [{ type: "link", url: child.value, children: [child] }];
        }
        if (child.type !== "text" || !child.value) {
          visit(child);
          return [child];
        }
        const text = child.value;
        const pattern = /(?:^|(?<=[\s（(【\[「：:]))(?:file:\/\/\/|[a-z]:[\\/]|~\/|\.{1,2}\/|\/(?!\/))[^\s<>"'`，。；！？、（）【】「」]+|(?:^|(?<=[\s（(【\[「：:]))[\p{L}\p{N}_@.-]+(?:\/[\p{L}\p{N}_@.-]+)*\.[a-zA-Z][a-zA-Z\d_-]*(?::\d+(?::\d+)?)?(?:#L\d+(?:-L?\d+)?)?/gu;
        const parts: MarkdownNode[] = [];
        let offset = 0;
        for (const match of text.matchAll(pattern)) {
          const value = match[0].replace(/[.,;!?)\]}]+$/, "");
          if (messageLinkTarget(value)?.kind !== "file") continue;
          // GFM already handles web addresses; don't mistake bare domains for files.
          if (!/[\\/]/.test(value) && /\.(?:com|org|net|io|cn|dev|app|edu|gov)$/i.test(value)) continue;
          const index = match.index!;
          if (index > offset) parts.push({ type: "text", value: text.slice(offset, index) });
          parts.push({ type: "link", url: value, children: [{ type: "text", value }] });
          offset = index + value.length;
        }
        if (!parts.length) return [child];
        if (offset < text.length) parts.push({ type: "text", value: text.slice(offset) });
        return parts;
      });
    }
    visit(tree);
  };
}
