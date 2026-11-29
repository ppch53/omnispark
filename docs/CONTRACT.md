# OmniSpark 技术与安全接口契约规范（M0 v3 最终定稿候选）

> **本文档与 [`packages/shared/src/`](../packages/shared/src/index.ts) 严格一一对应**（已完整闭环 GPT §7 及 rev 6 全部 6 项阻断批注、Claude §8 及 rev 5 全部 4 项非阻断补充，以及用户拍板的 3 项产品决策）。

---

## 1. 范围边界（Non-Goals）与架构决策

### 1.1 明确不做的事（Non-Goals）
- 不做多轮自主 Agent 循环、MCP 工具调用、Skills 市场、本地终端沙盒。
- 不做向量数据库 / RAG 切片知识库（文档提问仅做轻量全文提取注入上下文）。
- 不做 iOS 端全局划词或 Share Extension（保证 SideStore 仅占 **1 个 App ID**）。

### 1.2 用户已拍板的 3 项关键取舍
1. **`direct` 直连模式 API Key 仅留本机**：遵守安全边界，`direct` 模式禁止向服务端上传 `apiKey`，凭据仅存于拥有者设备本地安全存储（Keychain / Keystore）。多端免重复录入统一推荐 `vps_proxy` 模式（VPS 加密托管、四端自动同步且免梯）；`direct` 通道后续可在 M2/M3 提供纯本地离线的加密二维码设备间导入导出（绝不经过服务器）。不使用 iCloud（SideStore 免费签名不支持 iCloud Entitlement 且不兼容 Android/Web）。
2. **macOS 签名稳定性（无付费 Apple 开发者账号）**：M3 CI 使用一张**固定自签代码签名证书**（存为 GitHub Actions Secret）签名 macOS `.dmg`，保证每次发版 `cdhash` 身份稳定，用户首次授予辅助功能权限后升级无需反复重授。
3. **流式回复跨设备同步粒度**：发消息时先同步一条 `status: 'streaming'` 占位，生成结束（`done` / `error`）后再同步完整终态，**不逐 token 跨设备广播**。

### 1.3 统一 REST 错误体与全局脱敏边界 (`packages/shared/src/common.ts`)
- 所有非 2xx HTTP 响应一律返回严格的 `ApiErrorSchema`：`{ error: { code, message, retryable?, retryAfterSec?, details? } }`。
- `message` 与 `details`（限定结构化标量/短数组）严禁包含上游原始错误正文、凭据/令牌片段或成员不可见的私有 URL。

---

## 2. 账号、认证、设备配对与会话失效边界 (`packages/shared/src/auth.ts`)

### 2.1 白名单 / 邀请制注册（默认关闭公开注册）
- 角色分为 `admin` 与 `member`。首次启动仅通过环境变量 `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_ACCESS_KEY` 原子引导唯一管理员账号。
- 公开注册默认彻底关闭。服务端仅允许：
  1. 已绑定身份 `(oauthProvider, stableSubject)` 登录（校验上游 `email_verified`）；
  2. 携带有效未过期未耗尽的邀请码（`POST /api/admin/invites`），在 SQLite `BEGIN IMMEDIATE` 事务中原子扣减 `used_count < max_uses` 完成首次注册；
  3. 管理员直接创建子号并一次性发放高熵（>=256-bit）Access Key。

### 2.2 两段式 OAuth 2.0（服务端中转 + 双段独立 PKCE/State 绑定）
为避免客户端内置 Client Secret 或受限于上游回调白名单，OAuth 拆分为**严格分离且精确绑定的两段**：

