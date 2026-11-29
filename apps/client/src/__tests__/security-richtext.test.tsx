import type { Message, OwnProviderView } from "@omnispark/shared";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import indexHtml from "../../index.html?raw";
import { MessageList } from "../components/chat/MessageList.js";
import { RichComposer } from "../components/editor/RichComposer.js";
import { SafeMarkdown } from "../components/markdown/SafeMarkdown.js";
import { resolveAllowedAttachmentFile } from "../lib/attachments.js";
import {
  normalizeRichDoc,
  prepareTiptapJsonForSend,
  richDocToMarkdown,
  sanitizeLinkHref,
} from "../lib/rich-text.js";
import { MockBackendAdapter, streamDirectUpstream } from "../services/index.js";
import { useAppStore } from "../store/app-store.js";

describe("RichDocJson bounded preflight, citation URLs, KaTeX, R2 images & CSP (GPT Blocker #4)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes { type: 'doc' } to canonical { type: 'doc', content: [] } via @omnispark/shared", () => {
    const normalized = normalizeRichDoc({ type: "doc" });
    expect(normalized).toEqual({ type: "doc", content: [] });
  });

  it("runs bounded non-recursive preflight BEFORE cleaning (blocks 500-level nesting, >2000 nodes, circular refs, and raw HTML nodes without stack overflow)", () => {
    // 1. 500-level deep hostile Tiptap tree (would blow stack in naive recursion)
    let deepNode: Record<string, unknown> = {
      type: "paragraph",
      content: [{ type: "text", text: "deep" }],
    };
    for (let i = 0; i < 500; i += 1) {
      deepNode = { type: "blockquote", content: [deepNode] };
    }
    const deepDoc = { type: "doc", content: [deepNode] };
    expect(() => prepareTiptapJsonForSend(deepDoc)).toThrow(/max nesting depth/i);

    // 2. >2000 nodes DoS payload
    const manyNodesDoc = {
      type: "doc",
      content: Array.from({ length: 2005 }, () => ({
        type: "paragraph",
        content: [{ type: "text", text: "x" }],
      })),
    };
    expect(() => prepareTiptapJsonForSend(manyNodesDoc)).toThrow(/max node count/i);

    // 3. Circular reference
    const cyclic: Record<string, unknown> = { type: "doc", content: [] };
    (cyclic.content as unknown[]).push(cyclic);
    expect(() => prepareTiptapJsonForSend(cyclic)).toThrow(/circular/i);

    // 4. Prototype pollution key
    const polluted = JSON.parse(
      '{"type":"doc","__proto__":{"polluted":true},"content":[]}',
    );
    expect(() => prepareTiptapJsonForSend(polluted)).toThrow(/Forbidden key/i);

    // 5. Disallowed raw HTML node
    const rawHtmlDoc = {
      type: "doc",
      content: [{ type: "html", text: "<script>alert(1)</script>" }],
    };
    expect(() => prepareTiptapJsonForSend(rawHtmlDoc)).toThrow(/Disallowed/i);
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

  it("exercises real RichComposer editor submission path and blocks unsafe javascript: URLs in link popover UI", async () => {
    window.localStorage.clear();
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    await useAppStore.getState().boot(mock);

    const origSend = useAppStore.getState().sendRichMessage;
    const sendSpy = vi.fn(
      async (_opts: Parameters<typeof origSend>[0]) => undefined,
    );
    useAppStore.setState({ sendRichMessage: sendSpy });

    try {
      const { container } = render(<RichComposer />);

      // 1. Link popover rejects javascript: URLs immediately
      const linkToggle = screen.getByRole("button", { name: "插入安全链接" });
      fireEvent.click(linkToggle);
      const urlInput = screen.getByPlaceholderText("https://example.com");
      fireEvent.change(urlInput, { target: { value: "javascript:alert(1)" } });
      fireEvent.click(screen.getByRole("button", { name: "确定" }));

      expect(useAppStore.getState().toastMessage?.kind).toBe("error");
      expect(useAppStore.getState().toastMessage?.text).toContain("安全协议");

      // 2. Real ProseMirror/Tiptap content -> click Send -> passes through prepareTiptapJsonForSend -> canonical RichDocJson
      const pm = container.querySelector(".ProseMirror");
      expect(pm).not.toBeNull();
      pm!.innerHTML =
        '<p><strong>你好</strong> <a href="https://v2.tauri.app">Tauri</a> <a href="javascript:alert(1)">Bad</a></p>';

      await new Promise((r) => setTimeout(r, 40));
      fireEvent.click(container.querySelector("#btn-send-message")!);

      await waitFor(() => {
        expect(sendSpy).toHaveBeenCalledTimes(1);
      });

      const firstCallArg = sendSpy.mock.calls[0]?.[0];
      expect(firstCallArg).toBeDefined();
      const submittedDoc = firstCallArg!.richDoc;
      expect(submittedDoc.type).toBe("doc");
      const serialized = JSON.stringify(submittedDoc);
      expect(serialized).toContain("https://v2.tauri.app");
      expect(serialized).not.toContain("javascript:");
    } finally {
      useAppStore.setState({ sendRichMessage: origSend });
    }
  });

  it("renders raw HTML as inert escaped text without DOM injection and blocks javascript: links & remote images in SafeMarkdown", () => {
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

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();

    const anchors = Array.from(container.querySelectorAll("a"));
    expect(anchors.some((a) => a.getAttribute("href")?.startsWith("javascript:"))).toBe(
      false,
    );

    const validAnchor = screen.getByText("点击安全链接").closest("a");
    expect(validAnchor).not.toBeNull();
    expect(validAnchor).toHaveAttribute("href", "https://developer.mozilla.org");
    expect(validAnchor).toHaveAttribute("target", "_blank");
    expect(validAnchor).toHaveAttribute("rel", "noopener noreferrer");

    expect(screen.getByTestId("blocked-remote-image")).toBeInTheDocument();
  });

  it("validates independent citation cards in MessageList, preserves valid KaTeX, and allows authorized R2 signed image attachments", async () => {
    window.localStorage.clear();
    const mock = new MockBackendAdapter();
    mock.switchMockAccount("admin");
    vi.spyOn(mock, "getAttachmentReadUrl").mockResolvedValue({
      url: "https://omnispark-media.r2.cloudflarestorage.com/users/u1/attachments/att-img-1?X-Amz-Signature=ok",
      expiresAt: Date.now() + 300_000,
    });
    await useAppStore.getState().boot(mock);

    const convId = "conv-citation-r2-test";
    const now = Date.now();
    const messages: Message[] = [
      {
        id: "msg-u-r2",
        conversationId: convId,
        role: "user",
        contentMarkdown: "请检查这张图和公式",
        richDocJson: null,
        quote: null,
        attachments: [
          {
            id: "att-img-1",
            kind: "image",
            filename: "diagram.png",
            mimeType: "image/png",
            sizeBytes: 12_345,
            width: 800,
            height: 600,
            extractedText: null,
            r2Key: null,
            status: "ready",
          },
        ],
        reasoning: null,
        citations: [],
        modelId: null,
        status: "done",
        errorMessage: null,
        version: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: "msg-a-cit",
        conversationId: convId,
        role: "assistant",
        contentMarkdown: "合法公式：$E = mc^2$",
        richDocJson: null,
        quote: null,
        attachments: [],
        reasoning: null,
        citations: [
          {
            index: 1,
            title: "Tauri Docs",
            url: "https://v2.tauri.app/security",
            domain: "v2.tauri.app",
            snippet: "Valid citation",
            fetchedExcerpt: null,
          },
          {
            index: 2,
            title: "XSS Payload",
            url: "javascript:alert(1)",
            domain: "evil.local",
            snippet: "Blocked",
            fetchedExcerpt: null,
          },
          {
            index: 3,
            title: "Credentialed Link",
            url: "https://user:pass@evil.example/leak",
            domain: "evil.example",
            snippet: "Blocked",
            fetchedExcerpt: null,
          },
        ],
        modelId: "gemini-2.5-flash",
        status: "done",
        errorMessage: null,
        version: 2,
        createdAt: now + 1,
        updatedAt: now + 1,
        deletedAt: null,
      },
    ];

    useAppStore.setState((prev) => ({
      activeConversationId: convId,
      sync: {
        ...prev.sync,
        conversations: {
          ...prev.sync.conversations,
          [convId]: {
            id: convId,
            type: "chat",
            title: "Citation & R2 Check",
            providerId: "prov-1",
            modelId: "gemini-2.5-flash",
            pinned: false,
            expiresAt: null,
            promotedAt: null,
            sourcePlatform: "web",
            sourceApp: null,
            selectionPresetId: null,
            version: 1,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            purgedAt: null,
          },
        },
        messagesByConversation: {
          ...prev.sync.messagesByConversation,
          [convId]: messages,
        },
      },
    }));

    const { container } = render(<MessageList />);

    // Valid citation renders safe <a>
    const validCitLink = screen.getByText("v2.tauri.app").closest("a");
    expect(validCitLink).toHaveAttribute("href", "https://v2.tauri.app/security");
    expect(validCitLink).toHaveAttribute("rel", "noopener noreferrer");

    // Unsafe citations render inert spans and NEVER become clickable anchors
    const blockedCards = screen.getAllByTestId("blocked-citation-url");
    expect(blockedCards).toHaveLength(2);
    const allHrefs = Array.from(container.querySelectorAll("a")).map((a) =>
      a.getAttribute("href"),
    );
    expect(allHrefs.some((h) => h?.startsWith("javascript:"))).toBe(false);
    expect(allHrefs.some((h) => h?.includes("user:pass@"))).toBe(false);

    // Valid KaTeX still renders
    expect(container.querySelector(".katex")).not.toBeNull();

    // Valid R2 signed image renders cleanly
    await waitFor(() => {
      const img = screen.getByAltText("diagram.png");
      expect(img).toHaveAttribute(
        "src",
        "https://omnispark-media.r2.cloudflarestorage.com/users/u1/attachments/att-img-1?X-Amz-Signature=ok",
      );
    });
  });

  it("filters unsafe Gemini direct grounding citation URLs via WebCitationSchema before emitting to UI", async () => {
    const ssePayload = [
      'data: {"candidates":[{"content":{"parts":[{"text":"Answer"}]},"groundingMetadata":{"groundingChunks":[{"web":{"uri":"https://ai.google.dev/docs","title":"ai.google.dev"}},{"web":{"uri":"javascript:alert(1)","title":"evil-js"}},{"web":{"uri":"https://u:p@evil.example/x","title":"evil-cred"}}]}}]}\n\n',
    ];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enc = new TextEncoder();
        for (const chunk of ssePayload) controller.enqueue(enc.encode(chunk));
        controller.close();
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(stream, { status: 200 })),
    );

    const prov: OwnProviderView = {
      id: "prov-gem-direct",
      isShared: false,
      name: "Gemini Direct",
      kind: "gemini",
      routeMode: "direct",
      baseUrl: "https://generativelanguage.googleapis.com",
      hasApiKey: false,
      apiKeyHint: null,
      models: [
        {
          id: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          supportsVision: true,
          supportsNativeWebSearch: true,
          supportsReasoning: true,
        },
      ],
      sharedWithMembers: false,
      sharedModelIds: [],
      updatedAt: Date.now(),
    };

    const emittedCitations: string[] = [];
    for await (const ev of streamDirectUpstream(
      prov,
      {
        apiKey: "AIzaSynthGeminiCitTest01",
        confirmedOrigin: "https://generativelanguage.googleapis.com",
      },
      {
        providerId: prov.id,
        modelId: "gemini-2.5-flash",
        messages: [{ role: "user", content: "search", attachmentIds: [] }],
        enableNativeWebSearch: true,
      },
      new AbortController().signal,
    )) {
      if (ev.type === "citation") {
        emittedCitations.push(ev.citation.url);
      }
    }

    expect(emittedCitations).toEqual(["https://ai.google.dev/docs"]);
  });

  it("enforces KaTeX trust: false (blocks \\href{javascript:...} while rendering valid math)", () => {
    const unsafeMathMd =
      "公式安全测试：$$\\href{javascript:alert(1)}{ClickMe}$$ 与 $E = mc^2$";
    const { container } = render(<SafeMarkdown markdown={unsafeMathMd} />);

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

  it("aligns production Web CSP in index.html with authorized direct origins + R2 without wildcard https: or ws: wss:", async () => {
    const { AUTHORIZED_WEB_DIRECT_ORIGINS } = await import("../lib/local-vault.js");
    const cspMatch = indexHtml.match(
      /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/s,
    );
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch![1]!;
    expect(csp).not.toMatch(/\bhttps:\s/);
    expect(csp).not.toMatch(/\bhttps:;/);
    expect(csp).not.toMatch(/\bws:/);
    expect(csp).not.toMatch(/\bwss:/);
    expect(csp).toContain("img-src 'self' blob: data: https://*.r2.cloudflarestorage.com");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'none'");

    const connectMatch = csp.match(/connect-src\s+([^;]+)/);
    expect(connectMatch).not.toBeNull();
    const connectTokens = connectMatch![1]!.trim().split(/\s+/);
    expect(connectTokens).toEqual([
      "'self'",
      "https://*.r2.cloudflarestorage.com",
      ...AUTHORIZED_WEB_DIRECT_ORIGINS,
    ]);
    expect(connectTokens).not.toContain("https://unlisted-custom-gateway.example");
  });
});
