#!/usr/bin/env node
// Validates every golden IPC fixture against the Zod schemas exported from
// @omnispark/shared (packages/shared/dist — run `pnpm build` first), and
// deep-equals names.json against TAURI_WINDOWS/EVENTS/COMMANDS.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import assert from "node:assert/strict";

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, "..", "tests", "fixtures", "ipc");
const sharedPath = join(here, "..", "..", "..", "..", "packages", "shared", "dist", "index.js");

let shared;
try {
  shared = await import(sharedPath);
} catch (e) {
  console.error(`check-ipc-fixtures: cannot load ${sharedPath} — run pnpm build first (${e.message})`);
  process.exit(1);
}

let failures = 0;
let checks = 0;

function fail(msg) {
  console.error(`FAIL ${msg}`);
  failures++;
}

// schemas used by fixtures must cover every export ending in Schema that the
// IPC module declares — collect them from the module
const schemaNames = Object.keys(shared).filter((k) => k.endsWith("Schema"));
const files = readdirSync(fixturesDir).filter((f) => f.endsWith(".json") && f !== "names.json");

const covered = new Set();
for (const file of files) {
  const fixture = JSON.parse(readFileSync(join(fixturesDir, file), "utf8"));
  const schemaName = fixture.schema;
  covered.add(schemaName);
  const schema = shared[schemaName];
  if (!schema) {
    fail(`${file}: schema ${schemaName} not exported from @omnispark/shared`);
    continue;
  }
  for (const [i, v] of (fixture.valid ?? []).entries()) {
    checks++;
    const r = schema.safeParse(v);
    if (!r.success) fail(`${file}: valid[${i}] rejected by ${schemaName}: ${JSON.stringify(r.error.issues[0] ?? {})}`);
  }
  for (const [i, v] of (fixture.invalid ?? []).entries()) {
    checks++;
    const r = schema.safeParse(v);
    if (r.success) fail(`${file}: invalid[${i}] accepted by ${schemaName}`);
  }
}

// tauri-ipc schemas that must be covered by a fixture (every schema in tauri-ipc.ts)
const required = schemaNames.filter((k) =>
  /^(MacSelectionToolbarEvent|SelectionWindowHiddenEvent|SelectionHideReason|AndroidProcessTextEvent|OpenConversationEvent|OAuthCallbackEvent|MacPermissions|MacPermissionChangedEvent|NativeIntent|PlatformCapabilities|LaunchContext|TakePendingIntents|MacSelectionConfigPayload|ExpandSelectionWindowPayload|ExpandSelectionWindowResponse|ResizeSelectionWindowPayload|HideSelectionWindowPayload|SetSelectionWindowPinnedPayload|PromoteSelectionToMainWindowPayload|DismissAndroidSheetPayload|NativeError|NativeErrorCode|LogicalRect|MonitorInfo|SelectionPlacement)Schema$/.test(k),
);
for (const name of required) {
  if (!covered.has(name)) fail(`missing fixture covering schema ${name}`);
}

// names.json deep-equality
const names = JSON.parse(readFileSync(join(fixturesDir, "names.json"), "utf8"));
assert.ok(shared.TAURI_WINDOWS && shared.TAURI_EVENTS && shared.TAURI_COMMANDS);
const expectedWindows = Object.values(shared.TAURI_WINDOWS).sort();
const expectedEvents = Object.values(shared.TAURI_EVENTS).sort();
const expectedCommands = Object.values(shared.TAURI_COMMANDS).sort();
try {
  assert.deepEqual([...names.windows].sort(), expectedWindows);
  assert.deepEqual([...names.events].sort(), expectedEvents);
  assert.deepEqual([...names.commands].sort(), expectedCommands);
  checks++;
} catch (e) {
  fail(`names.json mismatch: ${e.message}`);
}

if (failures > 0) {
  console.error(`check-ipc-fixtures: ${failures} failure(s)`);
  process.exit(1);
}
console.log(`check-ipc-fixtures: OK — ${files.length} fixture files, ${checks} checks`);
