# OmniSpark native layer (Tauri v2)

The Rust crate behind the OmniSpark desktop/mobile client. Implements the
frozen IPC contract of `packages/shared/src/tauri-ipc.ts` (12 commands,
4 events, 2 windows), the macOS selection toolbar, the secure credential
vault, and OAuth plumbing (deep links + loopback).

## Build

```sh
# desktop dev
pnpm --filter @omnispark/client tauri dev

# production bundle — PUBLIC_ORIGIN is required for a deployment build
PUBLIC_ORIGIN=https://chat.example.com node scripts/gen-public-config.mjs
PUBLIC_ORIGIN=https://chat.example.com \
VITE_API_BASE_URL=https://chat.example.com VITE_USE_MOCK=false \
pnpm --filter @omnispark/client tauri build --config src-tauri/tauri.public.conf.json
```

`gen-public-config.mjs` validates the origin (https only; http only for
localhost with `OMNISPARK_ALLOW_INSECURE_DEV=1`; no wildcards/paths) and
writes the gitignored `tauri.public.conf.json` overlay: CSP connect/img
sources plus the https App Link deep-link entry. `build.rs` independently
embeds the same origin as `OMNISPARK_PUBLIC_ORIGIN`, which is what
`open_oauth_url` checks start URLs against.

`build:tauri` removes the Web-only CSP meta tag from the compiled HTML, so
native WebViews enforce the deployment-specific Tauri policy without a second,
conflicting allowlist. It verifies the actual built HTML before packaging.
Native API requests always omit Cookie credentials, including the first login
with an empty secure vault; the Web frontend retains Cookie authentication.

Direct model streams use the native HTTP plugin, keeping OS-vault API keys on
the device and avoiding WebView CORS restrictions. Redirects and native Cookie
storage are disabled. Default capabilities allow only the four official model
origins; deployment-specific custom origins must be explicitly listed in
`OMNISPARK_CSP_CONNECT_EXTRA`. The generated overlay grants those exact hosts
to the main and selection windows, without a wildcard host permission.

Tests/lints: `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`,
`cargo test --locked` from this directory. Golden IPC fixtures live in
`tests/fixtures/ipc/*.json` and are cross-validated against the Zod schemas
by `node scripts/check-ipc-fixtures.mjs` (requires `pnpm build` first).

## Signing and secrets

- macOS bundles default to ad-hoc signing (`signingIdentity: "-"`); CI
  overrides with `APPLE_SIGNING_IDENTITY`. The credential vault item's
  keychain ACL is bound to the code-signing designated requirement, so a
  stable CI certificate keeps vault access across upgrades.
- iOS requires a development team/provisioning as usual; the vault uses
  `AfterFirstUnlockThisDeviceOnly` accessibility (never synced, never backed
  up).
- No secrets are ever stored in this repo or in the app config dir. User
  credentials live exclusively in the OS-protected vault (one item holding
  the JSON key/value map; Android uses a Keystore AES-256-GCM wrapped blob
  in private SharedPreferences). Logs must never include vault values.

## Extra native commands (beyond the frozen 12)

All errors are `NativeError`-shaped. Window guards: commands marked *main*
return `permission_denied` from any other window.

- `secure_store_load() -> { entries: Record<string, string> }` — full vault map
  (both windows).
- `secure_store_set({ key, value }) -> null`, `secure_store_remove({ key }) -> null`,
  `secure_store_clear_prefix({ prefix }) -> null` (*main*). The selection
  window is read-only at the native boundary: it keeps only
  `secure_store_load`, enforced twice — the selection capability does not
  grant set/remove/clear_prefix and the commands themselves require the
  `main` window label. Limits: key
  1..=256 chars `[A-Za-z0-9._:-]`, value <= 64 KiB, <= 256 entries.
- `open_oauth_url({ url }) -> null` (*main*) — url must be https, origin
  equal to the compiled `OMNISPARK_PUBLIC_ORIGIN`, path exactly
  `/api/auth/oauth/{github,google}/start`, no userinfo/fragment. Opens in
  the system browser (macOS/Android) or `ASWebAuthenticationSession` (iOS).
- `start_oauth_loopback() -> { port, redirectUri }` (*main*, macOS only) —
  binds `127.0.0.1:0`, serves exactly one `GET /auth/callback` (10 minute
  lifetime, 8 KiB head limit), then closes; a new call replaces the
  previous listener. `redirectUri` is `http://127.0.0.1:<port>/auth/callback`.

