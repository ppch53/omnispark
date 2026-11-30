import {
  ALLOWED_DOCUMENT_MIMES,
  ALLOWED_IMAGE_MIMES,
  AttachmentPresignRequestSchema,
  type AttachmentKind,
} from "@omnispark/shared";

const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const IMAGE_MIME_SET = new Set<string>(ALLOWED_IMAGE_MIMES);
const DOC_MIME_SET = new Set<string>(ALLOWED_DOCUMENT_MIMES);

export interface ValidatedLocalFile {
  file: File;
  kind: AttachmentKind;
  mimeType: string;
  filename: string;
  sizeBytes: number;
}

/**
 * Infers normalized MIME type for `.md` / `.txt` files when browsers report empty or generic MIME,
 * while strictly blocking forbidden types like `image/svg+xml` or `text/html`.
 */
export function resolveAllowedAttachmentFile(file: File):
  | { ok: true; value: ValidatedLocalFile }
  | { ok: false; error: string } {
  let mimeType = file.type.trim().toLowerCase();
  const lowerName = file.name.toLowerCase();

  if (!mimeType || mimeType === "application/octet-stream") {
    if (lowerName.endsWith(".md") || lowerName.endsWith(".markdown")) {
      mimeType = "text/markdown";
    } else if (lowerName.endsWith(".txt")) {
      mimeType = "text/plain";
    } else if (lowerName.endsWith(".pdf")) {
      mimeType = "application/pdf";
    } else if (lowerName.endsWith(".docx")) {
      mimeType =
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    }
  }

  if (mimeType === "image/svg+xml" || lowerName.endsWith(".svg")) {
    return { ok: false, error: "安全策略禁止上传 SVG 矢量图，请使用 PNG / JPEG / WebP / GIF" };
  }
  if (mimeType === "text/html" || lowerName.endsWith(".html") || lowerName.endsWith(".htm")) {
    return { ok: false, error: "安全策略禁止上传 HTML 文件，仅支持 PDF / DOCX / TXT / MD" };
  }
  if (file.size <= 0) {
    return { ok: false, error: "无法上传空文件" };
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: "单个附件大小不能超过 15 MB" };
  }

  let kind: AttachmentKind | null = null;
  if (IMAGE_MIME_SET.has(mimeType)) {
    kind = "image";
  } else if (DOC_MIME_SET.has(mimeType)) {
    kind = "document";
  }

  if (!kind) {
    return {
      ok: false,
      error: `不支持的文件格式（${mimeType || file.name}），仅支持 PNG/JPG/WebP/GIF 图片或 PDF/DOCX/TXT/MD 文档`,
    };
  }

  const filename = file.name.slice(0, 255) || (kind === "image" ? "pasted-image.png" : "document.txt");
  const check = AttachmentPresignRequestSchema.safeParse({
    kind,
    filename,
    mimeType,
    sizeBytes: file.size,
  });
  if (!check.success) {
    return {
      ok: false,
      error: check.error.issues[0]?.message ?? "附件预检未通过",
    };
  }

  return {
    ok: true,
    value: {
      file,
      kind,
      mimeType,
      filename,
      sizeBytes: file.size,
    },
  };
}

export async function computeSha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Optional client-side image compression for oversized screenshots (> 1.5 MiB) while preserving GIFs.
 */
export async function maybeCompressImage(
  file: File,
): Promise<{ blob: Blob; mimeType: string; width?: number; height?: number }> {
  if (
    typeof document === "undefined" ||
    file.type === "image/gif" ||
    typeof createImageBitmap !== "function"
  ) {
    return { blob: file, mimeType: file.type || "image/png" };
  }
  try {
    const bitmap = await createImageBitmap(file);
    const maxEdge = 2048;
    let { width, height } = bitmap;
    if (file.size < 1.5 * 1024 * 1024 && width <= maxEdge && height <= maxEdge) {
      bitmap.close();
      return { blob: file, mimeType: file.type, width, height };
    }
    if (width > maxEdge || height > maxEdge) {
      const ratio = Math.min(maxEdge / width, maxEdge / height);
      width = Math.max(1, Math.round(width * ratio));
      height = Math.max(1, Math.round(height * ratio));
    }
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      return { blob: file, mimeType: file.type, width, height };
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const targetMime = file.type === "image/png" ? "image/webp" : file.type;
    const compressed = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, targetMime, 0.86),
    );
    if (compressed && compressed.size < file.size) {
      return { blob: compressed, mimeType: targetMime, width, height };
    }
    return { blob: file, mimeType: file.type, width, height };
  } catch {
    return { blob: file, mimeType: file.type || "image/png" };
  }
}