- **Leg A（Client <-> VPS）**：
  - **原生端（`redirect=app`）**：客户端生成 Leg A PKCE S256 (`clientCodeVerifier` / `clientCodeChallenge`) 与单次防 CSRF `clientState`（连同平台与 `appCallbackMode` 存入本地 Keychain 10 分钟），发起 `GET /api/auth/oauth/:provider/start`。回调目标必须精确匹配允许通道：
    - **Android**：优先可验证的 **HTTPS App Links**（`/.well-known/assetlinks.json` 证书指纹校验）；
    - **iOS（SideStore）**：由于重签 Team ID 动态变化无法使用 AASA，采用与 Bundle ID 一致的**反向域名自定义 Scheme**（如 `io.qzz.ppch.omnispark://auth/callback`），优先 `ASWebAuthenticationSession`，冷启动退回 `tauri-plugin-deep-link` 并入队；
    - **macOS**：RFC 8252 loopback（`http://127.0.0.1:<loopbackPort>`，精确核验启动时声明端口）或反向域名 Scheme。
  - Leg B 完成后，VPS 重定向回已绑定的 Leg A 精确回调，**仅交付 OmniSpark 签发的 60 秒单次兑换码 `code` + 原 `clientState`**（绝不下发上游令牌或长效 Session）。客户端核验本地发起态匹配后调用 `POST /api/auth/app/exchange { code, codeVerifier, deviceName, platform }`，服务端校验 `SHA256(codeVerifier) === clientCodeChallenge` 与单次消费后签发 `AuthTokenResponse`（含服务端权威 `deviceId`）。本地无匹配发起态时客户端必须拒绝回调。
  - **Web 端（`redirect=web`）**：服务端在 `start` 时生成绑定浏览器会话的 `HttpOnly; Secure; SameSite=Lax` 临时登录 Cookie，回调精确跳回 `PUBLIC_ORIGIN`，直接种下会话 Cookie 并完成登录。

- **Leg B（VPS <-> 上游 GitHub / Google）**：
  - VPS 在处理 `/start` 时独立生成单次 `upstreamState`（>=256-bit，10 分钟过期，在 SQLite 中与 Leg A 发起记录及 `provider` 一对一绑定）和服务端侧 PKCE S256 (`upstreamCodeVerifier` / `upstreamCodeChallenge`)；
  - 上游回调地址永远固定为唯一精确地址 `https://<PUBLIC_ORIGIN>/api/auth/oauth/:provider/callback`；
  - 收到上游回调后，服务端原子消费 `upstreamState`、核对 `provider` 与精确回调 URI、携带 `upstreamCodeVerifier` 与 `client_secret` 向上游换取身份并校验稳定 `subject` 与 `email_verified`。

### 2.3 Access Key 与设备配对码（含批准前预览）
- **Access Key**：服务端随机生成 >=256-bit 高熵密钥，仅创建/轮换时通过 `accessKeyOnce` 返回一次，服务端以 `HMAC-SHA256(ACCESS_KEY_PEPPER, key)` 哈希落盘，支持随时轮换与吊销。
- **6 位设备配对码（预检 + 显式确认）**：
  1. 新设备调 `POST /api/auth/device/start` 获取 6 位大写字母数字 `userCode`（剔除 `0/O/1/I`）与 >=256-bit `deviceCode`，严格 5 分钟服务端到期；**仅靠 `userCode` 永远无权领取令牌**。
  2. 已登录用户在信任设备上输入 `userCode`，客户端先调 **`POST /api/auth/device/preview`**（要求已鉴权 + 按账号与 IP 限流，如 10 次/分钟），回显待配对设备的 `deviceName`、`platform`、`requestedIpHint` 与到期时间（不改变状态、不签发令牌）。
  3. 用户核对无误后再显式调用 `POST /api/auth/device/decision { userCode, decision: 'approve' | 'deny' }`。
  4. 新设备按 `pollIntervalMs` 轮询 `POST /api/auth/device/poll { deviceCode }`，返回严格状态枚举 `pending | denied | expired | consumed | approved`；审批与首次兑换在 SQLite 事务内原子执行，并发轮询至多签发一个设备会话，后续返回 `consumed`。
  5. 限流：start（10 次/小时/IP）、preview（10 次/分钟/账号与 IP）、decision（5 次/分钟/账号）、poll（超频返 `429` + `Retry-After` / `retryAfterMs`）。

