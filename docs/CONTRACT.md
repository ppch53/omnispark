# OmniSpark 技术与安全接口契约规范（M0 v2 修订定稿候选）

> **本文档与 [`packages/shared/src/`](../packages/shared/src/index.ts) 严格一一对应**（已完整吸收 GPT §7 独立安全复核与 Claude §8 后端/原生复核全部 P0/P1 修订要求，以及用户拍板的 3 项产品决策）。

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

### 1.3 统一 REST 错误体 (`packages/shared/src/common.ts`)
- 所有非 2xx HTTP 响应一律返回 `ApiErrorSchema`：
  `{ error: { code: string, message: string, retryable?: boolean, retryAfterSec?: number, details?: unknown } }`。

---

## 2. 账号、认证、设备配对与会话失效边界 (`packages/shared/src/auth.ts`)

### 2.1 白名单 / 邀请制注册（默认关闭公开注册）
- 角色分为 `admin` 与 `member`。首次启动仅通过环境变量 `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_ACCESS_KEY` 原子引导唯一管理员账号。
- 公开注册默认彻底关闭。服务端仅允许：
  1. 已绑定身份 `(oauthProvider, stableSubject)` 登录（校验上游 `email_verified`）；
  2. 携带有效未过期未耗尽的邀请码（`POST /api/admin/invites`），在 SQLite `BEGIN IMMEDIATE` 事务中原子扣减 `used_count < max_uses` 完成首次注册；
  3. 管理员直接创建子号并一次性发放高熵（>=256-bit）Access Key。

### 2.2 OAuth 2.0（服务端中转 + PKCE S256）
- **四端统一由 VPS 中转上游 OAuth**，避免客户端内置 Client Secret 或受限于上游回调白名单：
  1. 发起端生成 PKCE S256 `codeVerifier` / `codeChallenge` 及绑定发起会话/设备与 provider 的短效单次 `state`，跳转 `GET /api/auth/oauth/:provider/start`；
  2. 上游回调至 `https://<PUBLIC_ORIGIN>/api/auth/oauth/:provider/callback`，服务端核验 `state`、向 GitHub/Google 换取身份并完成白名单/邀请校验；
  3. Web 端设置 `HttpOnly; Secure; SameSite=Lax` Cookie，所有写请求校验 `Origin`/`Referer` 与自定义防 CSRF Header（如 `X-OmniSpark-CSRF: 1` 或 Double-Submit Token）；
  4. 原生端由服务端重定向回客户端，仅携带 **OmniSpark 自签发的 60 秒单次兑换码 `code`** 与原 `state`（绝不把上游令牌或长效 Session 放进 URL）；客户端随后调用 `POST /api/auth/app/exchange { code, codeVerifier, deviceName, platform }` 换取 `AuthTokenResponse`（含服务端权威签发的 `deviceId`）。
- **各原生端回调通道与冷启动安全**：
  - **Android**：优先使用可验证的 **HTTPS App Links**（配合 `/.well-known/assetlinks.json` 证书指纹校验）。
  - **iOS（SideStore）**：由于 SideStore 重签会导致 Team ID 动态变化、无法部署固定 AASA Universal Link，采用**反向域名自定义 Scheme**（与 Bundle ID 一致，如 `io.qzz.ppch.omnispark://auth/callback`），优先使用 `ASWebAuthenticationSession`，冷启动退回 `tauri-plugin-deep-link` 并进入统一 `take_pending_native_intents` 队列；发起端将 `codeVerifier` 与 `state` 存入 Keychain（10 分钟过期），回调无匹配本地发起态时一律拒绝。
  - **macOS**：采用 RFC 8252 loopback（`http://127.0.0.1:<随机端口>`）或反向域名 Scheme（M3 二选一）。

### 2.3 Access Key 与设备配对码（Device Code）
- **Access Key**：服务端随机生成 >=256-bit 高熵密钥，仅创建/轮换时通过 `accessKeyOnce` 返回一次，服务端以 `HMAC-SHA256(ACCESS_KEY_PEPPER, key)` 哈希落盘，支持随时轮换与吊销。
- **6 位设备配对码**：
  - 6 位大写字母数字 `userCode`（服务端生成时推荐剔除 `0/O/1/I`）与高熵 >=256-bit `deviceCode` 分离，严格 5 分钟服务端过期；**仅靠 `userCode` 永远无权领取令牌**。
  - 必须由已认证用户在信任设备上核对设备名/平台后显式调用 `POST /api/auth/device/decision`（`approve` | `deny`）。
  - 并发审批与轮询兑换在 SQLite 事务内原子执行，至多签发一个设备会话，重复轮询返回 `consumed`。
  - 限流：按源 IP、设备、`deviceCode` 与审批账号分别限速（如 start 10次/小时/IP，approve 5次/分钟/账号，poll 遵守 `pollIntervalMs`，超限返回 HTTP `429` + `Retry-After`）。

