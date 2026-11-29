import { describe, expect, it } from "vitest";
import { createTestHarness } from "./harness.js";
import { DEVICE_CODE_TTL_MS } from "@omnispark/shared";

async function startPairing(h: ReturnType<typeof createTestHarness>) {
  const res = await h.request("POST", "/api/auth/device/start", {
    body: { deviceName: "tv-device", platform: "android" },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    deviceCode: string;
    userCode: string;
    expiresAt: number;
    pollIntervalMs: number;
  };
}

describe("device pairing", () => {
  it("happy path: start → preview → approve → poll with tokens", async () => {
    const h = createTestHarness();
    const pairing = await startPairing(h);
    expect(pairing.deviceCode).toMatch(/^osd_/);
    expect(pairing.userCode).toMatch(/^[A-Z2-9]{6}$/);
    expect(pairing.pollIntervalMs).toBe(5000);
    expect(pairing.expiresAt - h.clock.now()).toBe(DEVICE_CODE_TTL_MS);

    const admin = await h.loginNative();
    const preview = await h.request("POST", "/api/auth/device/preview", {
      body: { userCode: pairing.userCode },
      token: admin.accessToken,
    });
    expect(preview.status).toBe(200);
    const pv = (await preview.json()) as { deviceName: string; platform: string };
    expect(pv.deviceName).toBe("tv-device");
    expect(pv.platform).toBe("android");

    // preview does not change state
    const poll1 = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(((await poll1.json()) as { status: string }).status).toBe("pending");

    const decision = await h.request("POST", "/api/auth/device/decision", {
      body: { userCode: pairing.userCode, decision: "approve" },
      token: admin.accessToken,
    });
    expect(decision.status).toBe(200);
    expect(((await decision.json()) as { status: string }).status).toBe("approved");

    h.clock.advance(5000);
    const poll2 = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(poll2.status).toBe(200);
    const body = (await poll2.json()) as { status: string; auth: { accessToken: string; user: { email: string } } };
    expect(body.status).toBe("approved");
    expect(body.auth.accessToken).toMatch(/^osa_/);
    expect(body.auth.user.email).toBe("admin@test.dev");

    // second poll after consumption reports consumed
    h.clock.advance(5000);
    const poll3 = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(((await poll3.json()) as { status: string }).status).toBe("consumed");
  });

  it("concurrent polls after approval yield exactly one session", async () => {
    const h = createTestHarness();
    const pairing = await startPairing(h);
    const admin = await h.loginNative();
    await h.request("POST", "/api/auth/device/decision", {
      body: { userCode: pairing.userCode, decision: "approve" },
      token: admin.accessToken,
    });
    h.clock.advance(5000);
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        h.request("POST", "/api/auth/device/poll", { body: { deviceCode: pairing.deviceCode } }),
      ),
    );
    const bodies = (await Promise.all(results.map((r) => r.json()))) as { status: string }[];
    const approved = bodies.filter((b) => b.status === "approved");
    const consumed = bodies.filter((b) => b.status === "consumed");
    const ratelimited = results.filter((r) => r.status === 429);
    // poll rate limit may kick in for extra-fast polls; among non-429 exactly one approved
    expect(approved.length + ratelimited.length >= 1).toBe(true);
    expect(approved.length).toBe(1);
    expect(consumed.length + approved.length + ratelimited.length).toBe(4);
  });

  it("deny path", async () => {
    const h = createTestHarness();
    const pairing = await startPairing(h);
    const admin = await h.loginNative();
    const decision = await h.request("POST", "/api/auth/device/decision", {
      body: { userCode: pairing.userCode, decision: "deny" },
      token: admin.accessToken,
    });
    expect(((await decision.json()) as { status: string }).status).toBe("denied");
    const poll = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(((await poll.json()) as { status: string }).status).toBe("denied");
  });

  it("expiry after 5 minutes (fake clock)", async () => {
    const h = createTestHarness();
    const pairing = await startPairing(h);
    h.clock.advance(DEVICE_CODE_TTL_MS + 1);
    const poll = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(((await poll.json()) as { status: string }).status).toBe("expired");
  });

  it("poll too fast → 429 + Retry-After", async () => {
    const h = createTestHarness();
    const pairing = await startPairing(h);
    await h.request("POST", "/api/auth/device/poll", { body: { deviceCode: pairing.deviceCode } });
    const res = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBeTruthy();
    expect(((await res.json()) as { error: { retryAfterSec: number } }).error.retryAfterSec).toBeGreaterThan(0);
    // after the interval passes, polling works again
    h.clock.advance(5000);
    const ok = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: pairing.deviceCode },
    });
    expect(ok.status).toBe(200);
  });

  it("unknown device code → 404", async () => {
    const h = createTestHarness();
    const res = await h.request("POST", "/api/auth/device/poll", {
      body: { deviceCode: "osd_nonexistent00000000000000000000000000000000" },
    });
    expect(res.status).toBe(404);
  });

  it("preview requires auth and unknown code → 404", async () => {
    const h = createTestHarness();
    const unauth = await h.request("POST", "/api/auth/device/preview", { body: { userCode: "ABCDEF" } });
    expect(unauth.status).toBe(401);
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/auth/device/preview", {
      body: { userCode: "ABCDEF" },
      token: admin.accessToken,
    });
    expect(res.status).toBe(404);
  });

  it("start rejects web platform", async () => {
    const h = createTestHarness();
    const webRes = await h.request("POST", "/api/auth/device/start", {
      body: { deviceName: "x", platform: "web" },
    });
    expect(webRes.status).toBe(400);
  });

  it("start rate limits at 10/h/IP", async () => {
    const h = createTestHarness();
    for (let i = 0; i < 10; i++) await startPairing(h);
    const blocked = await h.request("POST", "/api/auth/device/start", {
      body: { deviceName: "x", platform: "android" },
    });
    expect(blocked.status).toBe(429);
  });

  it("preview/decision rate limits", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    for (let i = 0; i < 10; i++) {
      await h.request("POST", "/api/auth/device/preview", {
        body: { userCode: "ABCDEF" },
        token: admin.accessToken,
      });
    }
    const blocked = await h.request("POST", "/api/auth/device/preview", {
      body: { userCode: "ABCDEF" },
      token: admin.accessToken,
    });
    expect(blocked.status).toBe(429);

    for (let i = 0; i < 5; i++) {
      await h.request("POST", "/api/auth/device/decision", {
        body: { userCode: "ABCDEF", decision: "deny" },
        token: admin.accessToken,
      });
    }
    const blockedD = await h.request("POST", "/api/auth/device/decision", {
      body: { userCode: "ABCDEF", decision: "deny" },
      token: admin.accessToken,
    });
    expect(blockedD.status).toBe(429);
  });

  it("decision on unknown/pending-expired code → 404", async () => {
    const h = createTestHarness();
    const admin = await h.loginNative();
    const res = await h.request("POST", "/api/auth/device/decision", {
      body: { userCode: "ABCDEF", decision: "approve" },
      token: admin.accessToken,
    });
    expect(res.status).toBe(404);
  });
});
