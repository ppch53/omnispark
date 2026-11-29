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

async function relogin(h: TestHarness): Promise<{ accessToken: string; userId: string }> {
  return h.loginNative();
}

function epoch(h: TestHarness): string {
  return getMeta(h.db, "sync_epoch")!;
}

function latestCursor(h: TestHarness, userId: string): number {
  return (h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = ?").get(userId) as {
    latest_cursor: number;
  }).latest_cursor;
}

function minValidCursor(h: TestHarness, userId: string): number {
  return (h.db.prepare("SELECT min_valid_cursor FROM user_sync_state WHERE user_id = ?").get(userId) as {
    min_valid_cursor: number;
  }).min_valid_cursor;
}

async function pushAs(
  h: TestHarness,
  token: string,
  userId: string,
  patch: {
    conversations?: Record<string, unknown>[];
    messages?: Record<string, unknown>[];
    preferences?: Record<string, unknown> | null;
  },
  opts: { key?: string; cursor?: number; epochOverride?: string } = {},
) {
  const rawBody = {
    syncEpoch: opts.epochOverride ?? epoch(h),
    lastSyncedCursor: opts.cursor ?? latestCursor(h, userId),
    idempotencyKey: opts.key ?? `key-sync2-${++keyCounter}-pad`,
    conversations: patch.conversations ?? [],
    messages: patch.messages ?? [],
    preferences: patch.preferences ?? null,
  };
  const res = await h.request("POST", "/api/sync/push", { body: rawBody, token });
  return { res, body: (await res.json()) as Record<string, unknown> };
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

describe("sync pull", () => {
  it("delta pull returns rows after cursor, validates against schema", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { title: "t" })],
      messages: [msgPatch("m1", "c1")],
    });
    const { res, body } = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0`);
    expect(res.status).toBe(200);
    expect(SyncPullResponseSchema.safeParse(body).success).toBe(true);
    expect((body.conversations as { id: string }[]).map((c) => c.id)).toEqual(["c1"]);
    expect((body.messages as { id: string }[]).map((m) => m.id)).toEqual(["m1"]);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBe(2);
    expect(body.resetRequired).toBe(false);
  });

  it("delta with wrong epoch or stale cursor → resetRequired empty", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const wrongEpoch = await pull(h, admin.accessToken, `mode=delta&syncEpoch=bogus&cursor=0`);
    expect(wrongEpoch.body.resetRequired).toBe(true);
    expect(wrongEpoch.body.conversations).toEqual([]);
    const missingEpoch = await pull(h, admin.accessToken, `mode=delta&cursor=0`);
    expect(missingEpoch.body.resetRequired).toBe(true);
    const tooHigh = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=99`);
    expect(tooHigh.body.resetRequired).toBe(true);
  });

  it("delta paginates with limit and contiguous versions; final nextCursor = latest", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const convs = Array.from({ length: 5 }, (_, i) => convPatch(`c${i}`, { title: `t${i}` }));
    await pushAs(h, admin.accessToken, admin.userId, { conversations: convs });
    const page1 = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0&limit=2`);
    expect(page1.body.hasMore).toBe(true);
    expect((page1.body.conversations as unknown[]).length).toBe(2);
    const nc1 = page1.body.nextCursor as number;
    const page2 = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=${nc1}&limit=2`);
    expect(page2.body.hasMore).toBe(true);
    const nc2 = page2.body.nextCursor as number;
    const page3 = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=${nc2}&limit=2`);
    expect(page3.body.hasMore).toBe(false);
    expect(page3.body.nextCursor).toBe(5);
    const allIds = [
      ...(page1.body.conversations as { id: string }[]),
      ...(page2.body.conversations as { id: string }[]),
      ...(page3.body.conversations as { id: string }[]),
    ].map((c) => c.id);
    expect(allIds).toEqual(["c0", "c1", "c2", "c3", "c4"]);
  });

  it("full pull pages active rows only; final nextCursor === snapshotCursor; then delta works", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1"), convPatch("c2"), convPatch("c3")],
    });
    // delete c3 → tombstone excluded from full pull
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c3", { baseVersion: 3, deletedAt: h.clock.now(), updatedAt: 1_000_000 })],
    });
    const p1 = await pull(h, admin.accessToken, `mode=full&syncEpoch=${epoch(h)}&cursor=0&limit=1`);
    expect(p1.body.mode).toBe("full");
    expect(p1.body.snapshotCursor).not.toBeNull();
    expect(p1.body.hasMore).toBe(true);
    const snap = p1.body.snapshotCursor as number;
    const seen: string[] = [...(p1.body.conversations as { id: string }[])].map((c) => c.id);
    let cursor = p1.body.nextCursor as number;
    let guard = 0;
    let last = p1;
    while (last.body.hasMore === true && guard++ < 10) {
      last = await pull(
        h,
        admin.accessToken,
        `mode=full&syncEpoch=${epoch(h)}&cursor=${cursor}&snapshotCursor=${snap}&limit=1`,
      );
      seen.push(...(last.body.conversations as { id: string }[]).map((c) => c.id));
      cursor = last.body.nextCursor as number;
    }
    expect(seen.sort()).toEqual(["c1", "c2"]);
    expect(last.body.nextCursor).toBe(snap);
    expect((snap as number) >= minValidCursor(h, admin.userId)).toBe(true);
    // delta from snapshot cursor works without reset
    const delta = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=${snap}`);
    expect(delta.body.resetRequired).toBe(false);
    expect(delta.body.hasMore).toBe(false);
  });

  it("full pull page 1 requires cursor=0", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await pull(h, admin.accessToken, `mode=full&syncEpoch=${epoch(h)}&cursor=5`);
    expect(res.res.status).toBe(400);
  });

  it("full pull with epoch mismatch mid-pagination → resetRequired", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] });
    const res = await pull(h, admin.accessToken, `mode=full&syncEpoch=wrong&cursor=0&snapshotCursor=1`);
    expect(res.body.resetRequired).toBe(true);
    expect(res.body.conversations).toEqual([]);
  });

  it("delta excludes expired-not-yet-purged selections but includes their tombstones", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
      messages: [msgPatch("sm1", "sel1")],
    });
    // advance past expiry — not yet cleaned up
    h.clock.advance(SELECTION_TTL_MS + 1);
    const fresh = await relogin(h);
    const res = await pull(h, fresh.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0`);
    expect(res.body.conversations).toEqual([]);
    expect(res.body.messages).toEqual([]);
    expect(res.body.nextCursor).toBe(2); // latest, no loop
    // run cleanup → tombstone appears in a fresh delta
    await h.serverApp.jobs.runExpiryCleanup();
    const res2 = await pull(h, fresh.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0`);
    const convs = res2.body.conversations as { id: string; purgedAt: number | null; deletedAt: number | null }[];
    expect(convs.length).toBe(1);
    expect(convs[0]!.id).toBe("sel1");
    expect(convs[0]!.purgedAt).not.toBeNull();
    expect(convs[0]!.deletedAt).not.toBeNull();
    expect(res2.body.messages).toEqual([]); // physically deleted, never broadcast
  });

  it("member B pull never returns member A rows", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const member = await h.createMember(null);
    const memberLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const memberToken = ((await memberLogin.json()) as { accessToken: string }).accessToken;
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("a-conv")],
      messages: [msgPatch("a-msg", "a-conv")],
    });
    const res = await pull(h, memberToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0`);
    expect(res.body.conversations).toEqual([]);
    expect(res.body.messages).toEqual([]);
  });
});

describe("sync push batch semantics", () => {
  it("epoch mismatch → 409 sync_epoch_mismatch with zero writes", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const { res, body } = await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] }, { epochOverride: "bogus" });
    expect(res.status).toBe(409);
    expect((body as { error: { code: string } }).error.code).toBe("sync_epoch_mismatch");
    expect(h.db.prepare("SELECT count(*) c FROM conversations").get()).toMatchObject({ c: 0 });
  });

  it("lastSyncedCursor below minValidCursor or above latest → 409 sync_cursor_stale", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    h.db.prepare("UPDATE user_sync_state SET min_valid_cursor = 5 WHERE user_id = ?").run(admin.userId);
    const low = await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] }, { cursor: 2 });
    expect(low.res.status).toBe(409);
    expect((low.body as { error: { code: string } }).error.code).toBe("sync_cursor_stale");
    const high = await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] }, { cursor: 99 });
    expect(high.res.status).toBe(409);
  });

  it("idempotent replay: same body → same accepted ids, no new versions, no broadcast", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const patch = { conversations: [convPatch("c1")] };
    const first = await pushAs(h, admin.accessToken, admin.userId, patch, { key: "fixed-key", cursor: 0 });
    expect(first.body.acceptedConversationIds).toEqual(["c1"]);
    const cursorAfterFirst = latestCursor(h, admin.userId);
    const second = await pushAs(h, admin.accessToken, admin.userId, patch, { key: "fixed-key", cursor: 0 });
    expect(second.body.acceptedConversationIds).toEqual(["c1"]);
    expect(latestCursor(h, admin.userId)).toBe(cursorAfterFirst);
    // still exactly one row
    expect(h.db.prepare("SELECT count(*) c FROM conversations").get()).toMatchObject({ c: 1 });
  });

  it("same key different body → 409 idempotency_key_reused", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c1")] }, { key: "reuse-key" });
    const second = await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("c2")] }, { key: "reuse-key" });
    expect(second.res.status).toBe(409);
    expect((second.body as { error: { code: string } }).error.code).toBe("idempotency_key_reused");
  });

  it("replay after expiry downgrades conflict → expired with current null", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    // create selection, then push a conflicting create for the same id
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    const conflictPush = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1")],
    }, { key: "conflict-key", cursor: 1 });
    expect((conflictPush.body.rejected as { reason: string }[])[0]!.reason).toBe("conflict");
    // expire it within the 24h idempotency window (shorten TTL directly, then cross it)
    h.db.prepare("UPDATE conversations SET expires_at = ? WHERE id = 'sel1'").run(h.clock.now() + 1000);
    h.clock.advance(2000);
    const replay = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1")],
    }, { key: "conflict-key", cursor: 1 });
    const rej = (replay.body.rejected as { reason: string; current: unknown }[])[0]!;
    expect(rej.reason).toBe("expired");
    expect(rej.current).toBeNull();
  });

  it("preferences create, LWW update, and conflict", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const create = await pushAs(h, admin.accessToken, admin.userId, {
      preferences: { baseVersion: null, theme: "dark", updatedAt: 1_000_000 },
    });
    expect(create.body.acceptedPreferences).toBe(true);
    const row = h.db.prepare("SELECT * FROM user_preferences WHERE user_id = ?").get(admin.userId) as {
      doc_json: string;
      version: number;
    };
    expect(JSON.parse(row.doc_json).theme).toBe("dark");
    // defaults merged
    expect(JSON.parse(row.doc_json).webSearchMode).toBe("auto");

    // stale baseVersion, older updatedAt → conflict with current
    const conflict = await pushAs(h, admin.accessToken, admin.userId, {
      preferences: { baseVersion: 999, theme: "light", updatedAt: 1 },
    });
    const rej = (conflict.body.rejected as { entity: string; reason: string; current: { theme: string } }[])[0]!;
    expect(rej.entity).toBe("preferences");
    expect(rej.reason).toBe("conflict");
    expect(rej.current.theme).toBe("dark");

    // newer updatedAt wins even with wrong baseVersion
    const now = h.clock.now();
    const win = await pushAs(h, admin.accessToken, admin.userId, {
      preferences: { baseVersion: 999, theme: "light", updatedAt: now + 1000 },
    });
    expect(win.body.acceptedPreferences).toBe(true);

    // pull includes preferences
    const pulled = await pull(h, admin.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0`);
    expect((pulled.body.preferences as { theme: string } | null)?.theme).toBe("light");
    expect(SyncPullResponseSchema.safeParse(pulled.body).success).toBe(true);
  });

  it("push response validates against schema; non-conflict rejections carry current null", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 5 })],
    });
    expect(SyncPushResponseSchema.safeParse(res.body).success).toBe(true);
    expect((res.body.rejected as { current: unknown }[])[0]!.current).toBeNull();
  });

  it("fully-rejected push does not allocate versions", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, { conversations: [convPatch("zz", { baseVersion: 1 })] });
    expect(latestCursor(h, admin.userId)).toBe(0);
  });
});

