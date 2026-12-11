import { describe, expect, it } from "vitest";
import { messageLinkTarget } from "./messageLinks";

describe("message link targets", () => {
  it.each([
    ["https://example.com/report", "web", "https://example.com/report"],
    ["HTTP://example.com", "web", "http://example.com/"],
    ["mailto:hello@example.com", "web", "mailto:hello@example.com"],
    ["#report", "anchor", "#report"],
    ["/tmp/报告.pdf", "file", "/tmp/报告.pdf"],
    ["src/App.tsx:12:3", "file", "src/App.tsx"],
    ["src/App.tsx#L12-L20", "file", "src/App.tsx"],
    ["./docs/", "file", "./docs/"],
    ["../README.md", "file", "../README.md"],
    ["~/Desktop/My Report.pdf", "file", "~/Desktop/My Report.pdf"],
    ["file:///tmp/My%20Report.pdf", "file", "/tmp/My Report.pdf"],
    ["docs/My%20Report.pdf", "file", "docs/My Report.pdf"],
    ["C:\\Users\\dev\\report.pdf:12", "file", "C:\\Users\\dev\\report.pdf"],
  ])("classifies %s", (href, kind, value) => {
    expect(messageLinkTarget(href)).toEqual({ kind, value });
  });

  it.each(["javascript:alert(1)", "data:text/html,test", "vbscript:run", "file://remote/share", "//remote/share", "\\\\remote\\share", "file:///tmp/a%00.txt", "java%73cript:alert(1)", "text", "", "https://"]) (
    "ignores unsupported or malformed target %s", (href) => {
      expect(messageLinkTarget(href)).toBeNull();
    },
  );
});
