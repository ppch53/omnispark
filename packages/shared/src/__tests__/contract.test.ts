import { describe, expect, it } from "vitest";
import {
  ApiErrorSchema,
  AppOAuthExchangeRequestSchema,
  AttachmentPresignRequestSchema,
  ConversationPatchSchema,
  ConversationSchema,
  DEFAULT_SELECTION_PRESETS,
  DeviceCodePollResponseSchema,
  DeviceCodePreviewResponseSchema,
  ExpandSelectionWindowPayloadSchema,
  MacSelectionToolbarEventSchema,
  MessagePatchSchema,
  MessageSchema,
  NativeIntentSchema,
  NativeRefreshTokenRequestSchema,
  NormalizedSseEventSchema,
  OAuthCallbackEventSchema,
  OAuthStartQuerySchema,
  ProviderViewSchema,
  RichDocJsonSchema,
  SELECTION_TTL_MS,
  SSE_STREAM_LIMITS,
  SyncPullQuerySchema,
  SyncPullResponseSchema,
  SyncPushRequestSchema,
  SyncRejectedItemSchema,
  TAURI_EVENTS,
  TestProviderResponseSchema,
  UpsertProviderRequestSchema,
  WebRefreshTokenRequestSchema,
  WebSessionResponseSchema,
  WsClientFrameSchema,
  WsServerFrameSchema,
} from "../index.js";