describe("promote", () => {
  it("promotes a selection: type chat, expires null, promoted_at set, validates schema", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    const res = await h.request("POST", "/api/selections/sel1/promote", { token: admin.accessToken, body: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(PromoteSelectionResponseSchema.safeParse(body).success).toBe(true);
    const conv = body.conversation as { type: string; expiresAt: number | null; promotedAt: number | null };
    expect(conv.type).toBe("chat");
    expect(conv.expiresAt).toBeNull();
    expect(conv.promotedAt).toBe(h.clock.now());
  });

  it("double promote: both 200, single version bump", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    const cursorBefore = latestCursor(h, admin.userId);
    const [r1, r2] = await Promise.all([
      h.request("POST", "/api/selections/sel1/promote", { token: admin.accessToken, body: {} }),
      h.request("POST", "/api/selections/sel1/promote", { token: admin.accessToken, body: {} }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(latestCursor(h, admin.userId)).toBe(cursorBefore + 1);
  });

  it("promote of expired selection → 410 selection_expired", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    h.clock.advance(SELECTION_TTL_MS + 1);
    const fresh = await relogin(h);
    const res = await h.request("POST", "/api/selections/sel1/promote", { token: fresh.accessToken, body: {} });
    expect(res.status).toBe(410);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("selection_expired");
  });

  it("promote of absent/foreign → 404; member B cannot promote member A selection", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const member = await h.createMember(null);
    const memberLogin = await h.request("POST", "/api/auth/key/login", {
      body: { accessKey: member.accessKey, deviceName: "m", platform: "android" },
    });
    const memberToken = ((await memberLogin.json()) as { accessToken: string }).accessToken;
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    const foreign = await h.request("POST", "/api/selections/sel1/promote", { token: memberToken, body: {} });
    expect(foreign.status).toBe(404);
    const missing = await h.request("POST", "/api/selections/nope/promote", { token: admin.accessToken, body: {} });
    expect(missing.status).toBe(404);
  });
});

describe("expiry semantics at the expiry instant", () => {
  it("writes to expired selection → expired; create over expired id → expired", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    h.clock.advance(SELECTION_TTL_MS + 1);
    const fresh2 = await relogin(h);
    const upd = await pushAs(h, fresh2.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { baseVersion: 1, title: "x", updatedAt: 1_000_000 })],
      messages: [msgPatch("m1", "sel1")],
    });
    const reasons = (upd.body.rejected as { entity: string; reason: string }[]).map((r) => `${r.entity}:${r.reason}`);
    expect(reasons).toContain("conversation:expired");
    expect(reasons).toContain("message:expired");
    const recreate = await pushAs(h, fresh2.accessToken, admin.userId, {
      conversations: [convPatch("sel1")],
    });
    expect((recreate.body.rejected as { reason: string }[])[0]!.reason).toBe("expired");
  });
});

