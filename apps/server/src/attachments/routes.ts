import { Hono } from "hono";
import {
  AttachmentPresignRequestSchema,
  AttachmentCompleteRequestSchema,
} from "@omnispark/shared";
import type { AppDeps, AppVariables } from "../deps.js";
import { makeRequireAuth } from "../auth/middleware.js";
import { ApiException, invalidRequest } from "../lib/errors.js";
import { parseJson } from "../lib/validate.js";
import { enforceRateLimit } from "../lib/ratelimit.js";
import { immediate } from "../db/database.js";
import { randomId } from "../lib/crypto.js";
import { toAttachmentView, type AttachmentRow } from "../sync/serialize.js";
import { sha256Hex, verifyMagic, sniffImageSize, docxHasRequiredEntries } from "./verify.js";
import { ObjectTooLargeError, PreconditionFailedError } from "../storage/object-store.js";
import { enqueueAttachmentDeletion } from "./outbox.js";
import { checkAttachmentAccess } from "./access.js";
import { hashToken, timingSafeEqualStr } from "../lib/crypto.js";
import { sessionState } from "../auth/tokens.js";
import { ConcurrencyGate } from "../lib/concurrency.js";

const MAX_BYTES = 15 * 1024 * 1024;
const PRESIGN_EXPIRES_SEC = 300;
const MAX_PENDING_PER_USER = 20;

function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[\/\\\x00-\x1f\x7f]/g, "_").slice(0, 255);
  return cleaned.length > 0 ? cleaned : "file";
}

function getAttachment(deps: AppDeps, id: string): AttachmentRow | undefined {
  return deps.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as AttachmentRow | undefined;
}

function requireStore(deps: AppDeps): NonNullable<AppDeps["objectStore"]> {
  if (!deps.objectStore) throw new ApiException(503, "storage_unavailable");
  return deps.objectStore;
}

