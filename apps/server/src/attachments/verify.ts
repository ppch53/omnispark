import { createHash } from "node:crypto";

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  if (bytes.length < sig.length) return false;
  return sig.every((b, i) => bytes[i] === b);
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

export function verifyMagic(mime: string, bytes: Uint8Array): boolean {
  switch (mime) {
    case "image/png":
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "image/gif":
      return asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a");
    case "image/webp":
      return asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP");
    case "application/pdf":
      return asciiAt(bytes, 0, "%PDF-");
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document": {
      if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return false;
      return true; // zip entry check happens during extraction (document.xml must exist)
    }
    case "text/plain":
    case "text/markdown": {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return false;
      }
      return !bytes.includes(0);
    }
    default:
      return false;
  }
}

export function sniffImageSize(mime: string, bytes: Uint8Array): { width: number; height: number } | null {
  try {
    if (mime === "image/png" && bytes.length >= 24) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (mime === "image/gif" && bytes.length >= 10) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return { width: dv.getUint16(6, true), height: dv.getUint16(8, true) };
    }
    if (mime === "image/webp" && bytes.length >= 30) {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const fourcc = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
      if (fourcc === "VP8X") {
        const w = 1 + bytes[24]! + (bytes[25]! << 8) + (bytes[26]! << 16);
        const h = 1 + bytes[27]! + (bytes[28]! << 8) + (bytes[29]! << 16);
        return { width: w, height: h };
      }
      if (fourcc === "VP8 " && bytes.length >= 30) {
        return { width: dv.getUint16(26, true) & 0x3fff, height: dv.getUint16(28, true) & 0x3fff };
      }
      if (fourcc === "VP8L" && bytes.length >= 25) {
        const b0 = bytes[21]!, b1 = bytes[22]!, b2 = bytes[23]!, b3 = bytes[24]!;
        const w = 1 + (((b1 & 0x3f) << 8) | b0);
        const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
        return { width: w, height: h };
      }
      return null;
    }
    if (mime === "image/jpeg") {
      // scan SOF markers
      let i = 2;
      while (i + 9 < bytes.length) {
        if (bytes[i] !== 0xff) return null;
        const marker = bytes[i + 1]!;
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          return { width: dv.getUint16(i + 7), height: dv.getUint16(i + 5) };
        }
        const len = (bytes[i + 2]! << 8) | bytes[i + 3]!;
        if (len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** DOCX zip must contain [Content_Types].xml and word/document.xml entries. */
export function docxHasRequiredEntries(bytes: Uint8Array): boolean {
  // minimal scan of the zip central directory for the required names
  const text = Buffer.from(bytes).toString("latin1");
  return text.includes("[Content_Types].xml") && text.includes("word/document.xml");
}