### 2.4 会话令牌刷新（Web vs 原生分离）、Web WS 票据与失效边界
- **原生 Bearer 刷新（`POST /api/auth/refresh`）**：请求体传 `NativeRefreshTokenRequestSchema ({ refreshToken })`，服务端原子轮换新一对短效 `accessToken`（15 分钟）与 `refreshToken`（30 天）并返回 `AuthTokenResponseSchema`。
- **Web Cookie 刷新（`POST /api/auth/web/refresh`）**：空请求体（`WebRefreshTokenRequestSchema`），依赖 `HttpOnly; Secure; SameSite=Lax` refresh Cookie + `Origin`/`Referer` + CSRF 自定义头校验，通过 `Set-Cookie` 轮换新 Cookie，响应体为 `WebSessionResponseSchema ({ expiresAt, deviceId, user })`（**绝不在 JSON 响应体暴露明文 token**）。Web 端所有写接口统一校验 `Origin` 与防 CSRF 头。
- **重用检测与令牌族撤销**：任一路径检测到已消费 `refreshToken` 重用时，立即原子吊销该 `deviceId` 的整个令牌族。
- **Web WS 票据**：浏览器 Cookie 会话调 `POST /api/auth/ws-ticket` 换取 30 秒有效、单次消费的 `ticket`，用于 WS 首帧 `{ type: 'auth', ticket }`（握手阶段校验 `Origin`）。
- **登出 / 吊销设备 / 管理员禁用用户后的失效边界**：
  - **HTTP REST**：服务端核验设备会话与用户状态表，立即返回 `401/403`；
  - **WebSocket**：服务端立即以 close code `4003` 主动断开受影响设备连接；
  - **进行中的 SSE 流**：用户被禁用或设备被吊销时，服务端通过 `AbortController` 立即中止关联流；若仅关闭共享渠道开关，已建立的流允许自然结束，下一次请求立即返回 `403 / model_not_allowed`。

---

## 3. 共享渠道隔离、全链路脱敏与统一 SSRF 出站防线 (`domain.ts`, `api.ts`)

### 3.1 严格渠道隔离与全出口脱敏
- `ProviderViewSchema` 为严格辨别联合类型 `OwnProviderView | SharedProviderView`（服务端白名单序列化）：
  - `OwnProviderView (isShared: false)`：拥有者自有渠道；`vps_proxy` 模式下以 `SERVER_ENCRYPTION_KEY`（AES-256-GCM）加密保管 Key；`direct` 模式严禁上传 `apiKey` 且禁止共享。
  - `SharedProviderView (isShared: true)`：**物理省略** `baseUrl`、`hasApiKey`、`apiKeyHint`、`sharedWithMembers`、`sharedModelIds`，强制 `routeMode: 'vps_proxy'`，`models` 仅含管理员授权的 `sharedModelIds` 子集。
- **权限边界**：`member` 对共享渠道仅允许查询脱敏列表与发起受限模型的 SSE 代理；禁止修改、删除、直连、探测模型列表或调用 `POST /api/providers/:id/test`（一律 `403`）。每次代理请求发起上游调用前实时重查归属/共享/模型授权。
- **全出口脱敏契约（覆盖 SSE、REST 错误/details、测试响应、日志、缓存与遥测）**：
  - 上游错误正文（如 OpenAI 401 回显 `sk-...xxxx`）、上游私有 `baseUrl` 与认证请求头**严禁透传**到 `NormalizedSseEvent(error)`、`ApiError.message`、`ApiError.details`、`TestProviderResponse`、前端缓存、服务端结构化日志及用量遥测（`usage_log` 仅记录 `userId / providerId / modelId / tokens / latencyMs / errorCode`）。
  - 服务端日志底座统一挂接凭据/URL 脱敏过滤器（正则抹除 `sk-*`、`AIza*`、`Bearer *`、`x-goog-api-key`、`x-api-key` 等）；解密后的 Key 仅在单次出站请求的局部作用域内存活，**禁止写入任何内存/磁盘缓存**。