### 2.4 会话令牌轮换、Web WS 票据与失效边界
- 短效 `accessToken`（15 分钟）+ 轮换型 `refreshToken`（30 天）；`POST /api/auth/refresh` 原子签发新一对令牌并废弃旧 `refreshToken`；检测到已消费 `refreshToken` 重用时，**立即吊销该设备的整个令牌族**。
- **Web 端 WS 鉴权衔接**：浏览器 Cookie 会话调用 `POST /api/auth/ws-ticket` 换取 30 秒有效、单次消费的 `ticket`，经 WS 首帧 `{ type: 'auth', ticket }` 完成鉴权（握手阶段同时严格校验 `Origin`）。
- **登出 / 吊销设备 / 管理员禁用用户后的失效边界**：
  - **HTTP REST**：服务端校验会话/设备/用户状态表，立即返回 `401/403`；
  - **WebSocket**：服务端立即以 close code `4003` 主动断开受影响设备连接；
  - **进行中的 SSE 流**：若用户被禁用或设备会话被吊销，服务端通过 `AbortController` 主动中断关联流；若仅是管理员关闭渠道共享开关，已建立的流允许正常结束，下一次请求立即返回 `403/model_not_allowed`（见 §2.5）。

---

## 3. 共享渠道隔离与统一 SSRF 出站防线 (`packages/shared/src/domain.ts`, `api.ts`)

### 3.1 严格区分自建渠道与共享渠道视图
- `ProviderViewSchema` 为严格辨别联合类型 `OwnProviderView | SharedProviderView`（字段白名单序列化）：
  - `OwnProviderView (isShared: false)`：返回拥有者自己的渠道元数据；`vps_proxy` 模式下服务端以 `SERVER_ENCRYPTION_KEY`（AES-256-GCM）加密保管 Key；`direct` 模式禁止向服务端提交 `apiKey` 且禁止开启 `sharedWithMembers`。
  - `SharedProviderView (isShared: true)`：**物理省略** `baseUrl`、`hasApiKey`、`apiKeyHint`、`sharedWithMembers`、`sharedModelIds`，`routeMode` 锁定为 `'vps_proxy'`，`models` 仅包含管理员在 `sharedModelIds` 中显式授权的子集。
- **全操作权限校验与报错脱敏**：
  - 所有渠道读取、修改、测试、模型拉取与 SSE 代理均按当前会话主体校验归属/共享开关/模型 ID/功能能力，在真正发起上游请求前实时重新查库取凭据。
  - 上游报错原文（如 OpenAI 401 回显部分 Key `sk-…xxxx`）在写入服务端日志前必须脱敏，返回给客户端的 `error` 事件仅使用 `NormalizedSseErrorCode` 枚举与脱敏提示。

### 3.2 统一 SSRF 出站安全边界
- 所有受外部或用户输入影响的服务端出站请求（含各角色 `vps_proxy`、渠道连通测试、搜索 `fetchTopPages` 抓页等）**必须共用同一个受控出站客户端**（基于 `undici` `Agent` + 自定义 `connect.lookup`）：
  1. 规范化 URL，拒绝 `userinfo`（`user:pass@`）；默认仅允许 `https:`（端口 443 或白名单安全端口，无例外开放内网目标）。
  2. 校验 DNS 解析返回的**全部 A/AAAA 记录**，拦截一切非公网与特殊网段：
     - IPv4：`0.0.0.0/8`、`10.0.0.0/8`、`100.64.0.0/10`、`127.0.0.0/8`、`169.254.0.0/16`、`172.16.0.0/12`、`192.0.0.0/24`、`192.168.0.0/16`、`198.18.0.0/15`、`224.0.0.0/4`、`240.0.0.0/4`、`255.255.255.255/32`；
     - IPv6：`::/128`、`::1/128`、`fc00::/7`、`fe80::/10`、`ff00::/8`、IPv4 映射 `::ffff:0:0/96`、NAT64 `64:ff9b::/96` 及 Docker 容器网络。
  3. **连接绑定（防 DNS Rebinding）**：直接向已校验通过的 IP 建立 TCP 连接，同时保持原主机名的 TLS SNI 与证书校验。
  4. **重定向策略**：默认 `redirect: 'manual'` 禁止自动重定向；搜索抓页确需跟随时最多 3 跳，每跳重走完整 SSRF 校验且剥离全部敏感请求头。
  5. **SearXNG 通道完全隔离**：通过独立、固定读取 `SEARXNG_INTERNAL_URL` 的内部客户端访问，绝不在通用出站校验器中给内网留后门。
  6. **代理传图禁用外部 URL**：`ProxyChatMessage` 只接受 `attachmentIds`（由服务端核验属主并从 R2 读取转码），彻底消除传图 SSRF。

