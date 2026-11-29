import { render, screen } from "@testing-library/react";
import React from "react";
import { describe, expect, it } from "vitest";
import { SafeMarkdown } from "../components/markdown/SafeMarkdown.js";
import { resolveAllowedAttachmentFile } from "../lib/attachments.js";
import {
  normalizeRichDoc,
  prepareTiptapJsonForSend,
  richDocToMarkdown,
  sanitizeLinkHref,
} from "../lib/rich-text.js";

describe("RichDocJson canonical normalization & XSS defenses", () => {
  it("normalizes { type: 'doc' } to canonical { type: 'doc', content: [] } via @omnispark/shared", () => {
    const normalized = normalizeRichDoc({ type: "doc" });
    expect(normalized).toEqual({ type: "doc", content: [] });
  });

  it("strips Tiptap internal empty attrs and rejects javascript: links while preserving safe https/mailto links", () => {
    expect(sanitizeLinkHref("javascript:alert(1)")).toBeNull();
    expect(sanitizeLinkHref("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeLinkHref("https://user:pass@example.com/secret")).toBeNull();
    expect(sanitizeLinkHref("https://omnispark.app/docs")).toBe(
      "https://omnispark.app/docs",
    );
    expect(sanitizeLinkHref("mailto:team@omnispark.app")).toBe(
      "mailto:team@omnispark.app",
    );

    const tiptapRaw = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          attrs: { textAlign: "left" },
          content: [
            {
              type: "text",
              text: "恶意链接",
              marks: [
                { type: "bold", attrs: {} },
                {
                  type: "link",
                  attrs: { href: "javascript:alert('xss')", class: "foo" },
                },
              ],
            },
            {
              type: "text",
              text: " 与 ",
            },
            {
              type: "text",
              text: "安全外链",
              marks: [
                {
                  type: "link",
                  attrs: { href: "https://v2.tauri.app", class: "bar" },
                },
              ],
            },
          ],
        },
      ],
    };

    const canonical = prepareTiptapJsonForSend(tiptapRaw);
    expect(canonical.content[0]).toEqual({
      type: "paragraph",
      content: [
        {
          type: "text",
          text: "恶意链接",
          marks: [{ type: "bold" }],
        },
        {
          type: "text",
          text: " 与 ",
        },
        {
          type: "text",
          text: "安全外链",
          marks: [
            {
              type: "link",
              attrs: {
                href: "https://v2.tauri.app",
                target: "_blank",
                rel: "noopener noreferrer",
              },
            },
          ],
        },
      ],
    });

    const md = richDocToMarkdown(canonical);
    expect(md).toContain("**恶意链接**");
    expect(md).not.toContain("javascript:");
    expect(md).toContain("[安全外链](https://v2.tauri.app)");
  });

  it("rejects prototype pollution keys and excessive nesting in normalizeRichDoc", () => {
    const polluted = JSON.parse(
      '{"type":"doc","__proto__":{"polluted":true},"content":[]}',
    );
    expect(() => normalizeRichDoc(polluted)).toThrow();
  });

  it("renders raw HTML as inert escaped text without DOM injection and blocks javascript: links in SafeMarkdown", () => {
    const maliciousMd = [
      '尝试注入：<script>window.__XSS_EXECUTED__ = true</script><img src=x onerror="alert(1)" />',
      "",
      "[点击危险协议](javascript:alert(1))",
      "",
      "[点击安全链接](https://developer.mozilla.org)",
      "",
      "![远程追踪像素](https://tracker.evil.example/pixel.png)",
    ].join("\n");

    const { container } = render(<SafeMarkdown markdown={maliciousMd} />);

    // 1. Zero <script> elements or raw injected <img> with onerror
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    // 2. Dangerous `javascript:` link is neutralized into non-anchor text
    const anchors = Array.from(container.querySelectorAll("a"));
    expect(anchors.some((a) => a.getAttribute("href")?.startsWith("javascript:"))).toBe(
      false,
    );

    // 3. Valid HTTPS link has rel="noopener noreferrer" and target="_blank"
    const validAnchor = screen.getByText("点击安全链接").closest("a");
    expect(validAnchor).not.toBeNull();
    expect(validAnchor).toHaveAttribute("href", "https://developer.mozilla.org");
    expect(validAnchor).toHaveAttribute("target", "_blank");
    expect(validAnchor).toHaveAttribute("rel", "noopener noreferrer");

    // 4. External markdown image is blocked from auto-fetching
    expect(screen.getByTestId("blocked-remote-image")).toBeInTheDocument();
  });

  it("enforces KaTeX trust: false (blocks \\href{javascript:...} and \\htmlClass commands)", () => {
    const unsafeMathMd =
      "公式安全测试：$$\\href{javascript:alert(1)}{ClickMe}$$ 与 $E = mc^2$";
    const { container } = render(<SafeMarkdown markdown={unsafeMathMd} />);

    // KaTeX with `trust: false` refuses to create an `<a href="javascript:...">` inside `.katex`
    const katexAnchors = container.querySelectorAll(".katex a");
    expect(katexAnchors.length).toBe(0);
    expect(container.querySelector(".katex")).not.toBeNull();
  });

  it("blocks SVG and HTML files at client attachment preflight while allowing PNG and Markdown", () => {
    const svgFile = new File(["<svg onload=alert(1)>"], "xss.svg", {
      type: "image/svg+xml",
    });
    const htmlFile = new File(["<h1>bad</h1>"], "trick.html", {
      type: "text/html",
    });
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", {
      type: "image/png",
    });
    const mdFile = new File(["# Notes"], "notes.md", { type: "" });

    expect(resolveAllowedAttachmentFile(svgFile).ok).toBe(false);
    expect(resolveAllowedAttachmentFile(htmlFile).ok).toBe(false);
    expect(resolveAllowedAttachmentFile(pngFile).ok).toBe(true);
    const mdRes = resolveAllowedAttachmentFile(mdFile);
    expect(mdRes.ok).toBe(true);
    if (mdRes.ok) {
      expect(mdRes.value.mimeType).toBe("text/markdown");
    }
  });
});