### 3.2 统一 SSRF 出站防线与部署层隔离
- 所有受输入影响的外部出站请求（各角色 `vps_proxy`、渠道测试、搜索 `fetchTopPages` 等）**必须共用同一个受控出站客户端**（`undici` `Agent` + 自定义 `connect.lookup`）：
  1. **直接 IP 目标与域名同等拦截**：URL 规范化后，拒绝 `userinfo`（`user:pass@`）、仅允许 `https:`（端口 443 或显式安全端口白名单）；**若主机本身是 IPv4/IPv6 字面量（含压缩/映射形式），直接执行同一套公网 IP 判定并拦截**，绝不因跳过 DNS 查询而绕过。
  2. **全量 DNS 校验与连接绑定**：对域名校验返回的**全部 A/AAAA 记录**，任一记录命中非公网网段即整体拒绝；随后直接向已校验 IP 建立 TCP 连接并保留原主机名 TLS SNI/证书校验（防 DNS Rebinding）。拦截网段包含：
     - IPv4：`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8`、`169.254.0.0/16`、`172.16.0.0/12`、`192.0.0.0/24`、`192.168.0.0/16`、`198.18.0.0/15`、`224.0.0.0/4`、`240.0.0.0/4`、`255.255.255.255/32`；
     - IPv6：`::/128`、`::1/128`、`fc00::/7`、`fe80::/10`、`ff00::/8`、IPv4 映射 `::ffff:0:0/96`、NAT64 `64:ff9b::/96` 及 Docker 内网段。
  3. **重定向策略**：默认 `redirect: 'manual'` 禁止自动重定向；搜索抓页确需跟随时最多 3 跳，每跳重走完整 SSRF 校验并剥离敏感请求头。
  4. **通用出站资源预算（含 SSE 数据量上限与超限中止）**：所有外部出站均强制限制连接超时（5s）、全局与单用户并发上限（单用户并发外部请求 <= 6、全局 <= 64）与数据量上限：
     - 渠道测试/模型列表：响应体 <= 1 MiB；
     - 搜索单页抓取：响应体 <= 2 MiB 且单页 5s / 整次 8s 超时；
     - 上游 SSE 流（`SSE_STREAM_LIMITS`）：空闲超时 120s、总时长上限 10 分钟、**单事件/单行上限 256 KiB、累计接收字节上限 16 MiB**；任一字节预算超限时，服务端立即通过 `AbortController` 断掉上游连接，向下游发出唯一终止帧 `{ type: 'error', code: 'stream_budget_exceeded', message: 'Upstream stream size limit exceeded', retryable: false }` 并关闭流（M2 须用受控上游验证超限即中止）。
  5. **部署层出站隔离**：`deploy/docker-compose.yml` 将 `searxng` 置于无外网暴露的专用 `internal` 网络；后端容器通过防火墙/出站策略阻断宿主机元数据（`169.254.169.254`）与宿主私网，仅允许访问明确配置的固定内部 `SEARXNG_INTERNAL_URL`（使用独立内部 HTTP 客户端，**绝不向通用外部出站校验器开放任何内网例外**）。
  6. **代理传图禁用外部 URL**：`ProxyChatMessage` 仅接受同属主 `ready` 状态 `attachmentIds`。

---

## 4. 同步状态机、世代重置 (`syncEpoch`)、7 天墓碑与 WS 协议 (`sync.ts`, `ws.ts`)

