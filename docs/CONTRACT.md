# OmniSpark 技术与接口契约规范（M0 联审稿）

> **本文档与 [`packages/shared`](../packages/shared/src/index.ts) 保持一一对应**。
> 请 **Claude** 重点复核后端状态机、Tauri IPC、macOS/Android 原生边界与 Docker 部署可行性；请 **GPT** 重点审查安全边界（OAuth/设备码、SSRF 防护、子号 Key 隔离、XSS 防护、同步幂等与并发冲突）。

---

## 1. 范围边界（Non-Goals 明确不做的事）

为保持软件极度轻量与长期可维护，以下能力**明确列入非目标（Non-Goals）**：
- 不做多轮自主 Agent 循环、MCP 工具调用、Skills 市场、本地终端沙盒。
- 不做向量数据库 / RAG 切片知识库（文档提问仅做轻量全文提取注入上下文）。
- 不做 iOS 端全局划词或 Share Extension（保证 SideStore 仅占 **1 个 App ID**）。

---

## 2. 账号体系、权限与安全边界

### 2.1 角色与注册策略
- **角色**：`admin`（管理员，仅限首个通过环境变量 `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_ACCESS_KEY` 引导初始化的账号）与 `member`（受邀亲友子号）。
- **注册开关**：默认**完全关闭公开注册**。新增 `member` 仅支持：
  1. 管理员签发一次性/限次「邀请码」（`POST /api/admin/invites`），新用户凭邀请码完成 OAuth 绑定；
  2. 管理员直接为亲友创建子号并生成专属登录密钥（Access Key），对方无需配置 OAuth 即可登录。

### 2.2 登录方式
1. **OAuth 2.0（GitHub / Google）**：
   - Web 端：标准 OAuth Authorization Code + PKCE + `state` CSRF 校验，通过 `HttpOnly; Secure; SameSite=Lax` Cookie 或短期 Access Token + Refresh Token 签发会话。
   - 桌面/移动端（含 SideStore iOS）：走系统浏览器完成 OAuth 后回调自定义 Scheme `omnispark://auth/callback?code=...&state=...` 换取令牌（避免在 URL 中直接传递长效 Session Token）。
2. **登录密钥（Access Key）与 Passkey (WebAuthn)**：
   - Access Key 服务端仅存 `SHA-256` 哈希（加盐/pepper），绝不落盘明文。
   - Passkey 支持浏览器及原生 WebView 生物识别免密登录（M1/M2 可选渐进增强，Access Key + OAuth 为 M1 必选基线）。
3. **移动端 6 位设备配对码（Device Code Flow）**：
   - 手机/新设备向后端申请 6 位一次性配对码（5 分钟过期），用户在已登录的 Mac/Web 端点击批准后，手机轮询获取独立设备 Session Token。

### 2.3 API Key 安全存储与亲友共享隔离（关键安全要求）
- **加密落盘**：用户在服务端托管的 Provider API Key 必须使用主密钥（环境变量 `SERVER_ENCRYPTION_KEY`，AES-256-GCM）加密存入 SQLite。
- **子号零明文泄露原则**：
  - 当管理员将某渠道标记为 `sharedWithMembers: true` 且勾选 `sharedModelIds` 后，`GET /api/providers` 返回给 `member` 的响应中**严禁包含 `apiKey`、`apiKeyMasked` 或真实上游 `baseUrl`**，仅返回虚拟只读渠道视图（`isShared: true`, `routeMode: 'vps_proxy'`, `allowedModels`）。
  - `member` 发起对话时，仅传递 `providerId` + `modelId`，由服务端验证授权并执行 SSE 代转发；`member` 无法修改或探测共享渠道的上游凭证。
