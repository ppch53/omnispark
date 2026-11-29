import { describe, expect, it } from "vitest";
import {
  ConversationSchema,
  DEFAULT_SELECTION_PRESETS,
  MacSelectionToolbarEventSchema,
  MessageSchema,
  NormalizedSseEventSchema,
  ProviderViewSchema,
  SELECTION_TTL_MS,
  WsClientFrameSchema,
  WsServerFrameSchema,
} from "../index.js";

describe("@omnispark/shared M0 contracts", () => {
  it("enforces 7-day TTL on ephemeral selection conversations", () => {
    const now = 1_795_954_000_000;
    const conv = ConversationSchema.parse({
      id: "conv_sel_1",
      type: "selection",
      title: "Idempotency key",
      providerId: "prov_1",
      modelId: "gemini-2.5-flash",
      expiresAt: now + SELECTION_TTL_MS,
      sourcePlatform: "macos",
      sourceApp: "com.apple.Safari",
      selectionPresetId: "explain",
      createdAt: now,
      updatedAt: now,
    });

    expect(conv.type).toBe("selection");
    expect(conv.expiresAt).toBe(now + 7 * 24 * 60 * 60 * 1000);
    expect(DEFAULT_SELECTION_PRESETS.map((p) => p.id)).toEqual([
      "translate",
      "explain",
      "summary",
      "ask",
    ]);
  });

  it("supports rich WYSIWYG messages with quote-ask and R2 attachments", () => {
    const now = Date.now();
    const msg = MessageSchema.parse({
      id: "msg_1",
      conversationId: "conv_1",
      role: "user",
      contentMarkdown: "请解释 **PSO** 的作用",
      richDocJson: {
        type: "doc",
        content: [{ type: "paragraph" }],
      },
      quote: {
        sourceMessageId: "msg_0",
        snippet: "管线状态预编译（PSO）",
      },
      attachments: [
        {
          id: "att_1",
          kind: "document",
          filename: "spec.pdf",
          mimeType: "application/pdf",
          sizeBytes: 20480,
          r2Key: "users/u1/attachments/att_1",
          extractedText: "Sample extracted PDF content",
        },
      ],
      createdAt: now,
      updatedAt: now,
    });

    expect(msg.quote?.snippet).toBe("管线状态预编译（PSO）");
    expect(msg.attachments).toHaveLength(1);
  });

  it("models shared admin providers without exposing upstream URL or key hint", () => {
    const sharedProvider = ProviderViewSchema.parse({
      id: "prov_shared_gemini",
      name: "共享 Gemini 通道",
      kind: "gemini",
      isShared: true,
      routeMode: "vps_proxy",
      baseUrl: null,
      hasApiKey: true,
      apiKeyHint: null,
      models: [
        {
          id: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          supportsVision: true,
          supportsNativeWebSearch: true,
          supportsReasoning: false,
        },
      ],
      updatedAt: Date.now(),
    });

    expect(sharedProvider.isShared).toBe(true);
    expect(sharedProvider.routeMode).toBe("vps_proxy");
    expect(sharedProvider.baseUrl).toBeNull();
    expect(sharedProvider.apiKeyHint).toBeNull();
  });

  it("validates WS first-frame auth, SSE events, and macOS selection IPC", () => {
    expect(
      WsClientFrameSchema.parse({
        type: "auth",
        token: "jwt_token_value",
        deviceId: "dev_mac_1",
      }).type,
    ).toBe("auth");

    expect(
      WsServerFrameSchema.parse({
        type: "selection:purged",
        expiredConversationIds: ["conv_sel_old"],
      }).type,
    ).toBe("selection:purged");

    expect(
      NormalizedSseEventSchema.parse({
        type: "delta",
        text: "Hello",
      }).type,
    ).toBe("delta");

    expect(
      MacSelectionToolbarEventSchema.parse({
        text: "Zero-copy deserialization",
        x: 420,
        y: 310,
        sourceApp: "com.apple.Safari",
      }).sourceApp,
    ).toBe("com.apple.Safari");
  });
});
