import { describe, it, expect } from "vitest";
import { createTestHarness, type TestHarness } from "./harness.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const DAY = 24 * 3600 * 1000;

function epoch(h: TestHarness): string {
  return (h.db.prepare("SELECT value FROM meta WHERE key = 'sync_epoch'").get() as { value: string }).value;
}

function latestCursor(h: TestHarness, userId: string): number {
  return (h.db.prepare("SELECT latest_cursor FROM user_sync_state WHERE user_id = ?").get(userId) as {
    latest_cursor: number;
  }).latest_cursor;
}

async function pushAs(
  h: TestHarness,
  token: string,
  userId: string,
  patch: { conversations?: Record<string, unknown>[]; key?: string; epochOverride?: string; cursorOverride?: number },
) {
  const body = {
    syncEpoch: patch.epochOverride ?? epoch(h),
    lastSyncedCursor: patch.cursorOverride ?? latestCursor(h, userId),
    idempotencyKey: patch.key ?? "key-boundary-test-pad",
    conversations: patch.conversations ?? [],
    messages: [],
    preferences: null,
  };
  const res = await h.request("POST", "/api/sync/push", { body, token });
  return { res, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function pushRaw(h: TestHarness, token: string, body: Record<string, unknown>) {
  const res = await h.request("POST", "/api/sync/push", { body, token });
  return { res, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

async function refreshNative(h: TestHarness, refreshToken: string) {
  const res = await h.request("POST", "/api/auth/refresh", { body: { refreshToken } });
  expect(res.status).toBe(200);
  return (await res.json()) as { accessToken: string; refreshToken: string };
}

const convCreate = (id: string): Record<string, unknown> => ({
  id,
  baseVersion: null,
  title: "t",
  updatedAt: 1_000_000,
});

describe("idempotency 24h boundary (item E)", () => {
  it("a) replay within 24h-1ms; exactly 24h with different body → processed fresh", async () => {
    const h = createTestHarness();
    const login = await h.loginNative();
    const t0 = h.clock.now();
    const body = {
      syncEpoch: epoch(h),
      lastSyncedCursor: latestCursor(h, login.userId),
      idempotencyKey: "key-boundary-test-pad",
      conversations: [convCreate("c1")],
      messages: [],
      preferences: null,
    };
    const first = await pushRaw(h, login.accessToken, body);
    expect(first.res.status).toBe(200);
    expect(jb<{ acceptedConversationIds: string[] }>()(first.json).acceptedConversationIds).toContain("c1");
    const cursorAfterFirst = latestCursor(h, login.userId);

    h.clock.set(t0 + DAY - 1);
    const r1 = await refreshNative(h, login.refreshToken);
    const replay = await pushRaw(h, r1.accessToken, body);
    expect(replay.res.status).toBe(200);
    expect(latestCursor(h, login.userId)).toBe(cursorAfterFirst); // replay: no new versions
    expect(jb<{ acceptedConversationIds: string[] }>()(replay.json).acceptedConversationIds).toContain("c1");

    h.clock.set(t0 + DAY);
    const r2 = await refreshNative(h, r1.refreshToken);
    const body2 = { ...body, lastSyncedCursor: latestCursor(h, login.userId), conversations: [convCreate("c2")] };
    const fresh = await pushRaw(h, r2.accessToken, body2);
    expect(fresh.res.status).toBe(200);
    expect(jb<{ acceptedConversationIds: string[] }>()(fresh.json).acceptedConversationIds).toContain("c2");
    expect(latestCursor(h, login.userId)).toBeGreaterThan(cursorAfterFirst);
    const row = h.db
      .prepare("SELECT created_at FROM idempotency_keys WHERE key = 'key-boundary-test-pad'")
      .get() as { created_at: number };
    expect(row.created_at).toBe(t0 + DAY);
  });

  it("b) at exactly 24h same body → processed fresh (conflict, not replay)", async () => {
    const h = createTestHarness();
    const login = await h.loginNative();
    const t0 = h.clock.now();
    const first = await pushAs(h, login.accessToken, login.userId, { conversations: [convCreate("c1")] });
    expect(first.res.status).toBe(200);
    const cursorAfterFirst = latestCursor(h, login.userId);
    h.clock.set(t0 + DAY);
    const r = await refreshNative(h, login.refreshToken);
    const second = await pushAs(h, r.accessToken, login.userId, {
      conversations: [convCreate("c1")],
      cursorOverride: cursorAfterFirst,
    });
    expect(second.res.status).toBe(200);
    // create-only conflict since conversation c1 exists — proves fresh processing, not replay
    const rejected = jb<{ rejected: { id: string; reason: string }[] }>()(second.json).rejected;
    expect(rejected.some((r) => r.id === "c1" && r.reason === "conflict")).toBe(true);
  });

  it("c) gates precede replay: wrong epoch → 409 epoch; stale cursor → 409 cursor", async () => {
    const h = createTestHarness();
    const login = await h.loginNative();
    await pushAs(h, login.accessToken, login.userId, { conversations: [convCreate("c1")] });
    const cursorNow = latestCursor(h, login.userId);
    const badEpoch = await pushAs(h, login.accessToken, login.userId, {
      conversations: [convCreate("c1")],
      epochOverride: "wrong-epoch",
    });
    expect(badEpoch.res.status).toBe(409);
    expect(jb<{ error: { code: string } }>()(badEpoch.json).error.code).toBe("sync_epoch_mismatch");
    const staleCursor = await pushAs(h, login.accessToken, login.userId, {
      conversations: [convCreate("c1")],
      cursorOverride: cursorNow + 5,
    });
    expect(staleCursor.res.status).toBe(409);
    expect(jb<{ error: { code: string } }>()(staleCursor.json).error.code).toBe("sync_cursor_stale");
  });
});