---

## 4. 数据模型、7 天划词墓碑、同步与 WebSocket 协议 (`packages/shared/src/sync.ts`, `ws.ts`)

### 4.1 单调递增 `version`、冲突合并与服务端权威字段
- 每个用户维护独立单调序列 `user_sync_seq`，在 SQLite `BEGIN IMMEDIATE` 事务中每写入一行分配唯一 `version`（单次 pull 分页绝不会将同一版本号拆页）。
- **Pull (`GET /api/sync/pull?cursor=&limit=`)**：按 `version > cursor ORDER BY version LIMIT limit` 并加 ~1 MB 单页字节软上限返回；响应含 `nextCursor`、`minValidCursor`、`resetRequired`、`serverTime`、`hasMore`。若客户端 `cursor < minValidCursor`（落后超过 30 天墓碑保留期），服务端返回 `resetRequired: true`（或 HTTP `410 cursor_expired`），客户端清空本地缓存后全量重拉。同一分页内若消息先于所属会话到达，客户端必须暂存孤儿消息而非丢弃报错。
- **Push (`POST /api/sync/push`)**：
  - 仅接受严格白名单 Patch（`ConversationPatchSchema`、`MessagePatchSchema`、`UserPreferencesPatchSchema`），拒绝客户端传入 `expiresAt`、`promotedAt`、`purgedAt`、`version` 或原始 `r2Key`。
  - 禁止通过 push 在 `selection` 与 `chat` 之间互转；新建 `selection` 时由服务端权威计算 `expiresAt = serverNow + SELECTION_TTL_MS`。
  - 所有 upsert 严格校验属主（`WHERE user_id = :me`）；若客户端生成的 UUIDv7/ULID 已被他人占用，返回 `rejected[].reason = 'forbidden'`。
  - **冲突合并**：实体携带 `baseVersion`（新建为 `null`）；若服务端 `version > baseVersion`：Message 正文以服务端为准、Conversation 的 `title`/`pinned` 按钳制后时间戳取新（`min(client.updatedAt, serverNow + 60s)`）、删除优先于修改；被拒或冲突项在 `rejected[]` 返回权威 `current` 副本供客户端对账。`UserPreferences` 在 M1 采用整文档 LWW（已知限制：两台设备同时改不同偏好项时后写覆盖前写）。
  - **幂等键**：作用域 `(userId, operation, idempotencyKey)` 保存请求体 SHA-256 哈希与响应 24 小时；同键同体原样返回且**不推进游标、不发新广播**；同键异体返回 `409 idempotency_key_reused`。
  - **游标推进铁律**：`SyncPushResponse.latestCursor` 仅供回执参考，**客户端绝不可直接将其设为本地 `lastCursor`**。服务端提交事务后向该用户的**所有** WS 连接（含发起者）广播 `sync:delta`；若 WS 离线，客户端在 push 后立即执行一次 pull 推进游标。

### 4.2 7 天划词自动墓碑清理与原子续聊
- **定时清理任务（每小时 + 快照恢复启动前必跑）**：在单一 SQLite 事务内：
  1. 删除所有过期 `selection` 会话下的消息，并将孤儿附件 R2 key 写入 `r2_delete_outbox` 异步重试删除（删除前复核活跃引用数为 0）；
  2. 将过期会话保留为带游标墓碑：`title = ""`、`deletedAt = serverNow`、`purgedAt = serverNow`、递增 `version`。
  3. 墓碑（含手动删除）保留 30 天后 GC 并推进 `minValidCursor`。
  4. 客户端在本地同时根据 `expiresAt <= serverNow` 即时隐藏过期条目（不等每小时定时任务）。
