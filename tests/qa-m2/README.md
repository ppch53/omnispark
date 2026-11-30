# M2 black-box acceptance

Target baseline: `247cd2191a31dab3fca8391ab5e298282d3de747`. These checks never modify application source. They use the built client, real HTTP/WS server, real SQLite, and Chromium. They create disposable accounts, invitations, conversations, and synthetic provider configurations. They do not replace backend responses or claim that an error response proves a working LLM upstream.

## Local production build

Requires Node >=22, pnpm, and Chromium. Build shared exports before running typecheck on a fresh checkout.

```sh
pnpm install --frozen-lockfile
VITE_USE_MOCK=false pnpm build
pnpm typecheck
pnpm test
npm ci --prefix tests/qa-m2 --ignore-scripts
M2_CHROMIUM=/usr/bin/chromium M2_EVIDENCE_DIR=/tmp/omnispark-m2-evidence \
  node tests/qa-m2/run-local.mjs
```

The runner uses a fresh database, random secrets and bootstrap key, loopback HTTP with `COOKIE_SECURE=false`, and serves `apps/client/dist` from the actual backend. It stops its child server when finished. This is not TLS acceptance. The API suite has 14 grouped checks; the browser suite has 12. `browser-results.json` contains path/status telemetry, not cookies or request bodies. Screenshots mask passwords and the one-time-key panel on failure. Never upload the database or environment files as evidence.

Two browser checks change only the disposable test DB: one expires an actual access token immediately before letting the SSE request continue to the real server; the other changes the epoch to verify the client's full-reset and old-queue isolation. Neither is a real R2 restore drill. The offline check explicitly triggers the next write after reconnect and verifies the server plus a separate browser context; it does not assert automatic queue draining while idle. Reasoning and citation rendering use messages written through the real sync API, not a successful model response.

## Existing disposable deployment

`api.mjs` can run inside the built server container without installing dependencies. Set `M2_ORIGIN` and `M2_ADMIN_KEY` in the process environment, not in command arguments or committed files. With a fresh, unrotated bootstrap key, the example uses the container's existing environment without printing it:

```sh
docker compose -p omnispark-m2 -f deploy/docker-compose.yml exec -T server \
  sh -c 'cat > /tmp/qa-api.mjs' < tests/qa-m2/api.mjs
docker compose -p omnispark-m2 -f deploy/docker-compose.yml exec -T server node -e \
  "process.env.M2_ORIGIN=process.env.PUBLIC_ORIGIN;process.env.M2_ADMIN_KEY=process.env.BOOTSTRAP_ADMIN_ACCESS_KEY;process.env.M2_EXPECT_SEARCH='1';import('/tmp/qa-api.mjs')"
```

`M2_EXPECT_SEARCH=1` adds a mandatory real SearXNG query with nonempty citations and the untrusted-content envelope. An HTTP 200 with zero results fails this check. The API suite's unconfigured-R2 case verifies a fail-closed 503 only; do not use that result as storage acceptance. On an R2-configured deployment, run the R2 drill below instead of treating this negative test as a gate pass.

## Deployment evidence

Run from the repository root. Use a dedicated QA project, data volume, and R2 bucket. Store credentials in `deploy/.env` with mode 0600. The normal Compose file fixes `omnispark_edge`/`os-edge0` and port 8787, so a different project name alone does not isolate another live OmniSpark deployment.

```sh
git rev-parse HEAD
docker compose -p omnispark-m2 -f deploy/docker-compose.yml config --quiet
docker compose -p omnispark-m2 -f deploy/docker-compose.yml build
docker compose -p omnispark-m2 -f deploy/docker-compose.yml up -d --wait --wait-timeout 160
docker compose -p omnispark-m2 -f deploy/docker-compose.yml ps
docker inspect omnispark-m2-server-1 omnispark-m2-searxng-1 \
  --format '{{.Name}} user={{.Config.User}} readonly={{.HostConfig.ReadonlyRootfs}} caps={{json .HostConfig.CapDrop}} security={{json .HostConfig.SecurityOpt}}'
docker compose -p omnispark-m2 -f deploy/docker-compose.yml exec -T server id
docker compose -p omnispark-m2 -f deploy/docker-compose.yml exec -T searxng sh -c 'id; ps -eo user,pid,args'
```

Record that root filesystems reject writes, `/data` and intended tmpfs directories allow them, only the server loopback port is published, and the internal network is internal. Inspect actual worker UIDs, not just the image metadata. The baseline SearXNG service fails the non-root/read-only requirement.

After separately authorizing the host firewall change, the prescribed commands are:

```sh
sudo sh deploy/egress-firewall.example.sh
sudo env COMPOSE_PROJECT_NAME=omnispark-m2 sh deploy/verify-egress.sh
```

Require exit 0 and `EGRESS VERIFICATION PASS`, successful DNS and public HTTPS controls. Also probe the **server's internal bridge gateway** and **SearXNG's egress bridge gateway** on host port 22. The baseline installation script matches only `os-edge0`; it does not cover those two paths. Fix that policy gap and extend verification before signing off, even if the original script passes. Preserve other host firewall chains. Firewall persistence across reboot is a separate operator check.