### 4.1 同步世代 (`syncEpoch`)、增量/全量双路径与零泄露拒绝语义
- 数据库元数据表维护全局世代标识 **`syncEpoch`**（UUID），在首次建库与**每次从 R2 快照恢复上线前强制轮换为全新值**，彻底解决快照回滚导致 `localCursor > latestCursor` 无法察觉的问题。
- 每个用户维护独立单调序列 `user_sync_seq`，在 SQLite `BEGIN IMMEDIATE` 事务中每写入一行分配唯一 `version`。
- **Pull (`GET /api/sync/pull?mode=delta|full&syncEpoch=&snapshotCursor=&cursor=&limit=`) 双模式路径**：
  1. **增量模式 (`mode=delta`，默认)**：校验 `syncEpoch === server.syncEpoch` 且 `minValidCursor <= cursor <= serverLatestCursor`。任一不满足即返回 `resetRequired: true`（空变更页 + 当前 `syncEpoch` / `minValidCursor`）；满足则按 `version > cursor ORDER BY version LIMIT limit` 且单页软上限 ~1 MiB 返回增量（同一分页内孤儿消息须暂存）。
  2. **全量快照分页模式 (`mode=full`，独立于 `minValidCursor` 拦截，绝不死循环)**：用于新设备首次同步或重置后全量恢复：
     - 第 1 页请求 `mode=full&cursor=0`（**不检查 `cursor < minValidCursor`**），服务端锁定 `snapshotCursor = serverLatestCursor`（必然 `>= minValidCursor`），仅分页返回活跃记录（`deleted_at IS NULL AND (expires_at IS NULL OR expires_at > serverNow)` 且 `version > cursor AND version <= snapshotCursor`），单页软上限 ~1 MiB；
     - 第 2..N 页携带服务端返回的 `syncEpoch`、`snapshotCursor` 与上一页 `nextCursor` 继续翻页；若翻页中途发生快照恢复导致 `syncEpoch` 轮换，服务端返 `resetRequired: true` 让客户端从第 1 页重启；
     - 末页（`hasMore = false`）强制返回 `nextCursor = snapshotCursor`（即使当前活跃记录为 0 条也立即完成且 `nextCursor >= minValidCursor`）；客户端落盘 `(localEpoch = syncEpoch, localCursor = nextCursor)` 后无缝切回 `mode=delta` 补齐翻页期间新增变更。
- **Push (`POST /api/sync/push`)**：
  - **双维度旧批次门禁（零写入、零推进游标）**：请求体必填 **`syncEpoch`** 与 **`lastSyncedCursor`**（客户端基准游标）：
    - 若 `req.syncEpoch !== server.syncEpoch` → 拒绝整批并返回 **`409 sync_epoch_mismatch`**（拦截快照恢复前的旧世代批次）；
    - 若 `req.lastSyncedCursor < server.minValidCursor` 或 `req.lastSyncedCursor > serverLatestCursor` → 拒绝整批并返回 **`409 sync_cursor_stale`**（拦截 30 天墓碑 GC 前同世代离线旧批次，杜绝旧批次零感知写入复活已 GC 墓碑）。
  - 仅接受严格白名单 Patch（`ConversationPatchSchema`、`MessagePatchSchema`、`UserPreferencesPatchSchema`），拒绝客户端传入 `expiresAt`、`promotedAt`、`purgedAt`、`version` 或原始 `r2Key`。
  - **不可变、新建/更新分离与服务端掌控规则**：
    - `baseVersion === null` 严格为 **CREATE-ONLY**（目标 ID 若在库中已存在——含墓碑或他人行——一律以 `conflict`/`forbidden` 拒绝，绝不复活墓碑）；
    - `baseVersion !== null` 严格为 **UPDATE-ONLY**（目标行若不存在——含已被 30 天 GC 物理移除的行——一律以 `reason: 'not_found', current: null` 拒绝，绝不重建复活）；
    - `Message.conversationId` 创建后**严禁修改**（修改既有消息的 `conversationId` 一律以 `reason: 'invalid'` 拒绝）；
    - 新建 `selection` 时由服务端权威赋 `expiresAt = serverNow + SELECTION_TTL_MS`；禁止通过 push 在 `selection` <-> `chat` 间互转；
    - **服务端到期即刻生效**：一旦 `serverNow >= expiresAt`（即使尚未到每小时清理点），服务端立即停止对该划词会话及其消息的读取、写入、续聊与附件 URL 签发（写入返回 `rejected[].reason = 'expired'`，续聊返回 `410`）；
    - **墓碑不可撤销（防复活）**：一旦会话或消息进入墓碑（`deletedAt != null` 或 `purgedAt != null`），任何离线旧批次推送（包括尝试将 `deletedAt` 置回 `null` 或复用旧 ID 重建）一律拒绝，绝不复活记录。
  - **拒绝项零泄露（`SyncRejectedItemSchema`）**：
    - `reason` 为 `'forbidden'`、`'not_found'`、`'invalid'` 或 `'expired'` 时，**强制 `current: null`**（绝不在越权拒绝中泄露他人数据，也不回显已过期内容）；
    - 仅同属主有效记录发生 `baseVersion` 版本冲突（`reason: 'conflict'`）时返回服务端权威 `current` 副本（Message 正文以服务端为准；Conversation `title`/`pinned` 取钳制时间戳 `min(client.updatedAt, serverNow + 60s)` 较新值；删除优先于修改）。`UserPreferences` M1 为整文档 LWW。
  - **24h 幂等重放服从即时到期规则**：`(userId, 'sync:push', idempotencyKey)` 保存请求体 SHA-256 哈希与精简结果引用（**不缓存原始 `current` 内容快照**）24 小时；同键异体返 `409 idempotency_key_reused`；同键同体重放时不推进游标、不发新广播，且对原 `conflict` 引用**在重放当下实时复核当前库状态与 `expiresAt`**：若目标记录现已到期或进入墓碑，强制降级返回 `{ reason: 'expired' | 'not_found', current: null }`，绝不借 24h 幂等缓存回显已到期内容。
  - **游标推进**：`SyncPushResponse.latestCursor` 仅供回执参考，客户端游标只能由 pull 或 `sync:delta` 推进；服务端提交后向该用户**所有** WS 连接（含发起者）广播 `sync:delta`。