- **一键续聊转正 (`POST /api/selections/:id/promote`)**：
  - 原子执行：`UPDATE conversations SET type='chat', expires_at=NULL, promoted_at=:now, version=:v WHERE id=:id AND user_id=:me AND type='selection' AND deleted_at IS NULL AND expires_at > :now`。
  - 返回语义：已是 `chat` 幂等返回 `200`（双端同时点续聊皆成功）；本人划词已过 `expiresAt`（即使尚未清理）返回 `410 selection_expired`；不存在、他人资源或已墓碑化返回 `404`。

### 4.3 WebSocket 协议 (`/ws`)
- 首帧 5 秒内必须完成 `{ type: 'auth', token | ticket }` 鉴权（禁止放 URL Query）；客户端每 25 秒发 `ping`，服务端 60 秒空闲断开；关闭码 `4001`（未认证/超时）、`4003`（吊销/禁用）、`4009`（同设备新连接顶替）。
- `sync:delta` 必须携带 `fromCursor`（不含）；客户端发现 `fromCursor !== localCursor` 时丢弃该帧并立即 pull 补缺口；单次增量超 256 KiB 改发 `{ type: 'sync:hint', latestCursor }`。
- **iOS SideStore 后台说明**：免费签名无 APNs 后台常驻，App 退后台后 WS 会被挂起，“毫秒同步”仅在前台生效；回到前台时客户端必须自动重连并执行一次 pull。

---

## 5. 模型流式代理、共用适配器与单步联网搜索 (`packages/shared/src/api.ts`)

### 5.1 四大上游适配器（M1 下沉至 `packages/shared/src/llm/`）
- Claude 在 M1 于 `packages/shared/src/llm/` 实现纯 TypeScript、零 Node 依赖的 `buildUpstreamRequest(kind, req)` 与 `parseUpstreamStream(kind)`，覆盖全部 4 类渠道（`openai_compatible`、`gemini`、`anthropic`、`openrouter`），由**服务端代理和客户端直连共同复用**：
  - 路径与认证约定：`openai_compatible` 追加 `/chat/completions`；`openrouter` 默认 `https://openrouter.ai/api/v1`；`anthropic` 追加 `/v1/messages` + `anthropic-version` 头（强制填充 `max_tokens`，开启 thinking 时禁传 temperature 且 `max_tokens > budget`）；`gemini` 追加 `/v1beta/models/{model}:streamGenerateContent?alt=sse`，Key 放 `x-goog-api-key` 请求头（**禁止拼 `?key=`**）。
  - 统一消息规整：`system` 合并置顶；连续同角色合并；Gemini `assistant` -> `model`；`reasoning.effort` 按各家字段映射。
  - **归一化 SSE 事件流**：`data: <json>\n\n`（不用 `event:`），首帧 `start`，每 15 秒 `: ping\n\n` 保活，响应头 `Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no` 关闭压缩；`usage` 聚合后至多在 `done` 前发一次；流**以且仅以一个** `done`（含 `finishReason`）或 `error`（含枚举 `code` 与 `retryable`）终止；流建立前失败直接返非 2xx `ApiError` JSON。
  - **思考与引用归口**：Anthropic `thinking_delta`、OpenAI/DeepSeek `reasoning_content`、OpenRouter `reasoning`、内联 `<think>`、Gemini `thought: true` 均归一为 `reasoning_delta`；各家引用去重编号为 `citation`（前端须兼容正文结束后才抵达的 Gemini `groundingMetadata` citation，其 `domain` 取 `web.title`）。
  - 客户端断连时服务端立即 `AbortController` 终止上游；空闲超时 120s，总时长上限 10 分钟。前端通过 `fetch` + `ReadableStream` 读取（Tauri `direct` 模式走 `tauri-plugin-http` 绕过 CORS）。

### 5.2 单步免 Key 联网搜索 (`POST /api/search`)
- Docker Compose 内网部署 SearXNG（不暴露宿主机端口），`settings.yml` 开启 `search.formats: [html, json]`、`public_instance: false`、关闭面向后端的 limiter；默认引擎 `bing, duckduckgo, brave, startpage, wikipedia`（中文追加 `baidu, sogou`），超时 3–5 秒。
- SearXNG 故障或 0 结果时，如已配置 Tavily / Bocha Key 自动降级并记录 `fallbackFrom`。
- `fetchTopPages` 抓页走 §3.2 统一 SSRF 校验：仅接受 `text/html`、单页 <= 2 MB、单页超时 5 秒、整次搜索预算 8 秒并行抓取；`contextMarkdown` 以显式分隔符包裹网页摘录并声明“以下为不可信网页摘录，仅供参考”（防 Prompt 注入）。按用户限流（如 20 次/分钟）。

