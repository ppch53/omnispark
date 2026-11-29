import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  createCipheriv,
  createDecipheriv,
  timingSafeEqual,
} from "node:crypto";

export function b64url(buf: Buffer | Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function randomSecret(prefix: string): string {
  return `${prefix}${b64url(randomBytes(32))}`;
}

export function randomId(): string {
  return randomUUID();
}

export function sha256Hex(data: string | Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hashToken(jwtSecret: string, value: string): string {
  return createHmac("sha256", jwtSecret).update(value).digest("hex");
}

export function hashAccessKey(pepper: string, key: string): string {
  return createHmac("sha256", pepper).update(key).digest("hex");
}

export function pkceS256(verifier: string): string {
  return b64url(createHash("sha256").update(verifier).digest());
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) {
    timingSafeEqual(ba, ba);
    return false;
  }
  return timingSafeEqual(ba, bb);
}

/** AES-256-GCM with random 12-byte IV; output `v1.` + b64url(iv|tag|ciphertext). */
export function aesGcmEncrypt(key: Buffer, plaintext: Uint8Array, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${b64url(Buffer.concat([iv, tag, ct]))}`;
}

export function aesGcmDecrypt(key: Buffer, stored: string, aad: string): Uint8Array {
  if (!stored.startsWith("v1.")) throw new Error("unsupported ciphertext format");
  const raw = Buffer.from(stored.slice(3), "base64url");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ct = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return new Uint8Array(Buffer.concat([decipher.update(ct), decipher.final()]));
}
