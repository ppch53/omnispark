// Plain-JS extraction worker (DOCX/PDF/TXT/MD). Communicates via parentPort messages:
// in:  { mime, bytes: ArrayBuffer }   out: { ok: true, text } | { ok: false, error }
import { parentPort } from "node:worker_threads";

const MAX_OUTPUT_CHARS = 120_000;
const MAX_DOCX_INFLATED = 30 * 1024 * 1024;

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

async function extractDocx(bytes) {
  const { unzipSync } = await import("fflate");
  const files = unzipSync(new Uint8Array(bytes), {
    filter: (file) => file.name === "word/document.xml" && file.originalSize <= MAX_DOCX_INFLATED,
  });
  const xmlBytes = files["word/document.xml"];
  if (!xmlBytes) throw new Error("docx_document_missing_or_too_large");
  const documentXml = new TextDecoder().decode(xmlBytes);
  let text = documentXml
    .replace(/<w:br\s*\/>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<w:tab\/>/g, "\t")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text);
}

async function extractPdf(bytes) {
  const { extractText, getDocumentProxy } = await import("unpdf");
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const out = await extractText(doc, { mergePages: true });
    return out.text;
  } finally {
    await doc.destroy?.().catch(() => {});
  }
}

async function extract(mime, bytes) {
  if (mime === "text/plain" || mime === "text/markdown") {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  if (mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    return extractDocx(bytes);
  }
  if (mime === "application/pdf") {
    return extractPdf(bytes);
  }
  throw new Error("unsupported_mime");
}

parentPort.on("message", async (msg) => {
  try {
    const text = await extract(msg.mime, Buffer.from(msg.bytes));
    parentPort.postMessage({ ok: true, text: text.slice(0, MAX_OUTPUT_CHARS) });
  } catch (e) {
    parentPort.postMessage({ ok: false, error: String((e && e.message) || e) });
  }
});