### 4.2 7 天划词墓碑清理、30 天 GC、快照恢复重置与原子续聊
- **定时清理（每小时 + 任何 R2 快照恢复对外提供服务前必跑）**：在单一 SQLite 事务内删除所有 `type='selection' AND expires_at <= serverNow` 的消息、将孤儿 R2 对象入队 `r2_delete_outbox`，并将过期会话转为带游标墓碑（`title = ""`、`deletedAt = serverNow`、`purgedAt = serverNow`、递增 `version`）。
- **快照恢复与 30 天墓碑 GC 后的重置语义**：
  1. 从 R2 快照恢复时，服务端在开放 HTTP/WS 流量前必须依次执行：① 运行到期清理任务；② **轮换新 `syncEpoch`**；③ 清理 24h 幂等缓存表（防旧世代缓存误放行）。
  2. 所有墓碑保留 30 天（`TOMBSTONE_RETENTION_MS`）后由 GC 物理清除并推进 `minValidCursor`。
  3. 客户端一旦触发重置条件（`localEpoch !== syncEpoch`、`localCursor < minValidCursor`、`localCursor > latestCursor`、`pull` 返 `resetRequired: true` 或 `push` 返 `409 sync_epoch_mismatch / sync_cursor_stale`），必须：① 清空本地同步缓存并**清空/隔离所有旧待发离线队列**（绝不自动重放旧批次复活记录）；② 调用独立全量路径 **`GET /api/sync/pull?mode=full&cursor=0`** 完整拉取所有分页直至 `hasMore = false`；③ 保存服务端返回的 `(syncEpoch, nextCursor)` 后恢复正常增量同步。
- **原子续聊 (`POST /api/selections/:id/promote`)**：在单一事务中校验归属、非墓碑且 `expires_at > serverNow` 后原子转正（`type='chat', expires_at=NULL, promoted_at=serverNow, version=+1`）。已是 `chat` 幂等返回 `200`；本人划词已过期返回 `410 selection_expired`；不存在/他人/墓碑返回 `404`。

### 4.3 WebSocket 协议 (`/ws`)
- 首帧 5 秒内完成 `{ type: 'auth', token | ticket }` 鉴权（禁止 URL Query 传令牌）；心跳每 25 秒 `ping`、60 秒空闲断开；关闭码 `4001`/`4003`/`4009`。
- **`auth:ok` 建连后同步规则**：收到 `auth:ok ({ syncEpoch, latestCursor, minValidCursor, serverTime })` 后，客户端立即核对本地 `(localEpoch, localCursor)`：
  1. 若 `localEpoch !== syncEpoch` **或** `localCursor < minValidCursor` **或** `localCursor > latestCursor` → 触发 §4.2 全量重置流程（清缓存 + 丢弃/隔离旧待发批次 + 走 **`GET /api/sync/pull?mode=full&cursor=0`** 全量分页拉取直至结束）；
  2. 否则若 `localCursor < latestCursor` → 立即调用 `GET /api/sync/pull?mode=delta&syncEpoch=<syncEpoch>&cursor=<localCursor>` 补齐离线增量。