For the actual TLS origin (export `M2_ORIGIN` from the deployment's own configuration):

```sh
curl --fail --silent --show-error "$M2_ORIGIN/api/health"
curl --fail --silent --show-error --head "$M2_ORIGIN/"
```

Do not disable certificate checks. Use the browser on that origin to confirm `Secure`/`HttpOnly`/`SameSite` cookies, WS upgrade/auth, and unbuffered SSE with the real reverse proxy. The Nginx example is a reference only until the actual configuration and TLS route are tested.

## Real R2 fixture and backup

**Not executed in the baseline QA environment: R2 credentials were absent.** This is a command checklist, not completed evidence. Use a dedicated QA database and bucket: the backup API also runs configured retention. Do not point the drill at a production database/bucket. Keep temporary signed URLs and bearer headers private.

Create a mode-0700 temporary directory and provide `M2_ORIGIN` plus a current admin key as `M2_ADMIN_KEY` in your terminal environment. Do not paste keys into an issue or handoff. The following standard-Node command exercises the actual APIs and actual R2 PUT; it writes private request artifacts to `M2_PRIVATE_DIR` and prints only fixture identifiers and a digest:

```sh
umask 077
export M2_PRIVATE_DIR=$(mktemp -d)
node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const base=process.env.M2_ORIGIN, dir=process.env.M2_PRIVATE_DIR;
assert.ok(base?.startsWith('https://') && process.env.M2_ADMIN_KEY && dir);
let token;
async function api(method,path,body){
  const r=await fetch(base+path,{method,headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{Origin:base})},body:body===undefined?undefined:JSON.stringify(body)});
  const j=await r.json(); assert.ok(r.ok,JSON.stringify({status:r.status,code:j.error?.code}));return j;
}
const login=await api('POST','/api/auth/key/login',{accessKey:process.env.M2_ADMIN_KEY,deviceName:'M2 R2 drill',platform:'android'});
token=login.accessToken;
writeFileSync(dir+'/auth.headers','Authorization: Bearer '+token+'\n',{mode:0o600});
const bytes=Buffer.from('M2 immutable R2 fixture\n'), sha=createHash('sha256').update(bytes).digest('hex');
const pre=await api('POST','/api/attachments/presign',{kind:'document',filename:'m2.txt',mimeType:'text/plain',sizeBytes:bytes.length,sha256:sha});
assert.ok((await fetch(pre.uploadUrl,{method:'PUT',headers:pre.requiredHeaders,body:bytes})).ok);
const ready=await api('POST',`/api/attachments/${pre.attachmentId}/complete`,{sha256:sha});
assert.equal(ready.attachment.status,'ready');assert.equal(ready.attachment.id,pre.attachmentId);
const s=await api('GET','/api/sync/pull?mode=full&cursor=0'), selectionId=randomUUID(), messageId=randomUUID(), now=Date.now();
const pushed=await api('POST','/api/sync/push',{syncEpoch:s.syncEpoch,lastSyncedCursor:s.nextCursor,idempotencyKey:randomUUID(),conversations:[{id:selectionId,baseVersion:null,createType:'selection',updatedAt:now}],messages:[{id:messageId,conversationId:selectionId,baseVersion:null,role:'user',contentMarkdown:'R2 fixture',attachmentIds:[pre.attachmentId],createdAt:now,updatedAt:now}],preferences:null});
assert.deepEqual(pushed.rejected,[]);
const link=await api('GET',`/api/attachments/${pre.attachmentId}/url`);assert.equal(new URL(link.url).origin,base);
async function content(){const r=await fetch(link.url);assert.equal(r.status,200);assert.match(r.headers.get('content-disposition'),/^attachment;/);assert.equal(r.headers.get('x-content-type-options'),'nosniff');assert.equal(r.headers.get('content-security-policy'),"default-src 'none'; sandbox");assert.equal(createHash('sha256').update(Buffer.from(await r.arrayBuffer())).digest('hex'),sha);}
await content();
assert.ok((await fetch(pre.uploadUrl,{method:'PUT',headers:pre.requiredHeaders,body:Buffer.alloc(bytes.length,120)})).ok);
await content(); // old staging PUT cannot mutate the frozen final object
writeFileSync(dir+'/content.curl',`url = ${JSON.stringify(link.url)}\nsilent\nshow-error\n`,{mode:0o600});
writeFileSync(dir+'/fixture.json',JSON.stringify({attachmentId:pre.attachmentId,selectionId,messageId,oldEpoch:s.syncEpoch,sha256:sha}),{mode:0o600});
console.log(JSON.stringify({attachmentId:pre.attachmentId,selectionId,sha256:sha,immutable:true}));
JS
```

Then, in this disposable deployment only, set that fixture conversation's `expires_at` to `Date.now()-1` with `better-sqlite3` inside the server container, using `WHERE id = ?` with `selectionId` from the private fixture file. Before running cleanup, require all three checks:

1. authenticated `GET /api/attachments/:id` -> `410 selection_expired`, with no `extractedText` anywhere;
2. authenticated `GET /api/attachments/:id/url` -> `410`;
3. `curl --config "$M2_PRIVATE_DIR/content.curl"` -> `410` while its signature is still valid; capture status/body without printing the signed URL.

Create a real encrypted snapshot while that expired fixture still exists:

```sh
curl --fail --silent --show-error --header @"$M2_PRIVATE_DIR/auth.headers" \
  --request POST "$M2_ORIGIN/api/admin/backup/r2" > "$M2_PRIVATE_DIR/backup.json"
```

Record only backup key/size/time; verify `OSBK1` magic via the configured R2 client, not plaintext SQLite. Pass **this exact new backup key**, not `--latest`, to a one-shot restore container, with `SQLITE_PATH=/tmp/m2-restore.db`. Set and export `M2_BACKUP_KEY` from the private backup JSON, and `M2_SELECTION_ID`/`M2_OLD_EPOCH` from the private fixture JSON:

```sh
docker compose -p omnispark-m2 -f deploy/docker-compose.yml run --rm --no-deps \
  -e SQLITE_PATH=/tmp/m2-restore.db -e M2_BACKUP_KEY -e M2_SELECTION_ID -e M2_OLD_EPOCH \
  --volume "$PWD/tests/qa-m2/post-restore-check.mjs:/tmp/m2-post-restore-check.mjs:ro" \
  --entrypoint sh server -c \
  'node apps/server/dist/cli/restore.js --key "$M2_BACKUP_KEY" && node /tmp/m2-post-restore-check.mjs'
```

The supplied `post-restore-check.mjs` loads the normal `loadConfig`, `openDatabase`, `systemClock`, and `createDefaultDeps` from `apps/server/dist`, calls the actual `runPostRestoreHookIfPending`, and requires `POST_RESTORE_CHECK_PASS`: expired fixture messages physically absent, conversation purged, `restore_pending` cleared, idempotency keys empty, and epoch differs from `oldEpoch`. It refuses source DB paths outside `/tmp/m2-restore*`. Never restore over a running service's DB. This helper was syntax-checked; its real-R2 invocation remains blocked until storage is configured.

Start a separate server against the restored copy, use the production browser with an old cached snapshot plus an offline queued write, and record `mode=full` plus rejection/isolation of the pre-restore batch. The local controlled-epoch test does not replace this real drill. Finally, run `createJobs(deps).runExpiryCleanup()` then `processR2Outbox()` on the source **QA** DB and verify the fixture's canonical and staging objects no longer exist via `R2ObjectStore.headObject`. Log object absence and empty fixture outbox; delete only this drill's backup object after verifying recovery. Remove private bearer/signed-URL artifacts when done.

## Real OAuth and model upstreams

**Not executed: no application-specific OAuth credentials, live model credentials, or TLS domain were supplied for the baseline deployment.**

In a fresh private browser for **each** GitHub and Google application:

1. Open `$M2_ORIGIN/api/auth/oauth/<provider>/start?platform=web&redirect=web` with a never-bound identity and no invite; finish the actual upstream consent flow and require no new account/session.
2. Issue a one-use invite through the actual admin UI; open the same URL with `&inviteCode=<private code>`, finish consent, and require exactly one new member bound to the upstream stable subject. Do not log state, code, cookies, or client secrets.
3. Log out and log in again without an invite; require the existing member, not another account. A fresh second identity must fail when attempting the consumed invite.
4. Record callback HTTP status, resulting role, invite usage counts, cookie flags and WS status on the actual TLS origin. A 404 `oauth_provider_disabled` is a blocked gate, not successful invite enforcement.

Create actual proxy providers in the admin UI using the four supported adapters or the user's explicitly configured upstreams. Keep the bearer header in a private file as above, and make a private JSON request with a real `providerId`/`modelId`:

```sh
curl --fail --silent --show-error --no-buffer \
  --header @"$M2_PRIVATE_DIR/auth.headers" --json @"$M2_PRIVATE_DIR/chat.json" \
  "$M2_ORIGIN/api/proxy/chat/completions"
```

Require `start`, nonempty deltas, and exactly one terminal `done`; inspect the same response in the production UI for reasoning and citations when supported. Separately keep a stream active while disabling its member/revoking its device: require upstream abort, WS 4003, and failed refresh. Change only sharing during another active stream: allow its natural end and require the next request to return `403 model_not_allowed`. Use a controlled **HTTPS public** upstream to exceed one event/line 256 KiB and cumulative 16 MiB; require one `stream_budget_exceeded` and actual upstream disconnect. No synthetic credential, HTTP 401, stored reasoning fixture, or normalized error stream counts as successful model acceptance.

Check the search deadline against the **entire** request, including engine attempts and page fetches. At baseline the 8-second timer starts only after engine selection (`apps/server/src/search/routes.ts`), while `search/engines.ts` may spend 5 seconds per attempted engine. A page-phase timeout test alone cannot prove the requested whole-request limit.