function contentDisposition(filename: string): string {
  const encoded = encodeURIComponent(filename).replace(/'/g, "%27");
  return `attachment; filename*=UTF-8''${encoded}`;
}

const VERIFY_LEASE_MS = 120_000;

interface VerifiedBytes {
  ok: true;
  sha: string;
  extractedText: string | null;
  width: number | null;
  height: number | null;
}

async function verifyAttachmentBytes(
  deps: AppDeps,
  row: AttachmentRow,
  bytes: Uint8Array,
  expectedSha: string | null,
  fallbackDims: { width?: number; height?: number } = {},
): Promise<VerifiedBytes | { ok: false; reason: string }> {
  if (bytes.length !== row.declared_size) return { ok: false, reason: "size_mismatch" };
  if (bytes.length > MAX_BYTES) return { ok: false, reason: "too_large" };
  const actualSha = sha256Hex(bytes);
  if (expectedSha && expectedSha.toLowerCase() !== actualSha) return { ok: false, reason: "sha256_mismatch" };
  if (!verifyMagic(row.mime_type, bytes)) return { ok: false, reason: "magic_mismatch" };
  if (
    row.mime_type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" &&
    !docxHasRequiredEntries(bytes)
  ) {
    return { ok: false, reason: "magic_mismatch" };
  }
  let extractedText: string | null = null;
  let width: number | null = null;
  let height: number | null = null;
  if (row.kind === "document") {
    try {
      extractedText = await deps.extractor.extract({ mime: row.mime_type, bytes });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "extraction_failed";
      return { ok: false, reason: msg === "extraction_timeout" ? "extraction_timeout" : "extraction_failed" };
    }
  } else {
    const sniffed = sniffImageSize(row.mime_type, bytes);
    width = sniffed?.width ?? fallbackDims.width ?? null;
    height = sniffed?.height ?? fallbackDims.height ?? null;
  }
  return { ok: true, sha: actualSha, extractedText, width, height };
}

export function createAttachmentRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();
  const contentGate = new ConcurrencyGate({ perKey: 3, global: 8 });

  app.post("/presign", requireAuth, async (c) => {
    const store = requireStore(deps);
    const userId = c.var.auth.user.id;
    enforceRateLimit(deps, "presign", userId, { limit: 30, windowMs: 60_000 });
    const body = await parseJson(c, AttachmentPresignRequestSchema);
    const now = deps.clock.now();
    const pending = deps.db
      .prepare("SELECT COUNT(*) AS n FROM attachments WHERE user_id = ? AND status = 'pending'")
      .get(userId) as { n: number };
    if (pending.n >= MAX_PENDING_PER_USER) {
      throw new ApiException(429, "rate_limited", { retryAfterSec: 60 });
    }
    const id = randomId();
    const stagingKey = `users/${userId}/uploads/${id}`;
    const filename = sanitizeFilename(body.filename);
    deps.db
      .prepare(
        `INSERT INTO attachments (id, user_id, kind, status, filename, mime_type, declared_size, sha256, staging_key, created_at)
         VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, body.kind, filename, body.mimeType, body.sizeBytes, body.sha256 ?? null, stagingKey, now);
    const signed = await store.presignPut(stagingKey, {
      contentType: body.mimeType,
      contentLength: body.sizeBytes,
      expiresInSec: PRESIGN_EXPIRES_SEC,
    });
    return c.json(
      {
        attachmentId: id,
        stagingKey,
        uploadUrl: signed.url,
        requiredHeaders: { "Content-Type": body.mimeType },
        expiresAt: now + PRESIGN_EXPIRES_SEC * 1000,
      },
      201,
    );
  });

  app.post("/:id/complete", requireAuth, async (c) => {
    const store = requireStore(deps);
    const userId = c.var.auth.user.id;
    const id = c.req.param("id");
    const now = deps.clock.now();
    // body is optional (all fields optional); treat empty/missing body as {}
    let body: { sha256?: string; width?: number; height?: number } = {};
    const rawText = await c.req.text().catch(() => "");
    if (rawText.trim() !== "") {
      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch {
        throw new ApiException(400, "invalid_request");
      }
      const parsed = AttachmentCompleteRequestSchema.safeParse(json);
      if (!parsed.success) throw invalidRequest(parsed.error);
      body = parsed.data;
    }

    // digest binding: a presign-declared sha256 binds all retries
    const preRow = getAttachment(deps, id);
    if (preRow && preRow.user_id === userId && preRow.sha256 && body.sha256 && preRow.sha256.toLowerCase() !== body.sha256.toLowerCase()) {
      throw new ApiException(400, "invalid_request", { details: { reason: "sha256_declared_mismatch" } });
    }

    // atomic claim pending → verifying with a lease + claim token
    const claimToken = randomId();
    const expectedShaBind = preRow?.sha256 ?? body.sha256 ?? null;
    const claimed = immediate(deps.db, () => {
      const row = getAttachment(deps, id);
      if (!row || row.user_id !== userId) return { outcome: "not_found" as const };
      if (row.status === "ready") return { outcome: "already_ready" as const, row };
      if (row.status !== "pending" && row.status !== "verifying") return { outcome: "not_found" as const };
      const r = deps.db
        .prepare(
          `UPDATE attachments SET status = 'verifying', verifying_at = ?, verify_claim = ?, sha256 = COALESCE(sha256, ?)
           WHERE id = ? AND user_id = ? AND (status = 'pending' OR (status = 'verifying' AND verifying_at <= ?))`,
        )
        .run(now, claimToken, expectedShaBind, id, userId, now - VERIFY_LEASE_MS);
      if (r.changes === 0) return { outcome: "conflict" as const };
      return { outcome: "claimed" as const, row: getAttachment(deps, id)! };
    });
    if (claimed.outcome === "not_found") throw new ApiException(404, "not_found");
    const receipt = (readyRow: AttachmentRow): Response => {
      const access = checkAttachmentAccess(deps.db, readyRow, userId, deps.clock.now(), { requireReady: true });
      if (!access.ok) {
        if (access.reason === "expired") throw new ApiException(410, "selection_expired");
        throw new ApiException(404, "not_found");
      }
      return c.json({ attachment: toAttachmentView(readyRow) });
    };
    if (claimed.outcome === "already_ready") {
      return receipt(claimed.row!);
    }
    if (claimed.outcome === "conflict") throw new ApiException(409, "attachment_not_pending");
    const row = claimed.row!;

    const fail = (reason: string): never => {
      const t = deps.clock.now();
      const outcome = immediate(deps.db, () => enqueueAttachmentDeletion(deps.db, id, t, { claim: claimToken }));
      if (outcome === "skipped") {
        // this attempt lost its claim — a newer attempt owns the row; delete nothing
        throw new ApiException(409, "attachment_not_pending");
      }
      throw new ApiException(422, "attachment_invalid", { details: { reason } });
    };
    const revertToPending = (): void => {
      deps.db
        .prepare(
          "UPDATE attachments SET status = 'pending', verifying_at = NULL, verify_claim = NULL WHERE id = ? AND status = 'verifying' AND verify_claim = ?",
        )
        .run(id, claimToken);
    };

    // recovery-first: the immutable final object (frozen by an interrupted attempt) is
    // authoritative — only when it is absent do we fall back to re-verifying staging
    const finalKey = `users/${userId}/attachments/${id}`;
    let bytes: Uint8Array;
    let sourceIsStaging = false;
    let finalObj: { bytes: Uint8Array; etag: string | null } | null;
    try {
      finalObj = await store.getObject(finalKey, { maxBytes: MAX_BYTES });
    } catch (e) {
      if (e instanceof ObjectTooLargeError) return fail("too_large");
      revertToPending();
      throw e;
    }
    if (finalObj) {
      bytes = finalObj.bytes;
    } else {
      let stagingObj: { bytes: Uint8Array; etag: string | null } | null;
      try {
        stagingObj = await store.getObject(row.staging_key, { maxBytes: MAX_BYTES });
      } catch (e) {
        if (e instanceof ObjectTooLargeError) return fail("too_large");
        revertToPending();
        throw e;
      }
      if (!stagingObj) {
        revertToPending();
        throw new ApiException(409, "upload_missing");
      }
      bytes = stagingObj.bytes;
      sourceIsStaging = true;
    }

    const verified = await verifyAttachmentBytes(deps, row, bytes, row.sha256, body);
    if (!verified.ok) return fail(verified.reason);

    // freeze: upload the VERIFIED in-memory bytes to the immutable final key
    let committedBytes = bytes;
    let committed: VerifiedBytes = verified;
    if (sourceIsStaging) {
      // bind the verified digest under the claim before writing anything immutable
      const bind = deps.db
        .prepare("UPDATE attachments SET sha256 = ? WHERE id = ? AND status = 'verifying' AND verify_claim = ?")
        .run(verified.sha, id, claimToken);
      if (bind.changes === 0) throw new ApiException(409, "attachment_not_pending");
      try {
        await store.putObject(finalKey, bytes, {
          contentType: row.mime_type,
          contentDisposition: row.kind === "document" ? contentDisposition(row.filename) : undefined,
          ifNoneMatch: "*",
        });
      } catch (e) {
        if (e instanceof PreconditionFailedError) {
          // final object already exists: it is immutable and authoritative — verify against
          // the digest bound above (NOT the stale in-memory row value) and commit THOSE bytes
          let existing: { bytes: Uint8Array; etag: string | null } | null;
          try {
            existing = await store.getObject(finalKey, { maxBytes: MAX_BYTES });
          } catch (e2) {
            revertToPending();
            throw e2;
          }
          if (!existing) {
            revertToPending();
            throw new ApiException(500, "internal");
          }
          const recheck = await verifyAttachmentBytes(deps, row, existing.bytes, verified.sha, body);
          if (!recheck.ok) return fail(recheck.reason);
          committedBytes = existing.bytes;
          committed = recheck;
        } else {
          revertToPending();
          throw e;
        }
      }
    }

    // commit, conditional on the claim token — the row must never go deleted → ready
    const readyAt = deps.clock.now();
    const commit = immediate(deps.db, () => {
      const r = deps.db
        .prepare(
          `UPDATE attachments SET status = 'ready', r2_key = ?, size_bytes = ?, sha256 = ?, extracted_text = ?,
             width = ?, height = ?, ready_at = ?, verify_claim = NULL
           WHERE id = ? AND status = 'verifying' AND verify_claim = ?`,
        )
        .run(finalKey, committedBytes.length, committed.sha, committed.extractedText, committed.width, committed.height, readyAt, id, claimToken);
      return r.changes;
    });
    if (commit === 0) {
      const probe = immediate(deps.db, () => {
        const cur = getAttachment(deps, id);
        if (cur?.status === "deleted") {
          // cleanup raced us: the object we just wrote must not leak
          const t = deps.clock.now();
          const insert = deps.db.prepare(
            "INSERT INTO r2_delete_outbox (object_key, attachment_id, enqueued_at, next_attempt_at) VALUES (?, ?, ?, ?)",
          );
          insert.run(finalKey, id, t, t);
          insert.run(row.staging_key, id, t, t);
        }
        return cur;
      });
      if (probe?.status === "ready") {
        return receipt(probe);
      }
      if (probe?.status === "deleted") {
        throw new ApiException(404, "not_found");
      }
      throw new ApiException(409, "attachment_not_pending");
    }

    // delete staging only after a successful commit — it may linger even when the bytes
    // were recovered from the final object; deleting a missing key is a no-op.
    // attachment_id NULL because the row is NOT deleted
    try {
      await store.deleteObject(row.staging_key);
    } catch {
      const t = deps.clock.now();
      deps.db
        .prepare(
          "INSERT INTO r2_delete_outbox (object_key, attachment_id, enqueued_at, next_attempt_at) VALUES (?, NULL, ?, ?)",
        )
        .run(row.staging_key, t, t);
    }
    return receipt(getAttachment(deps, id)!);
  });

  app.get("/:id", requireAuth, (c) => {
    const row = getAttachment(deps, c.req.param("id"));
    const access = checkAttachmentAccess(deps.db, row, c.var.auth.user.id, deps.clock.now(), { requireReady: false });
    if (!access.ok) {
      if (access.reason === "expired") throw new ApiException(410, "selection_expired");
      throw new ApiException(404, "not_found");
    }
    return c.json({ attachment: toAttachmentView(row!) });
  });

  app.get("/:id/url", requireAuth, (c) => {
    requireStore(deps);
    const row = getAttachment(deps, c.req.param("id"));
    const userId = c.var.auth.user.id;
    const now = deps.clock.now();
    const access = checkAttachmentAccess(deps.db, row, userId, now, { requireReady: true });
    if (!access.ok) {
      if (access.reason === "expired") throw new ApiException(410, "selection_expired");
      throw new ApiException(404, "not_found");
    }
    const expiresAt = Math.min(now + PRESIGN_EXPIRES_SEC * 1000, access.capAt ?? Number.POSITIVE_INFINITY);
    const deviceId = c.var.auth.deviceId;
    const sig = hashToken(deps.config.jwtSecret, `attachment-content:v1:${row!.id}:${userId}:${deviceId}:${expiresAt}`);
    const url = `${deps.config.publicOrigin}/api/attachments/${row!.id}/content?d=${deviceId}&exp=${expiresAt}&sig=${sig}`;
    return c.json({ url, expiresAt });
  });

  // signed same-origin download; the signature + a live session are the auth (no requireAuth)
  app.get("/:id/content", async (c) => {
    const store = requireStore(deps);
    const id = c.req.param("id");
    const d = c.req.query("d") ?? "";
    const expRaw = c.req.query("exp") ?? "";
    const sig = c.req.query("sig") ?? "";
    const exp = /^\d{1,15}$/.test(expRaw) ? Number(expRaw) : NaN;
    if (!/^[A-Za-z0-9-]{1,64}$/.test(d) || !Number.isInteger(exp) || sig.length === 0 || sig.length > 128) {
      throw new ApiException(403, "forbidden");
    }
    const now = deps.clock.now();
    if (exp <= now) throw new ApiException(403, "forbidden");
    const row = getAttachment(deps, id);
    if (!row) throw new ApiException(404, "not_found");
    const expected = hashToken(deps.config.jwtSecret, `attachment-content:v1:${id}:${row.user_id}:${d}:${exp}`);
    if (!timingSafeEqualStr(expected, sig)) throw new ApiException(403, "forbidden");
    if (sessionState(deps.db, d, row.user_id) !== "active") throw new ApiException(401, "unauthorized");
    const access = checkAttachmentAccess(deps.db, row, row.user_id, now, { requireReady: true });
    if (!access.ok) {
      if (access.reason === "expired") throw new ApiException(410, "selection_expired");
      throw new ApiException(404, "not_found");
    }
    const release = contentGate.tryAcquire(row.user_id);
    if (!release) throw new ApiException(429, "too_many_concurrent_requests");
    let obj: { bytes: Uint8Array; etag: string | null } | null;
    try {
      obj = await store.getObject(row.r2_key!, { maxBytes: MAX_BYTES, signal: c.req.raw.signal });
    } finally {
      release();
    }
    if (!obj) throw new ApiException(404, "not_found");
    // the read may have been slow — re-validate everything before any byte is sent
    const t2 = deps.clock.now();
    if (exp <= t2) throw new ApiException(403, "forbidden");
    if (sessionState(deps.db, d, row.user_id) !== "active") throw new ApiException(401, "unauthorized");
    const cur = getAttachment(deps, id);
    if (!cur || cur.r2_key !== row.r2_key) throw new ApiException(404, "not_found");
    const accessNow = checkAttachmentAccess(deps.db, cur, row.user_id, t2, { requireReady: true });
    if (!accessNow.ok) {
      if (accessNow.reason === "expired") throw new ApiException(410, "selection_expired");
      throw new ApiException(404, "not_found");
    }
    const contentType =
      row.mime_type === "text/plain" || row.mime_type === "text/markdown"
        ? `${row.mime_type}; charset=utf-8`
        : row.mime_type;
    return new Response(new Uint8Array(obj.bytes), {
      status: 200,
      headers: {
        "content-type": contentType,
        "content-disposition": contentDisposition(row.filename),
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
        "content-security-policy": "default-src 'none'; sandbox",
        "content-length": String(obj.bytes.length),
      },
    });
  });

  return app;
}