- **SSRF 防护（VPS 代转发必查项）**：
  - 针对 `member` 自己添加的私有渠道开启 `vps_proxy` 时，服务端发起上游请求前必须做 DNS 解析校验，**强制拦截内网/环回/链路本地地址**（`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, Docker 内部服务如 `searxng`），防止通过自定义 `baseUrl` 探测 VPS 内网。

---

## 3. 数据模型与「7 天划词历史 + 续聊」协议

所有业务实体类型精确定义于 `packages/shared/src/domain.ts`：

### 3.1 会话 (`Conversation`)
- `type`: `'chat' | 'selection'`
  - `'chat'`：永久主对话，`expiresAt = null`，显示在左侧「正式对话」列表。
  - `'selection'`：来自 Mac 划词小工具条或 Android `PROCESS_TEXT` 的临时划词记录，创建时自动设置 `expiresAt = createdAt + 7 * 86400 * 1000`（7 天），**不出现在主对话列表**，仅出现在独立「7 天划词」抽屉中，同样跨四端实时同步。
- **一键续聊转正 (`POST /api/selections/:id/promote`)**：
  - 原子操作将 `type` 改为 `'chat'`、`expiresAt` 置 `null`、记录 `promotedAt` 并推进全局 `syncVersion`。
  - 通过 WebSocket 广播 `sync:delta`，所有在线设备立即将其从「7 天划词」移入「正式对话」顶部。
- **到期自动物理清除**：
  - 服务端每小时定时清理 `type = 'selection' AND expires_at <= now` 的记录（级联删除关联消息与孤立 R2 附件），并下发 `selection:purged` 事件让在线客户端同步剔除本地缓存。

### 3.2 富文本消息 (`Message`)
- **输入双轨存储**：
  - `contentMarkdown`: 发给 LLM 的纯净 Markdown（包含引用块和轻量文档上下文）。
  - `richDocJson`（可选）：Tiptap JSON AST，保证用户自己在 WYSIWYG 编辑器中设置的加粗、颜色高亮、行内代码等富文本样式在跨端重新渲染时 100% 还原。
  - `quote`（可选）：回复内划词追问挂载的局部引用 `{ sourceMessageId?: string, snippet: string }`。
- **附件 (`Attachment`)**：
  - 图片：前端压缩为 WebP/JPEG 后经预签名 URL 直传 Cloudflare R2（按 `users/{userId}/attachments/{id}` 路径隔离）。
  - 文档（PDF/DOCX/TXT/MD）：提取纯文本后存入 `extractedText`（设置单文件与单消息字符上限，例如 100k chars），同时原文件可选归档至 R2。
- **回复渲染安全**：
  - AI 回复严格经 Markdown 解析器渲染，禁止直接 `dangerouslySetInnerHTML` 执行模型输出的原始 HTML/SVG 脚本（防止存储型 XSS）。

---

## 4. 同步机制与 WebSocket 协议

精确定义于 `packages/shared/src/sync.ts` 与 `packages/shared/src/ws.ts`：

1. **单调递增同步游标 (`syncCursor`)**：
   - 每个用户命名空间维护单调递增的整数版本 `version`（由 VPS SQLite 事务内原子递增，彻底规避不同设备系统时钟偏移导致的漏同步问题）。
2. **HTTP 增量拉取与幂等推送**：
   - `GET /api/sync/pull?cursor=<number>&limit=<number>`：返回 `cursor` 之后的所有会话、消息、偏好变更与软删除墓碑（tombstone）及新的 `nextCursor`。
   - `POST /api/sync/push`：客户端携带 `idempotencyKey` 与待同步变更批次；服务端按 `(id, updatedAt)` LWW（Last-Write-Wins）幂等合并，返回权威 `syncCursor` 并向该用户的其他在线 WebSocket 连接广播 `sync:delta`。
3. **WebSocket 毫秒推送 (`/ws`)**：
   - **鉴权方式**：建立连接后 5 秒内由客户端发送首帧 `{ type: 'auth', token }` 完成认证（禁止把 Token 拼在 URL Query 里防 Nginx/代理日志泄露）。
   - 断线重连后客户端自动执行一次 `GET /api/sync/pull?cursor=<lastCursor>` 补齐离线期间的增量，确保零丢消息。

---

## 5. 单步联网搜索与模型流式转发

### 5.1 轻量单步联网搜索 (`POST /api/search`)
- 绝不做多轮 Agent！前端点击「🌐 联网」开关后按以下优先级执行单步检索：
  1. 若模式为 `auto`/`native` 且当前模型支持原生联网（Gemini Grounding / OpenRouter `:online` / OpenAI Web Search），直接透传对应原生参数。
  2. 否则调用 `POST /api/search`（默认走 Docker 内网 `http://searxng:8080/search?format=json`，可选配置外挂 Tavily / Bocha Key）。
  3. 服务端返回 Top N（默认 5 条）清洗后的 `WebCitation[]`（含 `index`, `title`, `url`, `snippet`, `domain`, 可选 `fetchedExcerpt`），前端在消息顶部渲染引用卡片，同时拼接系统参考段落发送给大模型。