- `sync:delta` 携带 `fromCursor`；若 `fromCursor !== localCursor` 则丢弃并立即走 `mode=delta` pull；超 256 KiB 改发 `sync:hint`。
- iOS SideStore 无后台常驻，切回前台必须重连 WS 并按上述 `auth:ok` 规则补齐。

---

## 5. 模型流式代理、共用适配器与单步联网搜索 (`api.ts`)

### 5.1 四大上游适配器（M1 下沉至 `packages/shared/src/llm/`）
- Claude 在 M1 于 `packages/shared/src/llm/` 实现纯 TypeScript、零 Node 依赖的 `buildUpstreamRequest(kind, req)` 与 `parseUpstreamStream(kind)`，覆盖 `openai_compatible`、`gemini`、`anthropic`、`openrouter`，由后端代理与前端直连共同复用（路径、头、消息规整、思考/引用/usage/finishReason 映射均按统一契约执行；Gemini Key 放 `x-goog-api-key` 请求头禁止拼 `?key=`）。
- 归一化 SSE：`data: <json>\n\n`，首帧 `start`，每 15s `: ping\n\n`，响应头禁用缓存与压缩；执行 `SSE_STREAM_LIMITS`（单事件 <= 256 KiB、累计 <= 16 MiB、空闲 120s、总时长 10 分钟），超限立即中止上游并下发 `stream_budget_exceeded` 终止事件；每个流以且仅以一个 `done` 或 `error` 终止；建流前失败返非 2xx `ApiError` JSON。前端须支持正文结束后抵达的 `citation`（如 Gemini `groundingMetadata`，`domain` 取 `web.title`）。

### 5.2 单步免 Key 联网搜索 (`POST /api/search`)
- Compose 内网 SearXNG（`search.formats: [html, json]`、`public_instance: false`、关闭面向后端 limiter、引擎 `bing, duckduckgo, brave, startpage, wikipedia` 及中文 `baidu, sogou`），故障或 0 结果可自动降级至已配置的 Tavily / Bocha。
- `fetchTopPages` 经 §3.2 统一 SSRF 校验，仅 `text/html`、<= 2 MiB、单页 5s / 整次 8s 预算；`contextMarkdown` 以明确分隔符包裹并标注“不可信网页摘录，仅供参考”。按用户限流（20 次/分钟）。

---

## 6. 富文本 XSS 防护、R2 不可变附件状态机与备份 (`rich-text.ts`, `api.ts`)

### 6.1 富文本预检与渲染安全
- **输入 `richDocJson`**：`RichDocJsonSchema` 通过 `.pipe()` 先执行非递归迭代预检 `preflightRawRichDoc`（禁止原型污染键、深度 <= 12、节点 <= 2000、体积 <= 256 KiB），拦截超限载荷后再进入 `StrictRichDocObjectSchema` 递归白名单解析并**返回规范化后的输出对象**（例如 `{ type: 'doc' }` 规范化返回 `{ type: 'doc', content: [] }`）。写入、同步恢复与渲染入口均须校验并使用规范化返回值。
- **输出渲染**：Markdown 禁 raw HTML 与 `dangerouslySetInnerHTML`，外链限 `https:/http:/mailto:` + `rel="noopener noreferrer"`，禁加载未授权远程图片；KaTeX 强制 `trust: false`、`maxExpand: 500`、`throwOnError: false`。Web 与 Tauri WebView 均启用严格 CSP；Tauri 分窗口最小 capability。