describe("@omnispark/shared M0 v3 hardened contracts", () => {
  it("enforces strict Own vs Shared ProviderView isolation and sanitized errors/test responses (GPT §7.3)", () => {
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

    expect(
      TestProviderResponseSchema.parse({
        ok: false,
        latencyMs: 120,
        errorCode: "upstream_auth",
        message: "Authentication failed",
      }).errorCode,
    ).toBe("upstream_auth");

    // ApiError rejects arbitrary nested raw upstream dumps in details
    expect(() =>
      ApiErrorSchema.parse({
        error: {
          code: "upstream_auth",
          message: "Failed",
          details: { nestedRawUpstream: { apiKey: "sk-leak" } },
        },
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

  it("rejects excessive depth, node count, and XSS payloads BEFORE recursive richDocJson parsing (GPT §7.5)", () => {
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

    // Minimal valid doc MUST return normalized content: [] (not raw input missing content)
    const minimalDoc = RichDocJsonSchema.parse({ type: "doc" });
    expect(minimalDoc).toEqual({ type: "doc", content: [] });

    // Build a deeply nested tree (> 12 depth, even 1000 levels deep) — must fail iteratively without stack overflow
    let deep: Record<string, unknown> = { type: "paragraph", content: [] };
    for (let i = 0; i < 500; i += 1) {
      deep = { type: "blockquote", content: [deep] };
    }
    expect(() =>
      RichDocJsonSchema.parse({ type: "doc", content: [deep] }),
    ).toThrow(/max nesting depth/);

    // Exceed max node count (> 2000)
    const manyNodes = Array.from({ length: 2005 }, () => ({
      type: "paragraph",
    }));
    expect(() =>
      RichDocJsonSchema.parse({ type: "doc", content: manyNodes }),
    ).toThrow(/max node count/);

    // Exceed max byte size (> 256 KiB) with valid node count & text lengths
    const hugeParagraphs = Array.from({ length: 12 }, () => ({
      type: "paragraph",
      content: [{ type: "text", text: "x".repeat(25_000) }],
    }));
    expect(() =>
      RichDocJsonSchema.parse({ type: "doc", content: hugeParagraphs }),
    ).toThrow(/max size/);

    // Reject javascript: href and raw HTML node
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

    expect(() =>
      RichDocJsonSchema.parse({
        type: "doc",
        content: [{ type: "rawHtml", text: "<script>alert(1)</script>" }],
      }),
    ).toThrow();
  });

  it("enforces per-kind MIME allowlist on R2 attachment presign (GPT §7.6)", () => {
    expect(
      AttachmentPresignRequestSchema.parse({
        kind: "image",
        filename: "shot.webp",
        mimeType: "image/webp",
        sizeBytes: 102400,
      }).kind,
    ).toBe("image");

    expect(
      AttachmentPresignRequestSchema.parse({
        kind: "document",
        filename: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: 512000,
      }).kind,
    ).toBe("document");

    // Must block SVG active content as image and mismatched MIME across kinds
    expect(() =>
      AttachmentPresignRequestSchema.parse({
        kind: "image",
        filename: "xss.svg",
        mimeType: "image/svg+xml",
        sizeBytes: 1024,
      }),
    ).toThrow(/Unsupported image MIME/);

    expect(() =>
      AttachmentPresignRequestSchema.parse({
        kind: "document",
        filename: "fake.html",
        mimeType: "text/html",
        sizeBytes: 1024,
      }),
    ).toThrow(/Unsupported document MIME/);
  });

  it("prevents forbidden/expired sync rejections from leaking current entity and restricts push patches (GPT §7.7)", () => {
    const now = 1_795_954_000_000;
    const convPatch = ConversationPatchSchema.parse({
      id: "conv_sel_1",
      baseVersion: null,
      createType: "selection",
      title: "Idempotency key",
      updatedAt: now,
    });
    expect(convPatch.createType).toBe("selection");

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

    expect(
      SyncPushRequestSchema.parse({
        syncEpoch: "epoch_2026_v1",
        lastSyncedCursor: 10,
        idempotencyKey: "idem_12345678",
        conversations: [convPatch],
        messages: [msgPatch],
      }).conversations,
    ).toHaveLength(1);

    // Push without syncEpoch or lastSyncedCursor must fail (prevents stale pre-reset / pre-GC batches)
    expect(() =>
      SyncPushRequestSchema.parse({
        lastSyncedCursor: 10,
        idempotencyKey: "idem_12345678",
        conversations: [convPatch],
      }),
    ).toThrow();
    expect(() =>
      SyncPushRequestSchema.parse({
        syncEpoch: "epoch_2026_v1",
        idempotencyKey: "idem_12345678",
        conversations: [convPatch],
      }),
    ).toThrow();

    // Non-conflict rejections MUST have current: null (no cross-tenant leakage!)
    expect(
      SyncRejectedItemSchema.parse({
        entity: "conversation",
        id: "victim_conv",
        reason: "forbidden",
        current: null,
      }).current,
    ).toBeNull();

    const victimConv = ConversationSchema.parse({
      id: "victim_conv",
      type: "chat",
      title: "Secret Victim Chat",
      providerId: null,
      modelId: null,
      expiresAt: null,
      version: 9,
      createdAt: now,
      updatedAt: now,
    });

    expect(() =>
      SyncRejectedItemSchema.parse({
        entity: "conversation",
        id: "victim_conv",
        reason: "forbidden",
        current: victimConv,
      }),
    ).toThrow();

    expect(() =>
      SyncRejectedItemSchema.parse({
        entity: "conversation",
        id: "expired_sel",
        reason: "expired",
        current: victimConv,
      }),
    ).toThrow();

    // Conflict rejection returns authoritative own-user record
    expect(
      SyncRejectedItemSchema.parse({
        entity: "conversation",
        id: "victim_conv",
        reason: "conflict",
        current: victimConv,
      }).reason,
    ).toBe("conflict");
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

    const fullPageQuery = SyncPullQuerySchema.parse({
      mode: "full",
      syncEpoch: "epoch_2026_v1",
      snapshotCursor: 1200,
      cursor: 0,
      limit: 200,
    });
    expect(fullPageQuery.mode).toBe("full");

    // Reject snapshotCursor in delta mode and reject cursor > snapshotCursor in full mode
    expect(() =>
      SyncPullQuerySchema.parse({ mode: "delta", snapshotCursor: 1200 }),
    ).toThrow(/mode=full/);
    expect(() =>
      SyncPullQuerySchema.parse({
        mode: "full",
        snapshotCursor: 100,
        cursor: 200,
      }),
    ).toThrow(/exceed snapshotCursor/);

    const pull = SyncPullResponseSchema.parse({
      mode: "full",
      syncEpoch: "epoch_2026_v1",
      snapshotCursor: 43,
      nextCursor: 43,
      minValidCursor: 10,
      resetRequired: false,
      serverTime: now,
      hasMore: false,
      conversations: [tomb],
      messages: [msg],
      preferences: null,
    });
    expect(pull.syncEpoch).toBe("epoch_2026_v1");
    expect(pull.snapshotCursor).toBe(43);
    expect(pull.minValidCursor).toBe(10);
    expect(DEFAULT_SELECTION_PRESETS).toHaveLength(4);
  });

  it("validates two-leg OAuth, Web vs Native refresh, DeviceCode preview, WS, SSE, and single intent-queued IPC", () => {
    // Leg A app OAuth start requires codeChallenge, state, appCallbackMode
    expect(() =>
      OAuthStartQuerySchema.parse({
        platform: "ios",
        redirect: "app",
      }),
    ).toThrow();

    expect(
      OAuthStartQuerySchema.parse({
        platform: "ios",
        redirect: "app",
        codeChallenge: "A".repeat(43),
        state: "state_1234567890abcdef",
        appCallbackMode: "custom_scheme",
      }).appCallbackMode,
    ).toBe("custom_scheme");

    // Web vs Native refresh contracts
    expect(WebRefreshTokenRequestSchema.parse({})).toEqual({});
    expect(
      WebSessionResponseSchema.parse({
        expiresAt: 1_795_954_900_000,
        deviceId: "dev_web_1",
        user: {
          id: "u1",
          email: "you@example.com",
          displayName: "Admin",
          avatarUrl: null,
          role: "admin",
          createdAt: 1_795_954_000_000,
        },
      }).deviceId,
    ).toBe("dev_web_1");
    expect(
      NativeRefreshTokenRequestSchema.parse({
        refreshToken: "rt_1234567890abcdef",
      }).refreshToken,
    ).toBe("rt_1234567890abcdef");

    // Device pre-approval preview
    expect(
      DeviceCodePreviewResponseSchema.parse({
        userCode: "AB23CD",
        deviceName: "iPhone 16 Pro",
        platform: "ios",
        requestedIpHint: "203.0.113.x",
        requestedAt: 1_795_954_000_000,
        expiresAt: 1_795_954_300_000,
      }).deviceName,
    ).toBe("iPhone 16 Pro");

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

    // WS & SSE
    expect(
      WsClientFrameSchema.parse({ type: "auth", ticket: "wst_1234567890abcdef" })
        .type,
    ).toBe("auth");
    expect(
      WsServerFrameSchema.parse({
        type: "auth:ok",
        userId: "u1",
        deviceId: "dev_1",
        syncEpoch: "epoch_2026_v1",
        latestCursor: 43,
        minValidCursor: 10,
        serverTime: 1_795_954_000_000,
      }).type,
    ).toBe("auth:ok");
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
    expect(SSE_STREAM_LIMITS.MAX_EVENT_BYTES).toBe(256 * 1024);
    expect(SSE_STREAM_LIMITS.MAX_TOTAL_BYTES).toBe(16 * 1024 * 1024);
    expect(
      NormalizedSseEventSchema.parse({
        type: "start",
        requestId: "req_1",
        modelId: "claude-sonnet-4-5",
      }).type,
    ).toBe("start");
    expect(
      NormalizedSseEventSchema.parse({
        type: "error",
        code: "stream_budget_exceeded",
        message: "Upstream stream size limit exceeded",
        retryable: false,
      }).type,
    ).toBe("error");
    expect(
      NormalizedSseEventSchema.parse({
        type: "done",
        finishReason: "stop",
      }).type,
    ).toBe("done");

    // Tauri IPC unified single queued wake-up signal
    expect(Object.values(TAURI_EVENTS)).toContain("native://intent-queued");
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
