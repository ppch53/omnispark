import { describe, expect, it } from "vitest";
import {
  SELECTION_TTL_MS,
  TOMBSTONE_RETENTION_MS,
  SyncPullResponseSchema,
  SyncPushResponseSchema,
  PromoteSelectionResponseSchema,
} from "@omnispark/shared";
import { createTestHarness, type TestHarness } from "./harness.js";
import { getMeta } from "../db/migrations.js";

let keyCounter = 0;

interface PushPatch {
  conversations?: Record<string, unknown>[];
  messages?: Record<string, unknown>[];
  preferences?: Record<string, unknown> | null;
}

function epoch(h: TestHarness): string {
  return getMeta(h.db, "sync_epoch")!;
}

function latestCursor(h: TestHarness, userId: string): number {
  return (h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = ?").get(userId) as {
    latest_cursor: number;
  }).latest_cursor;
}

async function push(h: TestHarness, token: string, patch: PushPatch, opts: { key?: string; cursor?: number } = {}) {
  const user = await h.request("GET", "/api/auth/me", { token });
  const userId = ((await user.json()) as { user: { id: string } }).user.id;
  const body = {
    syncEpoch: epoch(h),
    lastSyncedCursor: opts.cursor ?? latestCursor(h, userId),
    idempotencyKey: opts.key ?? `test-key-${++keyCounter}-${Math.random()}`,
    conversations: patch.conversations ?? [],
    messages: patch.messages ?? [],
    preferences: patch.preferences ?? null,
  };
  const res = await h.request("POST", "/api/sync/push", { body, token });
  return { res, body: (await res.json()) as Record<string, unknown>, userId };
}

async function pushAs(
  h: TestHarness,
  token: string,
  userId: string,
  patch: PushPatch,
  opts: { key?: string; cursor?: number } = {},
) {
  const body = {
    syncEpoch: epoch(h),
    lastSyncedCursor: opts.cursor ?? latestCursor(h, userId),
    idempotencyKey: opts.key ?? `test-key-${++keyCounter}-${Math.random()}`,
    conversations: patch.conversations ?? [],
    messages: patch.messages ?? [],
    preferences: patch.preferences ?? null,
  };
  const res = await h.request("POST", "/api/sync/push", { body, token });
  return { res, body: (await res.json()) as Record<string, unknown>, rawBody: body };
}

function convPatch(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, baseVersion: null, updatedAt: 1_000_000, ...over };
}

function msgPatch(id: string, conversationId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    conversationId,
    baseVersion: null,
    role: "user",
    contentMarkdown: "hello",
    createdAt: 1_000_000,
    updatedAt: 1_000_000,
    ...over,
  };
}

async function pull(h: TestHarness, token: string, query: string) {
  const res = await h.request("GET", `/api/sync/pull?${query}`, { token });
  const body = (await res.json()) as Record<string, unknown>;
  return { res, body };
}