### 5.2 模型流式通道（客户端直连 vs VPS 免梯转发）
- **客户端直连 (`routeMode: 'direct'`)**：仅限用户自己填写且浏览器/App 允许直连的渠道（如国内中转站、本地 Ollama 等），直接从客户端发 SSE。
- **VPS 代转发 (`routeMode: 'vps_proxy'`)**：向 `POST /api/proxy/chat/completions` 发送标准化请求体，服务端根据渠道类型（`openai_compatible` | `gemini` | `anthropic`）自动适配上游请求格式，并**统一归一化为标准 SSE 事件流**（`delta`, `reasoning_delta`, `citation`, `usage`, `done`, `error`）返回给前端——这样前端只需维护一套极简流式解析器！

---

## 6. Tauri v2 原生桥接契约 (`packages/shared/src/tauri-ipc.ts`)

| 平台 | 原生触发机制 | 原生 -> 前端事件 | 前端 -> 原生命令 |
| :--- | :--- | :--- | :--- |
| **macOS** | 全局监听鼠标松开选词 + `AXUIElement` 获取选中文本与坐标（带 App 黑名单）；浮现无焦点 `NSPanel` 胶囊小工具栏 | `native://selection-toolbar-show` `{ text, x, y, sourceApp }` | `expand_selection_window`（点工具条动作时原地展开卡片）<br>`hide_selection_window`<br>`promote_selection_to_main_window`（点续聊唤起主窗）<br>`set_mac_selection_config` |
| **Android** | 注册 `Intent.ACTION_PROCESS_TEXT`（「✦ AI 翻译」/「✦ AI 解释」）弹出透明背景半屏 Activity | `native://android-process-text` `{ text, action }` | `get_pending_android_selection`（冷启动拉取防丢事件）<br>`dismiss_android_sheet`<br>`promote_selection_to_main_window` |
| **iOS (SideStore)** | **单 Bundle ID，无系统扩展**；仅处理 OAuth 深度链接回调 | `native://oauth-callback` `{ code, state }` | `get_platform_capabilities`（返回 `supportsGlobalSelection: false`） |

---

## 7. Cloudflare R2 存储与容灾备份策略

- **聊天图片与文档附件**：客户端向 `POST /api/attachments/presign` 申请 5 分钟有效期的 R2 Presigned PUT URL 直传，读取时申请短效 Presigned GET URL（不公开存储桶，严格校验附件归属 `userId`）。
- **SQLite 定时快照备份**：VPS 后端按 `R2_BACKUP_CRON`（默认每 6 小时）执行 SQLite Online Backup API（`VACUUM INTO` / `.backup()` 生成一致性快照），经 `gzip` + `AES-256-GCM` 加密后上传至 `backups/omnispark-YYYYMMDD-HHmmss.db.gz.enc`，自动保留最近 30 份。管理员可在后台手动触发「立即备份到 R2」。
