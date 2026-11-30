// Production bundle + same-origin HTTP/WS, with no route interception or fake backend.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
const origin = process.env.M2_ORIGIN,
  key = process.env.M2_ADMIN_KEY;
if (!origin || !key)
  throw new Error("M2_ORIGIN/M2_ADMIN_KEY required (disposable server only)");
const evidence = resolve(
  process.env.M2_EVIDENCE_DIR || "/tmp/omnispark-m2-evidence",
);
mkdirSync(evidence, { recursive: true });
const browser = await chromium.launch({
  executablePath: process.env.M2_CHROMIUM || "/usr/bin/chromium",
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const context = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
});
const page = await context.newPage();
const responses = [],
  bodies = [],
  errors = [],
  results = [];
page.on("response", (r) => {
  const u = new URL(r.url());
  if (u.origin === origin && u.pathname.startsWith("/api"))
    responses.push({
      path: u.pathname,
      status: r.status(),
      ...(u.pathname === "/api/sync/pull"
        ? { mode: u.searchParams.get("mode") }
        : {}),
    });
});
page.on("request", (r) => {
  if (
    r.url().startsWith(origin + "/api/providers") &&
    ["POST", "PUT"].includes(r.method())
  )
    bodies.push(r.postDataJSON());
});
page.on("pageerror", (e) => errors.push(e.message));
page.setDefaultTimeout(10000);
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, status: "PASS" });
  } catch (e) {
    results.push({ name, status: "FAIL", message: e.message.slice(0, 350) });
    await page
      .screenshot({
        path: resolve(evidence, `failure-${results.length}.png`),
        mask: [
          page.locator('input[type="password"]'),
          page.getByTestId("access-key-once-modal"),
        ],
      })
      .catch(() => {});
  }
}
async function until(fn) {
  const end = Date.now() + 10000;
  while (!fn()) {
    if (Date.now() > end) throw new Error("Condition timeout");
    await new Promise((r) => setTimeout(r, 50));
  }
}
async function api(method, path, body) {
  return page.evaluate(
    async ({ method, path, body }) => {
      const csrf = document.cookie
        .split("; ")
        .find((c) => c.startsWith("os_csrf="))
        ?.split("=")[1];
      const r = await fetch(path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(csrf ? { "X-CSRF-Token": csrf } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    },
    { method, path, body },
  );
}
async function login(p, k) {
  await p.goto(origin);
  await p.locator("#auth-tab-key").click();
  await p.locator("#auth-access-key-input").fill(k);
  await p.locator("#btn-access-key-submit").click();
  await p.locator("#btn-open-settings").waitFor();
}
async function settings(tab) {
  if (!(await page.locator("#btn-close-settings").isVisible()))
    await page.locator("#btn-open-settings").click();
  if (tab) await page.getByRole("button", { name: tab, exact: true }).click();
}
async function noAccessCookie() {
  await context.clearCookies({ name: "os_at" });
}
function assertRefreshChain(start, path) {
  const rs = responses
    .slice(start)
    .filter((r) => r.path === path || r.path === "/api/auth/web/refresh");
  assert.ok(
    rs.some((r) => r.path === path && r.status === 401),
    JSON.stringify(rs),
  );
  const refresh = rs.findIndex(
    (r) => r.path === "/api/auth/web/refresh" && r.status === 200,
  );
  assert.ok(refresh >= 0, JSON.stringify(rs));
  assert.ok(
    rs.slice(refresh + 1).some((r) => r.path === path && r.status !== 401),
    JSON.stringify(rs),
  );
}
let memberKey, sharedId;
try {
  await check(
    "real production Web UI bootstrap login, HttpOnly session and no Mock controls",
    async () => {
      await login(page, key);
      assert.equal(await page.locator("#btn-toggle-m1-demo-bar").count(), 0);
      assert.equal(await page.locator("#btn-mock-login-admin").count(), 0);
      const cookies = await context.cookies();
      for (const n of ["os_at", "os_rt"])
        assert.equal(cookies.find((c) => c.name === n)?.httpOnly, true);
      assert.equal(cookies.find((c) => c.name === "os_csrf")?.httpOnly, false);
      await page.screenshot({ path: resolve(evidence, "workspace.png") });
    },
  );
  await check(
    "admin UI creates member/accessKeyOnce, dismisses plaintext, issues invite",
    async () => {
      await settings("亲友与系统管理");
      await page.locator("#admin-member-name-input").fill("M2 browser member");
      await page.locator("#btn-create-member").click();
      const modal = page.getByTestId("access-key-once-modal");
      await modal.waitFor();
      memberKey = await modal.locator("code").innerText();
      assert.ok(memberKey.length >= 32);
      await modal.getByRole("button", { name: "我已妥善保存" }).click();
      await page.locator("#btn-create-invite").click();
      await until(() =>
        responses.some(
          (r) => r.path === "/api/admin/invites" && r.status === 201,
        ),
      );
      await page
        .getByRole("button", { name: "账户与设备配对", exact: true })
        .click();
      await page
        .getByRole("button", { name: "亲友与系统管理", exact: true })
        .click();
      assert.equal(await page.getByTestId("access-key-once-modal").count(), 0);
    },
  );
  await check(
    "native pairing request -> actual Web preview card -> explicit approval -> token redemption",
    async () => {
      const started = await fetch(origin + "/api/auth/device/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceName: "M2 browser approved Android",
          platform: "android",
        }),
      });
      assert.equal(started.status, 200);
      const pair = await started.json();
      await settings("账户与设备配对");
      await page.locator("#settings-device-pair-input").fill(pair.userCode);
      await page.locator("#btn-preview-device-code").click();
      const card = page.getByTestId("device-preview-card");
      await card.waitFor();
      assert.ok(
        (await card.innerText()).includes("M2 browser approved Android"),
      );
      await page.locator("#btn-approve-device").click();
      await card.waitFor({ state: "hidden" });
      const polled = await fetch(origin + "/api/auth/device/poll", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceCode: pair.deviceCode }),
      });
      const auth = await polled.json();
      assert.equal(auth.status, "approved");
      assert.equal(
        (await api("DELETE", `/api/auth/devices/${auth.auth.deviceId}`)).status,
        204,
      );
    },
  );
  await check(
    "direct-channel UI keeps API key out of HTTP payloads and persistent browser storage",
    async () => {
      await settings("模型与渠道");
      await page.locator("#provider-name-input").fill("M2 direct UI");
      await page.locator("#provider-route-mode-select").selectOption("direct");
      await page
        .locator("#provider-base-url-input")
        .fill("https://api.openai.com/v1");
      const sentinel = "m2-direct-device-only-secret";
      await page.locator("#provider-apikey-input").fill(sentinel);
      await page.locator("#provider-models-textarea").fill("m2-direct:Direct");
      await page.locator("#btn-save-provider").click();
      await until(() => bodies.some((b) => b.name === "M2 direct UI"));
      const b = bodies.find((b) => b.name === "M2 direct UI");
      assert.ok(!b.apiKey);
      assert.ok(!JSON.stringify(b).includes(sentinel));
      assert.equal(
        await page.evaluate(
          (s) => JSON.stringify(localStorage).includes(s),
          sentinel,
        ),
        false,
      );
      assert.equal(
        await page.evaluate(
          (s) => JSON.stringify(sessionStorage).includes(s),
          sentinel,
        ),
        false,
      );
    },
  );
  await check(
    "selection appears in 7-day history and is promoted by the real UI",
    async () => {
      await page.locator("#btn-close-settings").click();
      const s = await api("GET", "/api/sync/pull?mode=full&cursor=0");
      const id = randomUUID();
      const r = await api("POST", "/api/sync/push", {
        syncEpoch: s.json.syncEpoch,
        lastSyncedCursor: s.json.nextCursor,
        idempotencyKey: randomUUID(),
        conversations: [
          {
            id,
            baseVersion: null,
            createType: "selection",
            title: "M2 UI selection",
            updatedAt: Date.now(),
          },
        ],
        messages: [],
        preferences: null,
      });
      assert.equal(r.status, 200);
      await page.locator("#sidebar-tab-selection").click();
      await page.getByTestId(`promote-btn-${id}`).click();
      await page.getByTestId(`chat-item-${id}`).waitFor();
      const promoted = await api("GET", "/api/sync/pull?mode=full&cursor=0");
      const c = promoted.json.conversations.find((c) => c.id === id);
      assert.equal(c.type, "chat");
      assert.equal(c.expiresAt, null);
    },
  );
  await check("real JSON 401 -> web refresh -> sync push retry", async () => {
    if (await page.locator("#btn-close-settings").isVisible())
      await page.locator("#btn-close-settings").click();
    await page.waitForTimeout(600);
    const start = responses.length;
    await noAccessCookie();
    await page.locator("#btn-quick-theme-toggle").click();
    await until(() =>
      responses
        .slice(start)
        .some((r) => r.path === "/api/sync/push" && r.status === 200),
    );
    assertRefreshChain(start, "/api/sync/push");
  });
  await check(
    "real sync seed -> Markdown/KaTeX/XSS rendering, reasoning, citations and reply selection",
    async () => {
      const s = await api("GET", "/api/sync/pull?mode=full&cursor=0");
      const id = randomUUID();
      const message = randomUUID();
      const r = await api("POST", "/api/sync/push", {
        syncEpoch: s.json.syncEpoch,
        lastSyncedCursor: s.json.nextCursor,
        idempotencyKey: randomUUID(),
        conversations: [
          {
            id,
            baseVersion: null,
            title: "M2 rendered reply",
            updatedAt: Date.now(),
          },
        ],
        messages: [
          {
            id: message,
            conversationId: id,
            baseVersion: null,
            role: "assistant",
            contentMarkdown:
              'M2 selectable reply.\n\n<img src=x onerror="window.m2xss=1">\n\n[unsafe](javascript:window.m2xss=1)\n\n$x^2$\n\n$\\href{javascript:alert(1)}{bad}$',
            reasoning: "M2 stored reasoning",
            citations: [
              {
                index: 1,
                title: "OpenAI",
                url: "https://openai.com/",
                domain: "openai.com",
                snippet: "M2 stored citation",
              },
            ],
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ],
        preferences: null,
      });
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.rejected, []);
      await page.getByTestId(`chat-item-${id}`).click();
      await page
        .getByText("M2 selectable reply.", { exact: false })
        .first()
        .waitFor();
      assert.equal(await page.locator('article img[src="x"]').count(), 0);
      assert.equal(
        await page.locator('article a[href^="javascript:"]').count(),
        0,
      );
      assert.equal(await page.evaluate(() => window.m2xss), undefined);
      assert.ok((await page.locator(".katex").count()) > 0);
      await page.getByRole("button", { name: "思考过程（点击展开）" }).click();
      await page.getByText("M2 stored reasoning", { exact: true }).waitFor();
      assert.ok(
        (await page.locator('article a[href="https://openai.com/"]').count()) >
          0,
      );
      const reply = page.locator("article .markdown-body").first();
      const target = (await reply.count())
        ? reply
        : page.getByText("M2 selectable reply.", { exact: false }).first();
      await target.evaluate((el) => {
        const text =
          [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE) ||
          el.firstChild;
        const range = document.createRange();
        range.selectNodeContents(text);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await target.dispatchEvent("mouseup");
      await page
        .getByTestId("in-reply-selection-bar")
        .getByRole("button", { name: "引用追问" })
        .click();
      await page.getByTestId("composer-quote-banner").waitFor();
      await page.screenshot({ path: resolve(evidence, "rendered-reply.png") });
    },
  );
  await check(
    "SSE adapter 401 -> refresh -> real retried proxy stream (controlled token expiry; no LLM success claimed)",
    async () => {
      const p = await api("POST", "/api/providers", {
        name: "M2 public error proxy",
        kind: "openai_compatible",
        routeMode: "vps_proxy",
        baseUrl: "https://example.com/v1",
        apiKey: "m2-synthetic",
        models: [{ id: "m2-allowed", label: "Allowed" }],
        sharedWithMembers: true,
        sharedModelIds: ["m2-allowed"],
      });
      assert.equal(p.status, 201);
      sharedId = p.json.id;
      // Reload the production UI to fetch the new provider, rather than touching app stores.
      assert.ok(
        process.env.M2_SQLITE_PATH,
        "Disposable local DB required to expire the real access token just before SSE",
      );
      const req = createRequire(
        resolve(import.meta.dirname, "../../apps/server/package.json"),
      );
      const Database = req("better-sqlite3");
      const db = new Database(process.env.M2_SQLITE_PATH);
      const me = await api("GET", "/api/auth/me");
      let expired = false;
      // Pause only to expire the REAL stored token. All requests continue to the real server;
      // no response is fulfilled, fabricated, or mocked. Expiring before send would let
      // the preceding sync/push consume the 401 instead of exercising the SSE adapter.
      const expire = async (route) => {
        if (!expired) {
          expired = true;
          db.prepare(
            "UPDATE access_tokens SET expires_at=? WHERE device_id=?",
          ).run(Date.now() - 1, me.json.deviceId);
        }
        await route.continue();
      };
      await page.route("**/api/proxy/chat/completions", expire);
      try {
        await page.reload();
        await page.locator("#composer-model-selector").waitFor();
        await page
          .locator("#composer-model-selector")
          .selectOption(`${sharedId}::m2-allowed`);
        await page.locator(".tiptap").fill("M2 retry probe");
        await page.waitForTimeout(300);
        const start = responses.length;
        await page.locator("#btn-send-message").click();
        await until(() =>
          responses
            .slice(start)
            .some(
              (r) =>
                r.path === "/api/proxy/chat/completions" && r.status === 200,
            ),
        );
        assertRefreshChain(start, "/api/proxy/chat/completions");
        await page
          .locator("#btn-stop-generation")
          .waitFor({ state: "hidden", timeout: 30000 });
      } finally {
        await page.unroute("**/api/proxy/chat/completions", expire);
        db.close();
      }
    },
  );
  await check(
    "member production UI sees only SharedProviderView and no admin controls",
    async () => {
      assert.ok(memberKey);
      const c = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
      });
      try {
        const p = await c.newPage();
        await login(p, memberKey);
        await p.locator("#btn-open-settings").click();
        assert.equal(
          await p
            .getByRole("button", { name: "亲友与系统管理", exact: true })
            .count(),
          0,
        );
        await p
          .getByRole("button", { name: "模型与渠道", exact: true })
          .click();
        await p.getByTestId(`shared-provider-card-${sharedId}`).waitFor();
        const card = await p
          .getByTestId(`shared-provider-card-${sharedId}`)
          .innerText();
        assert.ok(!card.includes("example.com"));
        assert.ok(!card.includes("m2-synthetic"));
        await p.screenshot({ path: resolve(evidence, "member-shared.png") });
      } finally {
        await c.close();
      }
    },
  );
  await check(
    "offline queue replays on next write; server and isolated browser context converge",
    async () => {
      await context.setOffline(true);
      await page.locator("#btn-new-chat").click();
      await page.locator(".tiptap").fill("M2 offline queued message");
      await page.locator("#btn-send-message").click();
      await page.locator("#btn-stop-generation").waitFor({ state: "hidden" });
      await context.setOffline(false);
      await page.locator("#btn-quick-theme-toggle").click();
      let s;
      const end = Date.now() + 10000;
      do {
        s = await api("GET", "/api/sync/pull?mode=full&cursor=0");
        if (
          s.json.messages.some(
            (m) => m.contentMarkdown === "M2 offline queued message",
          )
        )
          break;
        await page.waitForTimeout(100);
      } while (Date.now() < end);
      assert.ok(
        s.json.messages.some(
          (m) => m.contentMarkdown === "M2 offline queued message",
        ),
      );
      const c = await browser.newContext({
        viewport: { width: 1440, height: 1000 },
      });
      try {
        const tab = await c.newPage();
        await login(tab, key);
        await tab
          .getByText("M2 offline queued message", { exact: false })
          .first()
          .waitFor();
      } finally {
        await c.close();
      }
    },
  );
  if (process.env.M2_SQLITE_PATH)
    await check(
      "epoch change forces full snapshot and quarantines old offline batch (controlled DB mutation)",
      async () => {
        const req = createRequire(
          resolve(import.meta.dirname, "../../apps/server/package.json"),
        );
        const Database = req("better-sqlite3");
        const db = new Database(process.env.M2_SQLITE_PATH);
        try {
          await context.setOffline(true);
          await page.locator("#btn-new-chat").click();
          await page.locator(".tiptap").fill("M2 old epoch must not replay");
          await page.locator("#btn-send-message").click();
          await page
            .locator("#btn-stop-generation")
            .waitFor({ state: "hidden" });
          const start = responses.length;
          db.prepare("UPDATE meta SET value=? WHERE key='sync_epoch'").run(
            randomUUID(),
          );
          await context.setOffline(false);
          await page.reload();
          await page.locator("#btn-open-settings").waitFor();
          await until(() =>
            responses
              .slice(start)
              .some((r) => r.path === "/api/sync/pull" && r.mode === "full"),
          );
          await page.waitForTimeout(500);
          const s = await api("GET", "/api/sync/pull?mode=full&cursor=0");
          assert.ok(
            !s.json.messages.some((m) =>
              m.contentMarkdown.includes("M2 old epoch must not replay"),
            ),
          );
          assert.equal(
            await page
              .getByText("M2 old epoch must not replay", { exact: false })
              .count(),
            0,
          );
        } finally {
          db.close();
          await context.setOffline(false);
        }
      },
    );
  await check(
    "logout adapter 401 -> refresh -> 204 retry and cleared client session",
    async () => {
      await settings("账户与设备配对");
      const start = responses.length;
      await noAccessCookie();
      await page.locator("#btn-logout-all-local").click();
      await page.locator("#auth-tab-key").waitFor();
      await until(() =>
        responses
          .slice(start)
          .some((r) => r.path === "/api/auth/logout" && r.status === 204),
      );
      assertRefreshChain(start, "/api/auth/logout");
      assert.equal(
        (await context.cookies()).filter((c) =>
          ["os_at", "os_rt", "os_csrf"].includes(c.name),
        ).length,
        0,
      );
    },
  );
} finally {
  // Persist only path/status telemetry; never request bodies, cookies, keys or full URLs.
  writeFileSync(
    resolve(evidence, "browser-results.json"),
    JSON.stringify(
      {
        results,
        errors,
        responses,
        limitations: [
          "Stored reasoning/citation render only; no actual upstream tokens",
          "Controlled DB epoch mutation is not an R2 restore drill",
        ],
      },
      null,
      2,
    ),
  );
  console.log(JSON.stringify({ results, errors }, null, 2));
  await browser.close();
}
if (results.some((r) => r.status === "FAIL")) process.exitCode = 1;
