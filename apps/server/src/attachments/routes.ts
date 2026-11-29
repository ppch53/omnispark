import { Hono } from "hono";
import {
  AttachmentPresignRequestSchema,
  AttachmentCompleteRequestSchema,
  type Attachment,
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

export function createAttachmentRoutes(deps: AppDeps): Hono<{ Variables: AppVariables }> {
  const requireAuth = makeRequireAuth(deps);
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireAuth);

  app.post("/presign", async (c) => {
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

  app.post("/:id/complete", async (c) => {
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

    // atomic claim pending → verifying
    const claimed = immediate(deps.db, () => {
      const row = getAttachment(deps, id);
      if (!row || row.user_id !== userId) return { outcome: "not_found" as const };
      if (row.status === "ready") return { outcome: "already_ready" as const, row };
      if (row.status === "verifying") return { outcome: "conflict" as const };
      if (row.status !== "pending") return { outcome: "not_found" as const };
      const r = deps.db
        .prepare("UPDATE attachments SET status = 'verifying', verifying_at = ? WHERE id = ? AND status = 'pending'")
        .run(now, id);
      if (r.changes === 0) return { outcome: "conflict" as const };
      return { outcome: "claimed" as const, row: getAttachment(deps, id)! };
    });
    if (claimed.outcome === "not_found") throw new ApiException(404, "not_found");
    if (claimed.outcome === "already_ready") {
      return c.json({ attachment: toAttachmentView(claimed.row!) });
    }
    if (claimed.outcome === "conflict") throw new ApiException(409, "attachment_not_pending");
    const row = claimed.row!;

    const fail = (reason: string): never => {
      const t = deps.clock.now();
      immediate(deps.db, () => {
        enqueueAttachmentDeletion(deps.db, id, t);
      });
      throw new ApiException(422, "attachment_invalid", { details: { reason } });
    };
    const revertToPending = (): void => {
      deps.db.prepare("UPDATE attachments SET status = 'pending', verifying_at = NULL WHERE id = ? AND status = 'verifying'").run(id);
    };

    // read staging bytes
    let obj: { bytes: Uint8Array; etag: string | null } | null;
    try {
      obj = await store.getObject(row.staging_key, { maxBytes: MAX_BYTES });
    } catch (e) {
      if (e instanceof ObjectTooLargeError) fail("too_large");
      revertToPending();
      throw e;
    }
    if (!obj) {
      // revert to pending so the client can retry the upload
      deps.db.prepare("UPDATE attachments SET status = 'pending', verifying_at = NULL WHERE id = ?").run(id);
      throw new ApiException(409, "upload_missing");
    }
    const bytes = obj.bytes;

    if (bytes.length !== row.declared_size) fail("size_mismatch");
    if (bytes.length > MAX_BYTES) fail("too_large");
    const expectedSha = body.sha256 ?? row.sha256;
    const actualSha = sha256Hex(bytes);
    if (expectedSha && expectedSha.toLowerCase() !== actualSha) fail("sha256_mismatch");
    if (!verifyMagic(row.mime_type, bytes)) fail("magic_mismatch");
    if (
      row.mime_type === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" &&
      !docxHasRequiredEntries(bytes)
    ) {
      fail("magic_mismatch");
    }

    let extractedText: string | null = null;
    let width: number | null = null;
    let height: number | null = null;
    if (row.kind === "document") {
      try {
        extractedText = await deps.extractor.extract({ mime: row.mime_type, bytes });
      } catch (e) {
        const msg = e instanceof Error ? e.message : "extraction_failed";
        fail(msg === "extraction_timeout" ? "extraction_timeout" : "extraction_failed");
      }
    } else {
      const sniffed = sniffImageSize(row.mime_type, bytes);
      width = sniffed?.width ?? body.width ?? null;
      height = sniffed?.height ?? body.height ?? null;
    }

    // freeze: upload the VERIFIED in-memory bytes to the immutable final key
    const r2Key = `users/${userId}/attachments/${id}`;
    try {
      await store.putObject(r2Key, bytes, {
        contentType: row.mime_type,
        contentDisposition: row.kind === "document" ? contentDisposition(row.filename) : undefined,
        ifNoneMatch: "*",
      });
    } catch (e) {
      revertToPending();
      if (e instanceof PreconditionFailedError) {
        throw new ApiException(500, "internal");
      }
      throw e;
    }
    await store.deleteObject(row.staging_key).catch(() => {});
    const readyAt = deps.clock.now();
    immediate(deps.db, () => {
      deps.db
        .prepare(
          `UPDATE attachments SET status = 'ready', r2_key = ?, size_bytes = ?, sha256 = ?, extracted_text = ?,
             width = ?, height = ?, ready_at = ? WHERE id = ?`,
        )
        .run(r2Key, bytes.length, actualSha, extractedText, width, height, readyAt, id);
    });
    const finalRow = getAttachment(deps, id)!;
    const view: Attachment = toAttachmentView(finalRow);
    return c.json({ attachment: view });
  });

  app.get("/:id", (c) => {
    const row = getAttachment(deps, c.req.param("id"));
    if (!row || row.user_id !== c.var.auth.user.id || row.status === "deleted") {
      throw new ApiException(404, "not_found");
    }
    return c.json({ attachment: toAttachmentView(row) });
  });

  app.get("/:id/url", async (c) => {
    const store = requireStore(deps);
    const row = getAttachment(deps, c.req.param("id"));
    if (!row || row.user_id !== c.var.auth.user.id || row.status !== "ready") {
      throw new ApiException(404, "not_found");
    }
    const now = deps.clock.now();
    const refs = deps.db
      .prepare(
        `SELECT c.type, c.expires_at, c.deleted_at FROM message_attachments ma
         JOIN messages m ON m.id = ma.message_id
         JOIN conversations c ON c.id = m.conversation_id
         WHERE ma.attachment_id = ?`,
      )
      .all(row.id) as { type: string; expires_at: number | null; deleted_at: number | null }[];
    if (refs.length > 0) {
      const alive = refs.some(
        (r) =>
          r.deleted_at == null &&
          !(r.type === "selection" && r.expires_at != null && r.expires_at <= now),
      );
      if (!alive) throw new ApiException(410, "selection_expired");
    }
    let expiresAt = now + PRESIGN_EXPIRES_SEC * 1000;
    const selectionExpiries = refs
      .filter((r) => r.type === "selection" && r.deleted_at == null && r.expires_at != null)
      .map((r) => r.expires_at!);
    if (selectionExpiries.length > 0) {
      expiresAt = Math.min(expiresAt, Math.min(...selectionExpiries));
    }
    const expiresInSec = Math.max(1, Math.floor((expiresAt - now) / 1000));
    const url = await store.presignGet(row.r2_key!, {
      expiresInSec,
      ...(row.kind === "document"
        ? {
            responseContentDisposition: contentDisposition(row.filename),
            responseContentType: row.mime_type,
          }
        : {}),
    });
    return c.json({ url, expiresAt });
  });

  return app;
}