describe("sync push create/update/delete", () => {
  it("creates a conversation and message with versions and cursor progression", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const { res, body } = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { title: "first" })],
      messages: [msgPatch("m1", "c1")],
    });
    expect(res.status).toBe(200);
    expect(SyncPushResponseSchema.safeParse(body).success).toBe(true);
    expect(body.acceptedConversationIds).toEqual(["c1"]);
    expect(body.acceptedMessageIds).toEqual(["m1"]);
    expect(body.rejected).toEqual([]);
    const row = h.db.prepare("SELECT * FROM conversations WHERE id = 'c1'").get() as { version: number };
    expect(row.version).toBe(1);
    const msg = h.db.prepare("SELECT * FROM messages WHERE id = 'm1'").get() as { version: number };
    expect(msg.version).toBe(2);
    expect(latestCursor(h, admin.userId)).toBe(2);
  });

  it("UPDATE-ONLY: update of absent id → not_found; CREATE-ONLY: create of existing active id → conflict with current", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] });
    const upd = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("nope", { baseVersion: 1 })],
    });
    expect(upd.body.rejected).toEqual([{ entity: "conversation", id: "nope", reason: "not_found", current: null }]);

    const dupe = await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] });
    const rej = (dupe.body.rejected as { reason: string; current: { id: string } | null }[])[0]!;
    expect(rej.reason).toBe("conflict");
    expect(rej.current?.id).toBe("c1");
  });

  it("update applies mutable fields with LWW clamp: future updatedAt clamped to now+60s", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1", { title: "t" })] });
    const now = h.clock.now();
    const farFuture = now + 3600_000;
    const upd = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, title: "renamed", updatedAt: farFuture })],
    });
    expect(upd.body.acceptedConversationIds).toEqual(["c1"]);
    const row = h.db.prepare("SELECT * FROM conversations WHERE id = 'c1'").get() as {
      title: string;
      updated_at: number;
    };
    expect(row.title).toBe("renamed");
    expect(row.updated_at).toBe(now + 60_000); // clamped
  });

  it("stale baseVersion with older updatedAt → conflict with server current", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1", { title: "v1" })] });
    // advance row to version 2 with a newer updatedAt
    const now = h.clock.now();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, title: "v2", updatedAt: now + 1000 })],
    });
    h.clock.advance(10);
    // stale writer: baseVersion 1 (matches neither version 2 nor newer updatedAt)
    const stale = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, title: "stale", updatedAt: 1_000_000 })],
    });
    const rej = (stale.body.rejected as { reason: string; current: { title: string } }[])[0]!;
    expect(rej.reason).toBe("conflict");
    expect(rej.current.title).toBe("v2");
  });

  it("LWW: stale baseVersion but newer updatedAt still wins", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1", { title: "v1" })] });
    const now = h.clock.now();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, title: "v2", updatedAt: now })],
    });
    const lww = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, title: "lww-win", updatedAt: now + 5000 })],
    });
    expect(lww.body.acceptedConversationIds).toEqual(["c1"]);
  });

  it("delete wins even on stale baseVersion; tombstone cannot be revived", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1")],
      messages: [msgPatch("m1", "c1")],
    });
    const del = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, deletedAt: h.clock.now(), updatedAt: 1_000_000 })],
    });
    expect(del.body.acceptedConversationIds).toEqual(["c1"]);
    const row = h.db.prepare("SELECT * FROM conversations WHERE id = 'c1'").get() as {
      deleted_at: number | null;
      title: string;
    };
    expect(row.deleted_at).not.toBeNull();
    expect(row.title).toBe("");
    // messages physically deleted, not tombstoned
    expect(h.db.prepare("SELECT count(*) c FROM messages WHERE conversation_id = 'c1'").get()).toMatchObject({ c: 0 });
    // revive attempts
    const recreate = await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] });
    expect((recreate.body.rejected as { reason: string }[])[0]!.reason).toBe("not_found");
    const undelete = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, deletedAt: null, title: "x", updatedAt: 1_000_000 })],
    });
    expect((undelete.body.rejected as { reason: string }[])[0]!.reason).toBe("not_found");
  });

  it("createType mismatch on existing active conversation → invalid; type cannot change", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { createType: "selection" })],
    });
    const res = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, createType: "chat", updatedAt: 1_000_000 })],
    });
    expect((res.body.rejected as { reason: string }[])[0]!.reason).toBe("invalid");
    const row = h.db.prepare("SELECT type FROM conversations WHERE id = 'c1'").get() as { type: string };
    expect(row.type).toBe("selection");
  });

  it("selection gets server-assigned expiresAt", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const now = h.clock.now();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { createType: "selection" })],
    });
    const row = h.db.prepare("SELECT expires_at FROM conversations WHERE id = 'c1'").get() as { expires_at: number };
    expect(row.expires_at).toBe(now + SELECTION_TTL_MS);
  });

  it("message conversationId and role are immutable → invalid", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1"), convPatch("c2")],
      messages: [msgPatch("m1", "c1")],
    });
    const mv = (h.db.prepare("SELECT version FROM messages WHERE id = 'm1'").get() as { version: number }).version;
    const moveRes = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m1", "c2", { baseVersion: mv })],
    });
    expect((moveRes.body.rejected as { reason: string }[])[0]!.reason).toBe("invalid");
    const roleRes = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m1", "c1", { baseVersion: mv, role: "assistant" })],
    });
    expect((roleRes.body.rejected as { reason: string }[])[0]!.reason).toBe("invalid");
  });

  it("message in unknown conversation → not_found; foreign conversation → forbidden current null", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const member = await h.createMember(null);
    const memberLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const memberToken = ((await memberLogin.json()) as { accessToken: string }).accessToken;

    const missing = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m1", "no-conv")],
    });
    expect((missing.body.rejected as { reason: string }[])[0]!.reason).toBe("not_found");

    // member tries to write into admin's conversation
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("admin-conv")] });
    const foreign = await pushAs(h, memberToken, member.userId, {
      messages: [msgPatch("m-x", "admin-conv")],
      conversations: [convPatch("admin-conv", { baseVersion: 1, title: "hijack", updatedAt: 1_000_000 })],
    });
    const rejected = foreign.body.rejected as { entity: string; reason: string; current: unknown }[];
    expect(rejected.find((r) => r.entity === "message")!.reason).toBe("forbidden");
    expect(rejected.find((r) => r.entity === "message")!.current).toBeNull();
    expect(rejected.find((r) => r.entity === "conversation")!.reason).toBe("forbidden");
    expect(rejected.find((r) => r.entity === "conversation")!.current).toBeNull();
  });

  it("message content over 262144 chars → invalid", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] });
    const res = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("big", "c1", { contentMarkdown: "x".repeat(262145) })],
    });
    expect((res.body.rejected as { reason: string }[])[0]!.reason).toBe("invalid");
  });

  it("message update with only contentMarkdown keeps stored reasoning/citations/quote; explicit null clears", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const citation = { index: 1, title: "t", url: "https://x.test/a", domain: "x.test", snippet: "s" };
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1")],
      messages: [
        msgPatch("m1", "c1", {
          reasoning: "deep thoughts",
          citations: [citation],
          quote: { sourceMessageId: null, snippet: "quoted" },
          errorMessage: null,
        }),
      ],
    });
    const mv = (h.db.prepare("SELECT version FROM messages WHERE id = 'm1'").get() as { version: number }).version;
    // update only contentMarkdown — optional fields absent from patch
    const upd = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m1", "c1", { baseVersion: mv, contentMarkdown: "edited" })],
    });
    expect(upd.body.acceptedMessageIds).toEqual(["m1"]);
    const row = h.db.prepare("SELECT * FROM messages WHERE id = 'm1'").get() as {
      content_markdown: string;
      reasoning: string | null;
      citations_json: string;
      quote_json: string | null;
    };
    expect(row.content_markdown).toBe("edited");
    expect(row.reasoning).toBe("deep thoughts");
    expect(JSON.parse(row.citations_json)).toHaveLength(1);
    expect(row.quote_json).not.toBeNull();
    // explicit null clears reasoning
    const mv2 = (h.db.prepare("SELECT version FROM messages WHERE id = 'm1'").get() as { version: number }).version;
    await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m1", "c1", { baseVersion: mv2, reasoning: null, citations: [] })],
    });
    const row2 = h.db.prepare("SELECT reasoning, citations_json FROM messages WHERE id = 'm1'").get() as {
      reasoning: string | null;
      citations_json: string;
    };
    expect(row2.reasoning).toBeNull();
    expect(JSON.parse(row2.citations_json)).toEqual([]);
  });

  it("message attachments must be mine and ready", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] });
    const now = h.clock.now();
    // insert one ready attachment owned by admin, one pending
    h.db.prepare(
      `INSERT INTO attachments (id, user_id, kind, status, filename, mime_type, declared_size, staging_key, created_at)
       VALUES ('att-ready', ?, 'image', 'ready', 'a.png', 'image/png', 10, 'stg', ?)`,
    ).run(admin.userId, now);
    h.db.prepare(
      `INSERT INTO attachments (id, user_id, kind, status, filename, mime_type, declared_size, staging_key, created_at)
       VALUES ('att-pending', ?, 'image', 'pending', 'b.png', 'image/png', 10, 'stg2', ?)`,
    ).run(admin.userId, now);
    const bad = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m1", "c1", { attachmentIds: ["att-pending"] })],
    });
    expect((bad.body.rejected as { reason: string }[])[0]!.reason).toBe("invalid");
    const good = await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m2", "c1", { attachmentIds: ["att-ready"] })],
    });
    expect(good.body.acceptedMessageIds).toEqual(["m2"]);
    // deleting the message enqueues the unreferenced attachment deletion
    const mv = (h.db.prepare("SELECT version FROM messages WHERE id = 'm2'").get() as { version: number }).version;
    await pushAs(h, admin.accessToken, admin.userId, {
      messages: [msgPatch("m2", "c1", { baseVersion: mv, deletedAt: h.clock.now() })],
    });
    const att = h.db.prepare("SELECT status FROM attachments WHERE id = 'att-ready'").get() as { status: string };
    expect(att.status).toBe("deleted");
    expect(h.db.prepare("SELECT count(*) c FROM r2_delete_outbox").get()).not.toMatchObject({ c: 0 });
  });
});
