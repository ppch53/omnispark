import { describe, expect, it } from "vitest";
import { createTestHarness } from "./harness.js";

describe("housekeeping", () => {
  it("purges expired/consumed auth rows and keeps live ones", async () => {
    const h = createTestHarness();
    const sess = await h.loginNative();
    const now = h.clock.now();
    const deviceId = sess.deviceId;

    // access tokens: expired + live
    h.db.prepare("INSERT INTO access_tokens (token_hash, device_id, expires_at) VALUES ('at_expired', ?, ?)").run(deviceId, now - 1);
    h.db.prepare("INSERT INTO access_tokens (token_hash, device_id, expires_at) VALUES ('at_live', ?, ?)").run(deviceId, now + 100_000);

    // refresh tokens: expired + live
    h.db.prepare("INSERT INTO refresh_tokens (token_hash, device_id, status, created_at, expires_at) VALUES ('rt_expired', ?, 'active', ?, ?)").run(deviceId, now - 1000, now - 1);
    h.db.prepare("INSERT INTO refresh_tokens (token_hash, device_id, status, created_at, expires_at) VALUES ('rt_live', ?, 'active', ?, ?)").run(deviceId, now - 1000, now + 100_000);

    // ws tickets: consumed, expired, live
    h.db.prepare("INSERT INTO ws_tickets (ticket_hash, device_id, expires_at, consumed_at) VALUES ('wt_used', ?, ?, ?)").run(deviceId, now + 100_000, now - 500);
    h.db.prepare("INSERT INTO ws_tickets (ticket_hash, device_id, expires_at) VALUES ('wt_expired', ?, ?)").run(deviceId, now - 1);
    h.db.prepare("INSERT INTO ws_tickets (ticket_hash, device_id, expires_at) VALUES ('wt_live', ?, ?)").run(deviceId, now + 100_000);

    // oauth exchange codes: consumed + live
    h.db.prepare("INSERT INTO oauth_exchange_codes (code_hash, user_id, platform, client_code_challenge, created_at, expires_at, consumed_at) VALUES ('xc_used', ?, 'android', 'cc', ?, ?, ?)")
      .run(sess.userId, now - 1000, now + 100_000, now - 500);
    h.db.prepare("INSERT INTO oauth_exchange_codes (code_hash, user_id, platform, client_code_challenge, created_at, expires_at) VALUES ('xc_live', ?, 'android', 'cc', ?, ?)")
      .run(sess.userId, now - 1000, now + 100_000);

    // device pairings: expired past grace + live
    h.db.prepare("INSERT INTO device_pairings (id, device_code_hash, user_code, device_name, platform, status, created_at, expires_at) VALUES ('dp_old', 'dch1', 'AAAAAA', 'x', 'android', 'pending', ?, ?)")
      .run(now - 7200_000, now - 3600_001);
    h.db.prepare("INSERT INTO device_pairings (id, device_code_hash, user_code, device_name, platform, status, created_at, expires_at) VALUES ('dp_live', 'dch2', 'BBBBBB', 'x', 'android', 'pending', ?, ?)")
      .run(now - 1000, now + 100_000);

    const result = await h.serverApp.jobs.housekeeping();

    const count = (sql: string) => (h.db.prepare(sql).get() as { c: number }).c;
    expect(count("SELECT count(*) c FROM access_tokens WHERE token_hash = 'at_expired'")).toBe(0);
    expect(count("SELECT count(*) c FROM access_tokens WHERE token_hash = 'at_live'")).toBe(1);
    expect(count("SELECT count(*) c FROM refresh_tokens WHERE token_hash = 'rt_expired'")).toBe(0);
    expect(count("SELECT count(*) c FROM refresh_tokens WHERE token_hash = 'rt_live'")).toBe(1);
    expect(count("SELECT count(*) c FROM ws_tickets WHERE ticket_hash IN ('wt_used','wt_expired')")).toBe(0);
    expect(count("SELECT count(*) c FROM ws_tickets WHERE ticket_hash = 'wt_live'")).toBe(1);
    expect(count("SELECT count(*) c FROM oauth_exchange_codes WHERE code_hash = 'xc_used'")).toBe(0);
    expect(count("SELECT count(*) c FROM oauth_exchange_codes WHERE code_hash = 'xc_live'")).toBe(1);
    expect(count("SELECT count(*) c FROM device_pairings WHERE id = 'dp_old'")).toBe(0);
    expect(count("SELECT count(*) c FROM device_pairings WHERE id = 'dp_live'")).toBe(1);
    expect(result.purged.access_tokens).toBeGreaterThanOrEqual(1);
    expect(result.purged.ws_tickets).toBe(2);
  });
});