## Frontend coordination

- Hydrate `SecureCredentialBackend` once via `secure_store_load`, write
  through with `secure_store_set/remove/clear_prefix` asynchronously.
- Only the `main` window refreshes tokens; the selection webview re-reads
  via `secure_store_load` on 401 (parallel refresh rotation revokes the
  device family).
- `take_pending_native_intents` from the selection window always returns
  `{ intents: [] }` by design.
- OAuth: call `start_oauth_loopback` (macOS) or use the custom scheme,
  build the start URL, then `open_oauth_url`.
- Android dismiss finishes the activity; the webview state is discarded.
- Android `promote_selection_to_main_window` (续聊) is called from the *main*
  window (the sheet lives inside it) after the REST promote succeeds. It
  completes the process-text session without a replacement — the source app
  later receives RESULT_CANCELED and nothing is written back — detaches the
  activity from the session (a stray later dismiss resolves `no_session`
  instead of finishing the main UI), flips the launch mode back to `main`,
  keeps MainActivity open and queues the `open_conversation` intent exactly
  like on macOS. On iOS the command is `unsupported_platform` and queues
  nothing.

## macOS selection toolbar notes

The `selection` NSPanel is created in Rust at setup (hidden, transparent,
non-activating, floating, all-spaces). Capture pipeline: NSEvent mouse
monitors (main thread) → worker thread → AX first (`AXSelectedText` +
`AXBoundsForRange`), clipboard fallback with exact pasteboard restore only
when AX yields nothing. Gates: config enabled, `AXIsProcessTrusted`,
frontmost app not us / not blacklisted (built-in terminals + password
managers, plus user entries), no secure input, no secure text field focus.
The clipboard fallback additionally requires an enabled Edit → Copy menu
item in the frontmost app and is never used for Finder.

## Mobile notes

- Android: `PROCESS_TEXT` enters through two activity-aliases
  (`translate` / `explain`) of an invisible `ProcessTextActivity` that runs
  in the caller's task (so `setResult` write-back is real) and hands a
  per-session token to the single `singleTask` Tauri `MainActivity`;
  intents with an unknown token are ignored. `gen/android` is committed
  with these customisations; release signing reads `gen/android/keystore.properties`
  (gitignored) and falls back to the debug key.
- iOS: single bundle id `io.qzz.ppch.omnispark`, no app extensions, scene
  lifecycle. tao 0.37 drops the first scene's connection-option URLs, so
  `ios::install_scene_url_hook` wraps `TaoSceneDelegate`'s
  `scene:willConnectToSession:options:` to deliver cold-start OAuth
  callbacks (remove once tao handles them). OAuth prefers
  `ASWebAuthenticationSession`.

## CI

- `.github/workflows/ci.yml`: web gate (install/build/typecheck/test + IPC
  fixture check), macOS/iOS Rust gate (fmt, clippy, test, iOS check) and
  Android clippy.
- `.github/workflows/native-packages.yml`: dmg / apk / unsigned ipa on
  `workflow_dispatch` and `v*` tags (draft release for tags), plus
  unsigned verification builds for pull requests touching the native layer.
  Repository variables (or secrets): `PUBLIC_ORIGIN` (required for release
  builds), `VITE_API_BASE_URL`, `R2_UPLOAD_ORIGIN`,
  `OMNISPARK_CSP_CONNECT_EXTRA`. Optional secrets:
  `MACOS_CERTIFICATE_P12_BASE64`, `MACOS_CERTIFICATE_PASSWORD`,
  `MACOS_SIGNING_IDENTITY` (fixed self-signed certificate: a stable
  designated requirement keeps the Accessibility grant and keychain access
  across upgrades; without it builds are ad-hoc signed), and
  `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`,
  `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`. The Android job prints the
  signing certificate SHA-256 to configure `ANDROID_APP_LINK_SHA256` on the
  server.

  Manual runs can select `platform=macos`, `android`, or `ios` to package one
  platform; the default `all` builds all three. `macos_runner` optionally
  selects an Intel runner pool while retaining the universal macOS target.
  macOS imports the configured
  P12 into a temporary CI keychain and passes its identity directly to Tauri,
  so fixed self-signed certificates do not need Apple-style names. Self-signed
  certificate trust is limited to code signing on the disposable runner;
  the trust setting and temporary keychain are removed after bundling.
