# OmniSpark Server API

Generated from the actual route code (`apps/server/src`). The backend is authoritative.

## 1. Transport & errors

- Base URL: `PUBLIC_ORIGIN` (e.g. `https://your-host`). All API routes are under `/api`.
- JSON in/out. Request bodies must match the shared zod schemas (`@omnispark/shared`); unknown or malformed bodies → `400 invalid_request` with `details.issues`.
- Error body shape (`ApiErrorSchema`):

```json
{ "error": { "code": "rate_limited", "message": "Rate limit exceeded", "retryable": true, "retryAfterSec": 12, "details": { } } }
```

  `retryable`/`retryAfterSec`/`details` are optional. When `retryAfterSec` is present the response also carries a `Retry-After` header (seconds).
- Pre-stream proxy errors are JSON; in-stream proxy errors are terminal SSE `error` events (see §6).

## 2. Authentication

Two modes; **Bearer wins if both are present**:

| Mode | How | Used by |
|---|---|---|
| Bearer | `Authorization: Bearer <accessToken>` | native/desktop/mobile clients |
| Web cookies | `os_at` + `os_csrf` cookies (set at login/refresh) | same-origin web app |

### Cookies

| Cookie | HttpOnly | SameSite | Path | Max-Age | Secure |
|---|---|---|---|---|---|
| `os_at` (access token) | yes | Lax | `/` | 900 s | `COOKIE_SECURE` |
| `os_rt` (refresh token) | yes | Lax | `/api/auth/web` | 30 d | `COOKIE_SECURE` |
| `os_csrf` (CSRF token) | **no** (JS-readable) | Strict | `/` | 30 d | `COOKIE_SECURE` |

`os_csrf` rotates on every login and every web refresh. Tokens never appear in web JSON responses — web responses contain only `{ expiresAt, deviceId, user }`.

### CSRF rule (double-submit)

Applies to cookie-authenticated **non-GET/HEAD/OPTIONS** requests only:

1. `Origin` (or `Referer`) must equal `PUBLIC_ORIGIN`, AND
2. header `X-CSRF-Token` must equal the current `os_csrf` cookie value.

Failure → `403 csrf_failed`. The legacy `X-OmniSpark-CSRF: 1` header is NOT accepted.
Exceptions: web key login (`POST /api/auth/key/login` with `platform: "web"`) requires the matching `Origin` only. Bearer-authenticated requests never need CSRF.

### Web session lifecycle

- `os_at` lives **15 minutes**. When any route returns `401 unauthorized`, call `POST /api/auth/web/refresh` (CSRF header required — it is a mutating cookie route), then retry the original request with the rotated `os_csrf`. Refresh rotates all three cookies.
- `POST /api/auth/logout` requires a **live access cookie** — if it returns `401`, refresh first, then logout.
- `403 account_disabled` means the user was disabled by an admin: all sessions are revoked, no refresh will succeed; the client should drop the session locally.
- `401 refresh_token_reused` means a refresh token was replayed: the server revokes the whole device-session family and clears the cookies — treat as a full logout.

## 3. CORS

- Allowed origins: `tauri://localhost`, `http://tauri.localhost`, `https://tauri.localhost`, plus `ALLOWED_ORIGINS`. `PUBLIC_ORIGIN` itself is same-origin and gets no CORS headers.
- No credentials (`Access-Control-Allow-Credentials` is never sent).
- Preflight (allowed origin only): `204`, `Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS`, `Access-Control-Allow-Headers: Authorization, Content-Type, X-CSRF-Token`, `Access-Control-Max-Age: 600`, `Vary: Origin`.
- Actual responses (allowed origin): echoed `Access-Control-Allow-Origin`, `Vary: Origin`, `Access-Control-Expose-Headers: Retry-After`.
- Disallowed origins: no ACAO anywhere.

## 4. Routes

Auth column: `none` = unauthenticated, `session` = any valid session, `web` = web-cookie session only, `admin` = admin session. CSRF applies per §2 to all cookie-auth mutating routes.