### 6.2 R2 不可变对象生命周期（杜绝预签名 PUT 重用覆盖 TOCTOU）
1. **Presign (`POST /api/attachments/presign`)**：按 `kind` 严格校验 MIME 白名单（图片仅 `png/jpeg/webp/gif`，文档仅 `pdf/docx/txt/md`，禁止 `svg/html`），创建 `status = 'pending'` 记录，并仅签发指向**临时暂存键 `users/{userId}/uploads/{attachmentId}`** 的 5 分钟单次 PUT URL（绑定 `Content-Length` 与 `Content-Type`）。
2. **原子确认与不可变固化 (`POST /api/attachments/:id/complete`)**：
   - 在 SQLite 事务内以原子状态抢占（`WHERE id=:id AND user_id=:me AND status='pending'`）防并发重复确认；
   - 服务端从暂存键**读取实际对象字节**（不仅信任申报元数据），核验真实字节长度 <= 15 MiB、文件头部魔数（PNG/JPEG/WebP/GIF/PDF/ZIP-DOCX/UTF-8 文本）与可选 SHA-256，对文档执行受限全文提取（DOCX 解压防炸弹 <= 30 MiB、超时 5s、提取 <= 120k chars）；
   - 校验通过后，服务端将**已验证的精确字节/ETag 拷贝固化到不可变最终路径 `users/{userId}/attachments/{attachmentId}`**（条件写入防覆盖），删除临时暂存对象，再将数据库记录置为 `status = 'ready'`。即使客户端持有未过期的预签名 PUT URL 再次上传，也永远无法篡改最终 `ready` 对象！
3. **读取与清理**：`MessagePatch` 与 `ProxyChatMessage` 仅允许引用同属主 `ready` 附件；`GET /api/attachments/:id/url` 签发短效只读 GET URL（期限 <= `min(5 分钟, 关联划词 expiresAt - now)`，已过期划词直接拒绝），文档加 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`。孤儿与超时未完成暂存对象（>24h）经 `r2_delete_outbox` 删除前复核活跃引用数为 0 后异步回收。
4. **SQLite 加密快照备份**：每 6 小时在线一致性快照 + `gzip` + `AES-256-GCM` 上传 R2（保留 30 份）；快照恢复上线前必须先执行一次到期清理任务。

---

## 7. Tauri v2 三端原生桥接契约 (`packages/shared/src/tauri-ipc.ts`)

- **通用约定**：带参命令统一单参数 `invoke(cmd, { payload })`（Rust `#[serde(rename_all = "camelCase")]`）；错误返 `NativeErrorSchema`；窗口标签 `TAURI_WINDOWS = { MAIN: 'main', SELECTION: 'selection' }`。
- **单一队列唤醒信号（防重复消费）**：`android_process_text`、`oauth_callback`、`open_conversation` 三类意图统一由原生先入队，**仅 emit `native://intent-queued`** 提醒前端调用 `take_pending_native_intents()` 并按 `id` 去重消费；瞬态 UI 事件（`selection-toolbar-show` / `selection-window-hidden` / `mac-permission-changed`）不入队，直接定向 `emit_to`。
- **划词续聊调用顺序**：① 前端先调用 `POST /api/selections/:id/promote`；② 收到 `200 OK` 后调用 `promote_selection_to_main_window({ payload: { conversationId } })`；③ 原生层隐藏划词浮窗、显示激活主窗口，并向主窗口入队 `open_conversation` 意图 + emit `native://intent-queued`。
- **macOS 划词小工具条**：`tauri-nspanel` 2.x + 非 Sandbox DMG + CI 固定自签证书稳定 `cdhash`；逻辑桌面坐标（主屏左上原点、y 向下），原生负责定位与多屏 `workArea` 钳制；安全输入/密码框/App 内选区不采集，默认黑名单含终端与 1Password/钥匙串访问，剪贴板兜底按 `changeCount` 恢复；提供 `get_mac_permissions` / `open_mac_accessibility_settings`。
- **Android `ACTION_PROCESS_TEXT`**：双 `<activity-alias>` 映射 `presetId`（`translate`/`explain`），支持 `readOnly`、`truncated` 与 `dismiss_android_sheet { replacementText? }`；M3 初期验证独立透明 Activity 与 `MainActivity + get_launch_context` 双方案（IPC 契约不变）。
- **iOS (SideStore)**：单 Bundle ID、无 Share Extension；`PlatformCapabilities` 标明 `supportsGlobalSelection: false`、`supportsBackgroundSync: false`。
