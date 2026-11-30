import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestHarness, TEST_ENV } from "./harness.js";
import { MemoryObjectStore } from "../storage/memory.js";
import { loadConfig } from "../config.js";
import { processR2Outbox } from "../attachments/outbox-job.js";
import type { ObjectStore } from "../storage/object-store.js";

function jb<T>(): (v: unknown) => T {
  return (v) => v as T;
}

const PNG_1PX = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

describe("rejected upload enqueues staging object for deletion", () => {
  it("magic-mismatch 422 → outbox has staging key; processR2Outbox deletes it", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store });
    const login = await h.loginNative();
    const pdf = new TextEncoder().encode("%PDF-1.4 fake");
    const pre = await h.request("POST", "/api/attachments/presign", {
      body: { kind: "image", filename: "x.png", mimeType: "image/png", sizeBytes: pdf.length },
      token: login.accessToken,
    });
    const { attachmentId, stagingKey } = jb<{ attachmentId: string; stagingKey: string }>()(await pre.json());
    store.simulateUpload(stagingKey, pdf);
    const complete = await h.request("POST", `/api/attachments/${attachmentId}/complete`, {
      token: login.accessToken,
    });
    expect(complete.status).toBe(422);
    const rows = h.db.prepare("SELECT object_key FROM r2_delete_outbox").all() as { object_key: string }[];
    expect(rows.some((r) => r.object_key === stagingKey)).toBe(true);
    await processR2Outbox(h.deps);
    expect(store.hasObject(stagingKey)).toBe(false);
  });
});

describe("unexpected store failure after claim reverts row to pending", () => {
  it("putObject throwing → 500, row pending again, retry succeeds once store recovers", async () => {
    const store = new MemoryObjectStore();
    const h = createTestHarness({ objectStore: store });
    const login = await h.loginNative();
    const pre = await h.request("POST", "/api/attachments/presign", {
      body: { kind: "image", filename: "x.png", mimeType: "image/png", sizeBytes: PNG_1PX.length },
      token: login.accessToken,
    });
    const { attachmentId, stagingKey } = jb<{ attachmentId: string; stagingKey: string }>()(await pre.json());
    store.simulateUpload(stagingKey, PNG_1PX);

    // sabotage putObject once
    const base = h.deps.objectStore as ObjectStore;
    const origPut = base.putObject.bind(base);
    let broken = true;
    base.putObject = async (...args: Parameters<typeof origPut>) => {
      if (broken) throw new Error("simulated r2 outage");
      return origPut(...args);
    };

    const first = await h.request("POST", `/api/attachments/${attachmentId}/complete`, {
      token: login.accessToken,
    });
    expect(first.status).toBe(500);
    const row = h.db.prepare("SELECT status, verifying_at FROM attachments WHERE id = ?").get(attachmentId) as {
      status: string;
      verifying_at: number | null;
    };
    expect(row.status).toBe("pending");
    expect(row.verifying_at).toBeNull();

    // store recovers → retry succeeds
    broken = false;
    const second = await h.request("POST", `/api/attachments/${attachmentId}/complete`, {
      token: login.accessToken,
    });
    expect(second.status).toBe(200);
    expect(jb<{ attachment: { status: string } }>()(await second.json()).attachment.status).toBe("ready");
  });
});

describe("R2 all-or-none applies to credentials only", () => {
  it("bucket name set with empty credentials → r2 null, no crash", () => {
    const config = loadConfig({
      ...TEST_ENV,
      R2_ACCOUNT_ID: "",
      R2_ACCESS_KEY_ID: "",
      R2_SECRET_ACCESS_KEY: "",
      R2_BUCKET_NAME: "omnispark-vault",
    });
    expect(config.r2).toBeNull();
  });
  it("bucket defaults when unset; partial credentials still crash", () => {
    const config = loadConfig({ ...TEST_ENV, R2_BUCKET_NAME: undefined as never as string });
    expect(config.r2).toBeNull();
    expect(() =>
      loadConfig({ ...TEST_ENV, R2_ACCESS_KEY_ID: "some-key", R2_ACCOUNT_ID: "", R2_SECRET_ACCESS_KEY: "" }),
    ).toThrow(/all-or-none/);
    // full credentials → configured with default bucket
    const full = loadConfig({
      ...TEST_ENV,
      R2_ACCOUNT_ID: "acc",
      R2_ACCESS_KEY_ID: "akid",
      R2_SECRET_ACCESS_KEY: "secret",
    });
    expect(full.r2).not.toBeNull();
    expect(full.r2!.bucketName).toBe("omnispark-vault");
  });
});

describe("malformed percent-encoding", () => {
  it("/%E0%A4%A → 400 invalid_request JSON, not 500", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omnispark-web-dist-"));
    writeFileSync(join(dir, "index.html"), "<html></html>");
    mkdirSync(join(dir, "assets"));
    const h = createTestHarness({ env: { WEB_DIST_DIR: dir } });
    const res = await h.request("GET", "/%E0%A4%A", {});
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(jb<{ error: { code: string } }>()(await res.json()).error.code).toBe("invalid_request");
  });
});