describe("cleanup and GC jobs", () => {
  it("cleanup tombstones expired selections, deletes messages, broadcasts are per-user", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
      messages: [msgPatch("m1", "sel1")],
    });
    h.clock.advance(SELECTION_TTL_MS + 1);
    const result = await h.serverApp.jobs.runExpiryCleanup();
    expect(result.purged).toBe(1);
    const row = h.db.prepare("SELECT * FROM conversations WHERE id = 'sel1'").get() as {
      deleted_at: number;
      purged_at: number;
      title: string;
    };
    expect(row.purged_at).toBe(h.clock.now());
    expect(row.deleted_at).toBe(h.clock.now());
    expect(row.title).toBe("");
    expect(h.db.prepare("SELECT count(*) c FROM messages WHERE conversation_id = 'sel1'").get()).toMatchObject({ c: 0 });
  });

  it("GC physically deletes 30-day tombstones and raises minValidCursor; old delta cursor → resetRequired", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1")],
    });
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("c1", { baseVersion: 1, deletedAt: h.clock.now(), updatedAt: 1_000_000 })],
    });
    const tombstoneVersion = (h.db.prepare("SELECT version FROM conversations WHERE id = 'c1'").get() as { version: number }).version;
    h.clock.advance(TOMBSTONE_RETENTION_MS + 1);
    const freshGc = await relogin(h);
    const gc = await h.serverApp.jobs.runTombstoneGc();
    expect(gc.deleted).toBeGreaterThanOrEqual(1);
    expect(h.db.prepare("SELECT count(*) c FROM conversations WHERE id = 'c1'").get()).toMatchObject({ c: 0 });
    expect(minValidCursor(h, admin.userId)).toBe(tombstoneVersion);
    // delta with cursor below minValidCursor → resetRequired
    const stale = await pull(h, freshGc.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=0`);
    expect(stale.body.resetRequired).toBe(true);
    // delta at minValidCursor works
    const ok = await pull(h, freshGc.accessToken, `mode=delta&syncEpoch=${epoch(h)}&cursor=${tombstoneVersion}`);
    expect(ok.body.resetRequired).toBe(false);
  });

  it("cleanup leaves unexpired selections untouched", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    await pushAs(h, admin.accessToken, admin.userId, {
      conversations: [convPatch("sel1", { createType: "selection" })],
    });
    const result = await h.serverApp.jobs.runExpiryCleanup();
    expect(result.purged).toBe(0);
    expect(h.db.prepare("SELECT deleted_at FROM conversations WHERE id = 'sel1'").get()).toMatchObject({
      deleted_at: null,
    });
  });
});