### Meta

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/api/health` | none | `{ ok: true }` |
| GET | `/.well-known/assetlinks.json` | none | Android app-links (when configured) |

### Auth — access key & sessions

| Method | Path | Auth | Body → Success |
|---|---|---|---|
| POST | `/api/auth/key/login` | none | `AccessKeyLoginRequestSchema` `{ accessKey, deviceName, platform }` → 200; web platform: cookies + `{ expiresAt, deviceId, user }` (Origin must match); native: same plus `{ accessToken, refreshToken }` |
| POST | `/api/auth/refresh` | none | `{ refreshToken }` → 200 `{ accessToken, refreshToken, expiresAt, deviceId, user }`; reuse → `401 refresh_token_reused` |
| POST | `/api/auth/web/refresh` | web cookie (`os_rt`) + CSRF | → 200 `{ expiresAt, deviceId, user }`, rotated cookies; reuse → `401 refresh_token_reused` + cleared cookies |
| GET | `/api/auth/me` | session | → `{ expiresAt, deviceId, user }` |
| POST | `/api/auth/logout` | session | → `204` empty, cookies cleared |
| GET | `/api/auth/devices` | session | → `{ devices }` |
| DELETE | `/api/auth/devices/:deviceId` | session | → `204` empty; revokes (aborts that device's streams/sockets) |
| POST | `/api/auth/ws-ticket` | **web cookie only** | → `{ ticket, expiresAt }` (single-use, 30 s) |
| POST | `/api/auth/key/rotate` | session | → `{ user, accessKeyOnce }` |

### Device pairing (native start, web approve)

| Method | Path | Auth | Body → Success |
|---|---|---|---|
| POST | `/api/auth/device/start` | none | `DeviceCodeStartRequestSchema` → `{ deviceCode, userCode, expiresAt, pollIntervalMs }`; `platform: "web"` → `400 invalid_request` with `details.reason: "web_pairing_start_unsupported"` — web must never call this |
| POST | `/api/auth/device/preview` | session | `{ userCode }` → `{ userCode, deviceName, platform, requestedIpHint, requestedAt, expiresAt }` |
| POST | `/api/auth/device/decision` | session | `{ userCode, decision: "approve"\|"deny" }` → `{ status }` (`"approved"`/`"denied"`) |
| POST | `/api/auth/device/poll` | none | `{ deviceCode }` → `{ status: "pending"\|"denied"\|"consumed"\|"expired" }` or `{ status: "approved", auth: { accessToken, refreshToken, expiresAt, deviceId, user } }`; fast polling → `429 rate_limited` + `retryAfterSec` |

### OAuth / app exchange

Two-leg server-mediated OAuth (GitHub/Google). The upstream callback is fixed to `{PUBLIC_ORIGIN}/api/auth/oauth/:provider/callback`.

`GET /api/auth/oauth/:provider/start` query params (`OAuthStartQuerySchema`):

| Param | Values | Notes |
|---|---|---|
| `platform` | web / android / ios / macos | `redirect=web` requires `platform=web` |
| `redirect` | `web` \| `app` | web cookie flow vs native app flow |
| `codeChallenge` | PKCE S256, 43–128 chars | required when `redirect=app` |
| `codeChallengeMethod` | `S256` | default |
| `state` | 16–128 chars | required when `redirect=app` (client-generated CSRF state; web uses a server-issued binding cookie instead) |
| `inviteCode` | 6–64 chars | first-time invite registration |
| `appCallbackMode` | `app_link` \| `loopback` \| `custom_scheme` | required when `redirect=app` |
| `loopbackPort` | 1024–65535 | required when `appCallbackMode=loopback` |

- **Web flow**: start sets a short-lived HttpOnly `os_oauth` binding cookie and 302s to the provider; on success the callback sets the session cookies and redirects to `{PUBLIC_ORIGIN}/`; on failure it redirects to `{PUBLIC_ORIGIN}/login?error=<code>` (e.g. `invalid_state`, `access_denied`, `upstream_error`, `invite_invalid`, `account_disabled`).
- **App flow**: the callback redirects to the bound app callback URL (app link / loopback / custom scheme) with `code` + `state` query params on success, or `error` + `state` on failure. The `code` is single-use, 60 s TTL.
- `POST /api/auth/app/exchange` body (`AppOAuthExchangeRequestSchema`): `{ code, codeVerifier, deviceName, platform }` → `AuthTokenResponse` `{ accessToken, refreshToken, expiresAt, deviceId, user }`. PKCE verification binds the exchange to the original `codeChallenge`.
- Invite codes: passed via `inviteCode` at start; invalid/exhausted invites fail the callback with `error=invite_invalid` (registration is invite-only unless bootstrap admin).

### Admin (admin session required)

| Method | Path | Body → Success |
|---|---|---|
| GET | `/api/admin/users` | → `{ users }` |
| POST | `/api/admin/members` | `{ email?, displayName }` → `201 { user, accessKeyOnce }` |
| POST | `/api/admin/users/:id/access-key` | → `{ user, accessKeyOnce }` (rotate/replace) |
| DELETE | `/api/admin/users/:id/access-key` | → `204` |
| POST | `/api/admin/users/:id/disable` | → `204`; revokes all sessions, aborts streams |
| POST | `/api/admin/users/:id/enable` | → `204` |
| GET | `/api/admin/invites` | → `{ invites }` |
| POST | `/api/admin/invites` | → `201` invite |
| DELETE | `/api/admin/invites/:id` | → `204` empty |
| POST | `/api/admin/backup/r2` | → `{ key, sizeBytes, createdAt }` |

### Providers

| Method | Path | Body → Success |
|---|---|---|
| GET | `/api/providers` | → `{ providers }` (own + shared views) |
| POST | `/api/providers` | `UpsertProviderRequest` → `201` `OwnProviderView` (no wrapper object); creation only — never updates |
| PUT | `/api/providers/:id` | `UpsertProviderRequest` → `200` `OwnProviderView`, same id; owner only (`403` for members even on shared providers) |
| DELETE | `/api/providers/:id` | → `204` empty |
| POST | `/api/providers/:id/test` | → `TestProviderResponseSchema` `{ ok, latencyMs, errorCode, message }`; owner only — members get `403` on shared providers, `404` otherwise; `errorCode` ∈ `upstream_auth \| upstream_rate_limited \| upstream_unavailable \| upstream_bad_request \| ssrf_blocked \| timeout \| internal` (never leaks upstream bodies/keys/URLs); direct-mode providers → `400 route_mode_direct` |
| GET | `/api/providers/:id/models` | → `{ models: ModelOption[] }` live from upstream; upstream failure → `502 upstream_error`; owner only (members `403`/`404` as above); direct-mode → `400 route_mode_direct` |

### Sync

| Method | Path | Body → Success |
|---|---|---|
| GET | `/api/sync/pull` | see below |
| POST | `/api/sync/push` | `SyncPushRequest` → `200` `{ accepted…, rejected[] }`; gates in order: `409 sync_epoch_mismatch` → `409 sync_cursor_stale` → idempotency replay/`409 idempotency_key_reused`; idempotency TTL exactly 24 h |
| POST | `/api/selections/:id/promote` | empty body → `200 { conversation, latestCursor }` (idempotent when already a chat); own expired selection → `410 selection_expired`; unknown/tombstoned/foreign → `404 not_found` |

`GET /api/sync/pull` query params (`SyncPullQuerySchema`): `mode` = `delta` \| `full`; `syncEpoch`; `cursor` (delta: last seen cursor; full: page cursor, `0` on first page); `snapshotCursor` (full-mode paging token returned by the first page); `limit`.

Response (`SyncPullResponse`): `{ mode, syncEpoch, snapshotCursor, nextCursor, minValidCursor, resetRequired, serverTime, hasMore, conversations[], messages[], preferences }`. Delta with wrong epoch or stale/out-of-range cursor → `200` with `resetRequired: true` and empty rows (never an error) — the client must restart with a full pull. Full mode: first call `cursor=0` without `snapshotCursor`; subsequent pages pass both the returned `snapshotCursor` and `cursor=nextCursor` until `hasMore` is false. Tombstones (deletedAt/purgedAt) are included so deletions replicate.

### Search

| Method | Path | Body → Success |
|---|---|---|
| POST | `/api/search` | `WebSearchRequestSchema` → `WebSearchResponse`; `502 search_unavailable` when no engine responds |

The whole request is capped by an 8 s deadline computed at request entry: each engine attempt gets at most `min(5 s, remaining)` and each page fetch at most `min(5 s, remaining)`, in-flight connections are aborted when the deadline expires, and `502 search_unavailable` is returned if no engine answered in time. `unresponsiveEngines` lists SearXNG upstream engines that failed (CAPTCHA/timeout) whenever SearXNG answered — including zero-result responses and responses where auto mode fell back to Tavily/Bocha.

### Attachments

| Method | Path | Auth | Body → Success |
|---|---|---|---|
| POST | `/api/attachments/presign` | session | `AttachmentPresignRequestSchema` → `201 { attachmentId, stagingKey, uploadUrl, requiredHeaders, expiresAt }` |
| POST | `/api/attachments/:id/complete` | session | optional `{ sha256?, width?, height? }` → `200 { attachment }`; errors `409 attachment_not_pending`, `409 upload_missing`, `400` `details.reason: sha256_declared_mismatch`, `422 attachment_invalid` `details.reason: size_mismatch\|too_large\|sha256_mismatch\|magic_mismatch\|extraction_failed\|extraction_timeout`; safe to retry — the first declared sha256 binds all retries; retries recover from an already-frozen immutable final object first, and the verified digest is bound before freezing; `409 attachment_not_pending` is also returned when this attempt lost its claim to a concurrent attempt; every ready receipt (including idempotent replays) passes the live-reference access check → `410 selection_expired` / `404 not_found` when it fails; a `verifying` row inside its 120 s lease answers `409 attachment_not_pending` (retry after the lease or after the concurrent attempt finishes); client-supplied `width`/`height` are only used when the image dimensions cannot be sniffed from the verified bytes |
| GET | `/api/attachments/:id` | session | → `{ attachment }`; expired-selection-only → `410 selection_expired` (no `extractedText`) |
| GET | `/api/attachments/:id/url` | session | → `{ url, expiresAt }` same-origin signed content URL (see §7); `expiresAt = min(now + 5 min, selection cap)` |
| GET | `/api/attachments/:id/content?d&exp&sig` | **signed URL** (no session header) | → `200` bytes, see §7 |

### Proxy

| Method | Path | Body |
|---|---|---|
| POST | `/api/proxy/chat/completions` | `ProxyChatRequestSchema` → SSE stream (see §6) |

## 5. WebSocket `/ws`

- `Origin` (if present) must be in the allowlist. First frame must be `{ type: "auth", token }` (native Bearer access token) or `{ type: "auth", ticket }` (web; ticket is single-use, 30 s TTL, and only valid when `Origin == PUBLIC_ORIGIN`).
- Success → `{ type: "auth:ok", userId, deviceId, syncEpoch, latestCursor, minValidCursor, serverTime }`; failure → `{ type: "auth:error", reason }` (`invalid_token` \| `expired` \| `revoked` \| `timeout`) and close.
- Client frames after auth: `{ type: "ping", ts }` → `{ type: "pong", ts }`; `{ type: "sync:ack", cursor }` (diagnostics only).
- Server frames:
  - `{ type: "sync:delta", fromCursor, cursor, conversations[], messages[], preferences }` — pushed after sync mutations; if `fromCursor` ≠ your local cursor, discard and do a full pull instead.
  - `{ type: "sync:hint", latestCursor }` — sent instead of `sync:delta` when the serialized delta exceeds 256 KiB; pull manually.
  - `{ type: "providers:changed" }` — re-fetch `GET /api/providers`.
- Close codes: `4001` auth failure/timeout, `4003` session revoked/disabled, `4009` replaced — a native session opening a second socket evicts the first; web sessions allow up to 8 sockets per device, the oldest is evicted beyond that.

## 6. SSE proxy semantics

`POST /api/proxy/chat/completions` either fails **before** streaming with a JSON error or returns `200 text/event-stream` and streams normalized events: `start` → `delta`* → exactly one terminal event (`done` or `error`). In-stream errors are terminal SSE `error` events with normalized codes (`upstream_unavailable`, `aborted`, `timeout`, `stream_budget_exceeded`, `model_not_allowed`, …), never HTTP status changes.

The upstream request is built from the provider row read at the final recheck immediately before dispatch (key rotation / base-URL changes in that window apply to the in-flight request). After `start`: lost provider/model authorization → `error model_not_allowed`; revoked session or an attachment that is no longer accessible → `error aborted`; a base URL failing the SSRF rules → `error upstream_unavailable`.

Pre-stream JSON error codes (all re-checked after attachment preparation, so revocation/sharing changes during prep never reach upstream):

| Status | Code | When |
|---|---|---|
| 401 | `unauthorized` | device session revoked |
| 403 | `account_disabled` | user disabled |
| 403 | `model_not_allowed` | model not in the (shared) provider's allowlist, or (members) the provider is no longer shared / the owner is disabled / the owner switched it to direct mode (which clears sharing) — matching contract §2.4 |
| 400 | `route_mode_direct` | the caller's own direct-mode provider; members are decided by ownership and sharing first and get `403 model_not_allowed` |
| 400 | `invalid_request` | bad body; non-image/foreign/not-ready attachment; client aborted during prep |
| 400 | `ssrf_blocked` | provider base URL fails static egress rules |
| 404 | `not_found` | unknown provider id only |
| 410 | `selection_expired` | image referenced only by expired selection conversations |
| 413 | `payload_too_large` | `details.reason`: `too_many_images` (> 8 distinct) \| `image_bytes_exceeded` (> 20 MiB decoded total or > 15 MiB for one image) |
| 429 | `too_many_concurrent_requests` | image-prep or upstream concurrency budget exhausted |
| 503 | `storage_unavailable` | object storage not configured |
| 503 | `unavailable` | server shutting down mid-prep |

Image budgets: max **8** distinct attachments per request, **20 MiB** decoded bytes total, **15 MiB** per image.

## 7. Attachment download flow

`presign` → direct `PUT` to the object storage → `complete` (verifies + freezes immutable bytes) → `GET /:id/url` → render/download via the returned URL.

`/url` returns a **same-origin server URL** of the form
`{PUBLIC_ORIGIN}/api/attachments/{id}/content?d={deviceId}&exp={expiresAt}&sig={sig}`
for both images and documents (R2 presigned GET is no longer used by routes). `sig` is an HMAC bound to `(attachment, user, device, expiresAt)`. `/content` re-validates at fetch time: signature shape+match (`403 forbidden`), expiry (`403`), live device session (`401 unauthorized` — revoking the device or disabling the user kills outstanding URLs), attachment access (`404`/`410 selection_expired`) — and validates everything **again after the object read, immediately before the body is sent**, so bytes are never released for a selection/device/attachment that died mid-read. Responses always carry `Content-Disposition: attachment; filename*=UTF-8''…`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, `Content-Security-Policy: default-src 'none'; sandbox` (`<img>` rendering is unaffected by the attachment disposition).

Tauri CSP note: because content URLs are same-origin, the client CSP `img-src`/`connect-src` must allow `PUBLIC_ORIGIN`.

## 8. Frontend alignment (PR #2 @9512bb7 `real-adapter.ts` → this backend)

| Frontend currently does | Must become |
|---|---|
| `X-OmniSpark-CSRF: 1` | `X-CSRF-Token: <os_csrf cookie value>` |
| `GET /api/admin/members` | `GET /api/admin/users` |
| `POST /api/admin/members/:id/rotate-key` | `POST /api/admin/users/:id/access-key` |
| `PATCH /api/admin/members/:id { disabled }` | `POST /api/admin/users/:id/disable` resp. `/enable` (204 empty) |
| `POST /api/admin/backup` | `POST /api/admin/backup/r2` → `{ key, sizeBytes, createdAt }` |
| upsert (edit) via POST | `PUT /api/providers/:id` (`POST` only creates; returns `201` `OwnProviderView` without wrapper) |
| DELETE provider / invite / device, logout expecting JSON | all return `204` empty body |
| device decision response | `{ status }` |
| web calling `POST /api/auth/device/start` | never — web only calls `device/preview` + `device/decision` |
| `/api/attachments/:id/url` presigned R2 URL | same-origin server URL now; Tauri CSP `img-src`/`connect-src` must allow `PUBLIC_ORIGIN` |
