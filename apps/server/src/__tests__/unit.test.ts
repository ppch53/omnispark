import { describe, expect, it } from "vitest";
import { redact, createLogger } from "../lib/logger.js";
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  hashToken,
  pkceS256,
  randomSecret,
  sha256Hex,
  timingSafeEqualStr,
  b64url,
} from "../lib/crypto.js";
import { createRateLimiter } from "../lib/ratelimit.js";
import { FakeClock } from "../clock.js";
import { loadConfig } from "../config.js";
import { TEST_ENV } from "./harness.js";
import { serializeCookie, readCookie } from "../lib/http-security.js";

describe("logger redaction", () => {
  it("redacts api keys, bearer tokens, os-prefixed secrets, url userinfo and query", () => {
    const input =
      "key sk-test-LEAKCANARY123456 and AIzaSyD4iE2abcdefgh bearer Bearer abcdefgh token " +
      "osa_abcdefghijklmnopqrstuvwxyzabcdefgh url https://user:pw@example.com/path?q=secret&x=1 end";
    const out = redact(input);
    expect(out).not.toContain("sk-test-LEAKCANARY123456");
    expect(out).not.toContain("AIzaSyD4iE2abcdefgh");
    expect(out).not.toContain("Bearer abcdefgh");
    expect(out).not.toContain("osa_abcdefghij");
    expect(out).not.toContain("user:pw");
    expect(out).not.toContain("q=secret");
  });

  it("redacts sensitive header key values", () => {
    const out = redact('x-api-key: abcdef123456, authorization="xyz123456789" api_key=zxcvbnm123456');
    expect(out).not.toContain("abcdef123456");
    expect(out).not.toContain("xyz123456789");
    expect(out).not.toContain("zxcvbnm123456");
  });

  it("applies redaction to full log lines", () => {
    const lines: string[] = [];
    const logger = createLogger("debug", (l) => lines.push(l));
    logger.info("testing", { key: "sk-test-LEAK123456789" });
    expect(lines[0]).not.toContain("sk-test-LEAK123456789");
  });
});

describe("crypto helpers", () => {
  const key = Buffer.from("a".repeat(64), "hex");

  it("aes-gcm round trip with aad", () => {
    const enc = aesGcmEncrypt(key, new TextEncoder().encode("secret"), "provider:1");
    expect(enc.startsWith("v1.")).toBe(true);
    const dec = aesGcmDecrypt(key, enc, "provider:1");
    expect(new TextDecoder().decode(dec)).toBe("secret");
    expect(() => aesGcmDecrypt(key, enc, "provider:2")).toThrow();
  });

  it("randomSecret uses prefix and 256-bit entropy", () => {
    const s = randomSecret("osa_");
    expect(s.startsWith("osa_")).toBe(true);
    expect(s.length).toBe(4 + 43);
    expect(randomSecret("osa_")).not.toBe(s);
  });

  it("hashToken and sha256Hex are deterministic", () => {
    expect(hashToken("pepper", "v")).toBe(hashToken("pepper", "v"));
    expect(hashToken("pepper", "v")).not.toBe(hashToken("pepper2", "v"));
    expect(sha256Hex("x")).toHaveLength(64);
  });

  it("pkceS256 matches RFC 7636 example", () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(pkceS256(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });

  it("timingSafeEqualStr", () => {
    expect(timingSafeEqualStr("abc", "abc")).toBe(true);
    expect(timingSafeEqualStr("abc", "abd")).toBe(false);
    expect(timingSafeEqualStr("abc", "abcd")).toBe(false);
  });

  it("b64url has no padding or url-unsafe chars", () => {
    expect(b64url(Buffer.from([251, 255, 190]))).toBe("-_--");
  });
});

describe("rate limiter", () => {
  it("sliding window blocks after limit and recovers", () => {
    const clock = new FakeClock();
    const limiter = createRateLimiter(clock);
    for (let i = 0; i < 3; i++) {
      expect(limiter.hit("b", "k", { limit: 3, windowMs: 1000 }).ok).toBe(true);
    }
    const blocked = limiter.hit("b", "k", { limit: 3, windowMs: 1000 });
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    clock.advance(1001);
    expect(limiter.hit("b", "k", { limit: 3, windowMs: 1000 }).ok).toBe(true);
  });

  it("keys are independent", () => {
    const clock = new FakeClock();
    const limiter = createRateLimiter(clock);
    limiter.hit("b", "k1", { limit: 1, windowMs: 1000 });
    expect(limiter.hit("b", "k2", { limit: 1, windowMs: 1000 }).ok).toBe(true);
    expect(limiter.hit("b", "k1", { limit: 1, windowMs: 1000 }).ok).toBe(false);
  });
});

describe("config validation", () => {
  it("rejects placeholder secrets", () => {
    expect(() =>
      loadConfig({ ...TEST_ENV, JWT_SECRET: "replace_with_64_hex_chars_jwt_secret" }),
    ).toThrow(/placeholder|Invalid server configuration/);
    expect(() => loadConfig({ ...TEST_ENV, SERVER_ENCRYPTION_KEY: "replace_with_x" })).toThrow();
  });

  it("rejects short secrets and bad hex key", () => {
    expect(() => loadConfig({ ...TEST_ENV, JWT_SECRET: "short" })).toThrow();
    expect(() => loadConfig({ ...TEST_ENV, SERVER_ENCRYPTION_KEY: "zz" })).toThrow();
  });

  it("rejects partial r2 config", () => {
    expect(() => loadConfig({ ...TEST_ENV, R2_ACCOUNT_ID: "x" })).toThrow(/all-or-none/);
  });

  it("builds allowed origins with tauri defaults and extras", () => {
    const cfg = loadConfig({ ...TEST_ENV, ALLOWED_ORIGINS: "https://extra.test" });
    expect(cfg.allowedOrigins.has("https://app.test")).toBe(true);
    expect(cfg.allowedOrigins.has("tauri://localhost")).toBe(true);
    expect(cfg.allowedOrigins.has("http://tauri.localhost")).toBe(true);
    expect(cfg.allowedOrigins.has("https://extra.test")).toBe(true);
  });

  it("oauth providers enabled iff both id and secret set", () => {
    const cfg = loadConfig({ ...TEST_ENV, GOOGLE_CLIENT_SECRET: "" });
    expect(cfg.oauth.github).not.toBeNull();
    expect(cfg.oauth.google).toBeNull();
  });
});

describe("cookie helpers", () => {
  it("serializeCookie sets flags", () => {
    const c = serializeCookie("os_at", "v", { path: "/", maxAge: 900, httpOnly: true, sameSite: "Lax", secure: true });
    expect(c).toContain("HttpOnly");
    expect(c).toContain("SameSite=Lax");
    expect(c).toContain("Secure");
    expect(c).toContain("Max-Age=900");
  });
});