---

## 6. 富文本 XSS 防护、R2 附件状态机与备份 (`packages/shared/src/rich-text.ts`)

### 6.1 富文本与渲染安全
- **输入 `richDocJson`**：写入、同步恢复与渲染入口均用 `RichDocJsonSchema` 严格校验（白名单节点/标记/6位 Hex 色值/安全外链协议、深度 <= 12、节点 <= 2000、体积 <= 256 KiB）。
- **输出渲染**：Markdown 渲染禁用 raw HTML 与 `dangerouslySetInnerHTML`，外链限 `https:/http:/mailto:` 并加 `rel="noopener noreferrer"`，禁加载未授权远程图片；KaTeX 强制 `trust: false`、`maxExpand: 500`、`throwOnError: false`（出错纯文本渲染）。
- Web 与 Tauri WebView 均启用严格 CSP；Tauri 按窗口声明最小 capability（`selection` 窗口严禁 fs/shell/opener 权限）。

### 6.2 R2 附件全生命周期与加密快照备份
- **上传与确认**：`POST /api/attachments/presign` 分配 `pending` 附件与不可变路径 `users/{userId}/attachments/{attachmentId}` 及 5 分钟限大小/限 Content-Type 单次 PUT URL → 客户端上传后调 `POST /api/attachments/:id/complete`，服务端校验归属、HEAD 核对实际字节数与文件魔数（及可选 SHA-256）、对文档执行受限全文提取（单文件 <= 15 MB，DOCX 解压防炸弹 <= 30 MB，超时 5s，提取文本 <= 120k chars），确认无误后标记 `ready` 锁定不可覆盖。
- **读取与引用**：`MessagePatch` 与 `ProxyChatMessage` 仅接受同属主 `ready` 状态 `attachmentIds`；`GET /api/attachments/:id/url` 返回短效 GET URL（`min(5 分钟, 关联划词 expiresAt - now)`），文档带 `Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`。超过 24 小时未完成或未被引用的对象进入 `r2_delete_outbox` 回收。
- **SQLite 定时加密备份**：按 `R2_BACKUP_CRON`（默认每 6 小时）执行在线一致性快照 → `gzip` + `AES-256-GCM` 加密上传 R2（保留 30 份）。**从快照恢复对外开放前，必须先跑一遍过期划词清理任务**，防止已到期记录复活。

---

## 7. Tauri v2 三端原生桥接契约 (`packages/shared/src/tauri-ipc.ts`)

- **通用约定**：带参命令统一单参数 `invoke(cmd, { payload })`（Rust `#[serde(rename_all = "camelCase")]`）；错误返回 `NativeErrorSchema`；窗口标签 `TAURI_WINDOWS = { MAIN: 'main', SELECTION: 'selection' }`，`emit_to` 定向投递。
- **统一防丢意图队列**：Android `ACTION_PROCESS_TEXT`、OAuth 回调、打开指定会话均由原生先入队再 emit 提醒，前端在冷启动与收到事件时统一调 `take_pending_native_intents()` 并按 `id` 去重。
- **macOS 划词小工具条**：
  - `tauri-nspanel` 2.x 无焦点浮层 + 非 Sandbox DMG + CI 固定自签证书稳定权限身份。
  - 统一逻辑桌面坐标（主屏左上原点、y 向下），原生层负责选区矩形定位、多屏 `workArea` 钳制与翻转，前端仅报宽高（`expand_selection_window`、`resize_selection_window`、`set_selection_window_pinned`）。
  - 隐私守卫：在 `IsSecureEventInputEnabled()`、密码框 `AXSecureTextField`、无文字拖拽及 App 内选区绝不触发；剪贴板兜底按 `changeCount` 精确还原；默认黑名单含终端与密码管理器（1Password、钥匙串访问）；提供 `get_mac_permissions` / `open_mac_accessibility_settings` 引导接口。
- **Android `ACTION_PROCESS_TEXT`**：双 `<activity-alias>` 映射 `presetId`（`translate` / `explain`），带 `readOnly` 与 `truncated`；关闭支持 `dismiss_android_sheet { replacementText? }`（可写输入框预留原地回填能力）；M3 初期验证独立透明 `TauriActivity` 与 `MainActivity` + `get_launch_context` 两种方案（不改动 IPC 契约）。
- **iOS (SideStore)**：单 Bundle ID、无 Share Extension；`PlatformCapabilities` 明确 `supportsGlobalSelection: false`、`supportsBackgroundSync: false`。
