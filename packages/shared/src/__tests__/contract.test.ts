import { describe, expect, it } from "vitest";
import {
  ApiErrorSchema,
  AppOAuthExchangeRequestSchema,
  ConversationPatchSchema,
  ConversationSchema,
  DEFAULT_SELECTION_PRESETS,
  DeviceCodePollResponseSchema,
  ExpandSelectionWindowPayloadSchema,
  MacSelectionToolbarEventSchema,
  MessagePatchSchema,
  MessageSchema,
  NativeIntentSchema,
  NormalizedSseEventSchema,
  OAuthCallbackEventSchema,
  ProviderViewSchema,
  RichDocJsonSchema,
  SELECTION_TTL_MS,
  SyncPullResponseSchema,
  SyncPushRequestSchema,
  UpsertProviderRequestSchema,
  WsClientFrameSchema,
  WsServerFrameSchema,
} from "../index.js";

describe("@omnispark/shared M0 v2 hardened contracts", () => {
  it("enforces strict Own vs Shared ProviderView isolation (GPT §7.3)", () => {
    const sharedOk = ProviderViewSchema.parse({
      id: "prov_shared_gemini",
      name: "共享 Gemini 通道",
      kind: "gemini",
      isShared: true,
      routeMode: "vps_proxy",
      models: [
        {
          id: "gemini-2.5-flash",
          label: "Gemini 2.5 Flash",
          supportsVision: true,
          supportsNativeWebSearch: true,
          supportsReasoning: false,
        },
      ],
      updatedAt: 1_795_954_000_000,
    });
    expect(sharedOk.isShared).toBe(true);
    expect("baseUrl" in sharedOk).toBe(false);
    expect("apiKeyHint" in sharedOk).toBe(false);

    // Must reject leaked secret fields or direct route on shared view
    expect(() =>
      ProviderViewSchema.parse({
        id: "prov_shared_bad",
        name: "bad",
        kind: "gemini",
        isShared: true,
        routeMode: "direct",
        baseUrl: "https://secret.internal",
        apiKeyHint: "xxxx",
        models: [{ id: "m1", label: "M1" }],
        updatedAt: 1,
      }),
    ).toThrow();
  });

  it("forbids uploading API keys or enabling sharing on direct-mode providers (GPT §7.3 & Claude §8.2-e)", () => {
    expect(() =>
      UpsertProviderRequestSchema.parse({
        name: "My Direct Relay",
        kind: "openai_compatible",
        routeMode: "direct",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-must-not-upload",
        models: [{ id: "gpt-5", label: "GPT-5" }],
      }),
    ).toThrow(/cannot be uploaded/);

    expect(() =>
      UpsertProviderRequestSchema.parse({
        name: "Bad Shared Direct",
        kind: "openai_compatible",
        routeMode: "direct",
        baseUrl: "https://api.example.com/v1",
        apiKey: null,
        models: [{ id: "gpt-5", label: "GPT-5" }],
        sharedWithMembers: true,
        sharedModelIds: ["gpt-5"],
      }),
    ).toThrow(/vps_proxy/);
  });

  it("enforces strict Tiptap richDocJson whitelist and blocks XSS links/nodes (GPT §7.5)", () => {
    const validDoc = RichDocJsonSchema.parse({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "Safe highlighted text",
              marks: [
                { type: "bold" },
                { type: "highlight", attrs: { color: "#FDE047" } },
                {
                  type: "link",
                  attrs: {
                    href: "https://example.com/docs",
                    target: "_blank",
                    rel: "noopener noreferrer",
                  },
                },
              ],
            },
          ],
        },
      ],
    });
    expect(validDoc.type).toBe("doc");

    // Reject javascript: href
    expect(() =>
      RichDocJsonSchema.parse({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "click me",
                marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }],
              },
            ],
          },
        ],
      }),
    ).toThrow();

    // Reject unknown raw HTML node
    expect(() =>
      RichDocJsonSchema.parse({
        type: "doc",
        content: [{ type: "rawHtml", text: "<script>alert(1)</script>" }],
      }),
    ).toThrow();
  });

  it("restricts client-writable SyncPush patches and preserves server-owned fields (GPT §7.7 & Claude §8.1)", () => {
    const now = 1_795_954_000_000;
    const convPatch = ConversationPatchSchema.parse({
      id: "conv_sel_1",
      baseVersion: null,
      createType: "selection",
      title: "Idempotency key",
      updatedAt: now,
    });
    expect(convPatch.createType).toBe("selection");

    // Strict patch rejects client forging expiresAt / promotedAt / version
    expect(() =>
      ConversationPatchSchema.parse({
        id: "conv_sel_1",
        baseVersion: 1,
        expiresAt: now + 999_999_999,
        promotedAt: now,
        version: 999,
        updatedAt: now,
      }),
    ).toThrow();

    // Message patch only accepts attachmentIds, never arbitrary r2Key
    const msgPatch = MessagePatchSchema.parse({
      id: "msg_1",
      conversationId: "conv_1",
      baseVersion: null,
      role: "user",
      contentMarkdown: "Hello",
      attachmentIds: ["att_ready_1"],
      createdAt: now,
      updatedAt: now,
    });
    expect(msgPatch.attachmentIds).toEqual(["att_ready_1"]);

    expect(() =>
      MessagePatchSchema.parse({
        id: "msg_1",
        conversationId: "conv_1",
        baseVersion: null,
        role: "user",
        contentMarkdown: "Hello",
        attachments: [{ r2Key: "users/victim/attachments/secret" }],
        createdAt: now,
        updatedAt: now,
      }),
    ).toThrow();

    const push = SyncPushRequestSchema.parse({
      idempotencyKey: "idem_12345678",
      conversations: [convPatch],
      messages: [msgPatch],
    });
    expect(push.conversations).toHaveLength(1);
  });

  it("models tombstoned 7-day selection expiry, versioned entities, and SyncPull cursor reset", () => {
    const now = 1_795_954_000_000;
    const tomb = ConversationSchema.parse({
      id: "conv_sel_expired",
      type: "selection",
      title: "",
      providerId: null,
      modelId: null,
      expiresAt: now - 1000,
      version: 42,
      createdAt: now - SELECTION_TTL_MS - 1000,
      updatedAt: now,
      deletedAt: now,
      purgedAt: now,
    });
    expect(tomb.purgedAt).toBe(now);

    const msg = MessageSchema.parse({
      id: "msg_ok",
      conversationId: "conv_1",
      role: "assistant",
      contentMarkdown: "Done",
      version: 43,
      createdAt: now,
      updatedAt: now,
    });
    expect(msg.version).toBe(43);

    const pull = SyncPullResponseSchema.parse({
      nextCursor: 43,
      minValidCursor: 10,
      resetRequired: false,
      serverTime: now,
      hasMore: false,
      conversations: [tomb],
      messages: [msg],
      preferences: null,
    });
    expect(pull.minValidCursor).toBe(10);
    expect(DEFAULT_SELECTION_PRESETS).toHaveLength(4);
  });

  it("validates WS token/ticket auth, fromCursor delta, sync:hint, and SSE lifecycle (Claude §8.1-8.2)", () => {
    expect(
      WsClientFrameSchema.parse({ type: "auth", ticket: "wst_1234567890abcdef" })
        .type,
    ).toBe("auth");

    // Must reject auth with both token and ticket
    expect(() =>
      WsClientFrameSchema.parse({
        type: "auth",
        token: "jwt_abc",
        ticket: "wst_1234567890abcdef",
      }),
    ).toThrow();

    expect(
      WsServerFrameSchema.parse({
        type: "sync:delta",
        fromCursor: 10,
        cursor: 12,
        conversations: [],
        messages: [],
        preferences: null,
      }).type,
    ).toBe("sync:delta");

    expect(
      WsServerFrameSchema.parse({ type: "sync:hint", latestCursor: 55 }).type,
    ).toBe("sync:hint");

    expect(
      NormalizedSseEventSchema.parse({
        type: "start",
        requestId: "req_1",
        modelId: "claude-sonnet-4-5",
      }).type,
    ).toBe("start");

    expect(
      NormalizedSseEventSchema.parse({
        type: "done",
        finishReason: "stop",
      }).type,
    ).toBe("done");

    expect(
      NormalizedSseEventSchema.parse({
        type: "error",
        code: "model_not_allowed",
        message: "Model is not authorized",
        retryable: false,
      }).type,
    ).toBe("error");
  });

  it("validates Auth exchange, DeviceCode states, ApiError, and Tauri v2 IPC contracts (Claude §8.4)", () => {
    expect(
      AppOAuthExchangeRequestSchema.parse({
        code: "os_code_1234567890abcdef",
        codeVerifier: "a".repeat(64),
        deviceName: "iPhone 16 Pro",
        platform: "ios",
      }).platform,
    ).toBe("ios");

    expect(
      DeviceCodePollResponseSchema.parse({ status: "denied" }).status,
    ).toBe("denied");

    expect(
      ApiErrorSchema.parse({
        error: {
          code: "selection_expired",
          message: "Selection expired",
          retryable: false,
        },
      }).error.code,
    ).toBe("selection_expired");

    expect(
      MacSelectionToolbarEventSchema.parse({
        selectionId: "sel_uuid_1",
        text: "Zero-copy",
        truncated: false,
        anchorRect: { x: 200, y: 150, width: 80, height: 18 },
        monitor: {
          scaleFactor: 2,
          workArea: { x: 0, y: 25, width: 1512, height: 957 },
        },
        placement: "above",
        sourceApp: "com.apple.Safari",
        sourceAppName: "Safari",
        selectionMethod: "ax",
      }).placement,
    ).toBe("above");

    expect(
      ExpandSelectionWindowPayloadSchema.parse({
        selectionId: "sel_uuid_1",
        presetId: "explain",
        width: 420,
        height: 360,
      }).width,
    ).toBe(420);

    expect(
      OAuthCallbackEventSchema.parse({
        ok: false,
        error: "access_denied",
        errorDescription: "User cancelled",
      }).ok,
    ).toBe(false);

    expect(
      NativeIntentSchema.parse({
        id: "intent_1",
        receivedAt: 1_795_954_000_000,
        kind: "android_process_text",
        payload: {
          text: "WAL mode",
          truncated: false,
          presetId: "translate",
          readOnly: true,
          sourcePackage: null,
        },
      }).kind,
    ).toBe("android_process_text");
  });
});
