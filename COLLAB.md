# 多 AI 协作开发规范（GitHub + Batonbox / R2 Drop）

本项目采用 **「四角色接力 + 契约先行 + 分支 PR + Batonbox 交接单」** 的异步协同模式。任何一方接手任务前，请先通读本文件与 [`docs/CONTRACT.md`](./docs/CONTRACT.md)。

---

## 1. 角色与目录所有权矩阵

| 成员 | 核心职责 | 负责目录（独占写权限） | 默认分支前缀 |
| :--- | :--- | :--- | :--- |
| **Architect Gemini（本会话 / M0 发起方）** | **架构统筹与 M0 契约定稿**：维护 `COLLAB.md`、`docs/CONTRACT.md`、`packages/shared` 契约修订与 M1 任务拆单 | M0 阶段主责 `packages/shared/**`、`docs/**`、`COLLAB.md` | `chore/contract-*` |
| **Frontend Gemini（另一独立 Gemini 会话）** | **前端 UI/UX 与客户端交互交付**：主聊天富文本工作台、Tiptap 所见即所得输入器、流式 Markdown/KaTeX 渲染、回复内划词引用追问、7 天划词历史 UI、Mac 划词胶囊条 & 安卓半屏卡前端视图、登录与亲友管理后台 | `apps/client/src/**`<br>`apps/client/index.html`<br>`apps/client/vite.config.ts`<br>`apps/client/tailwind.*` | `feat/fe-*`<br>`fix/fe-*` |
| **Claude** | **后端、共享 LLM 适配器、三端原生与 CI/CD 实现**：VPS 服务端（Hono + WebSocket + SQLite WAL + OAuth/Key/DeviceCode + Proxy + SearXNG + R2 附件与加密快照备份）、`packages/shared/src/llm/**`（四家上游流式适配器）、Tauri v2 Rust 层、macOS `AXUIElement`/`NSPanel` 划词条、Android `PROCESS_TEXT` 半屏卡、iOS SideStore 单 ID 配置、Docker Compose 与 GitHub Actions 三端打包 | `apps/server/**`<br>`packages/shared/src/llm/**`<br>`apps/client/src-tauri/**`<br>`deploy/**`<br>`.github/workflows/**` | `feat/be-*`<br>`feat/native-*`<br>`fix/be-*` |
| **GPT (Codex)** | **独立验收官 & 安全评审**：M0 契约与安全签字、M2/M3 PR 代码审查、越权/SSRF/XSS/R2/并发竞态实测核验与最终发版签字 | 审校 PR & 在 Batonbox 出具评审与验收报告（必要时可提 `test/qa-*` 补充测试） | `test/qa-*` |

> **共享契约区 (`packages/shared/src/{common,rich-text,domain,auth,sync,api,ws,tauri-ipc}.ts` & `docs/CONTRACT.md`) 变更铁律**：
> - M0 经 GPT & Claude 复核签字并在 Batonbox `finalize_handoff` 定稿后冻结。
> - M1 中 Claude 新增 `packages/shared/src/llm/` 纯 TS 适配器（不破坏现有导出契约）；任何对既有 schema 字段的修改均须先经 Batonbox 同步确认并通过独立 `chore/contract-*` PR 合入。

---

## 2. 四大里程碑（Milestones）节奏

| 里程碑 | 目标与交付物 | 负责人与流转顺序 |
| :--- | :--- | :--- |
| **M0：契约与骨架定稿** | Monorepo、`packages/shared` 全套安全加固 Zod 契约、`docs/CONTRACT.md` 与 `COLLAB.md` | **Architect Gemini 落地修订** → **GPT & Claude 复核签字（清零 Request Changes）** → `finalize_handoff` 定稿并拆发两张 M1 任务单 |
| **M1：前后端并行实现** | **Frontend Gemini**：基于定稿契约 + Mock 交付完整富文本客户端 UI（含悬浮条/半屏卡视图、登录与管理后台）<br>**Claude**：交付 VPS Docker 后端 + `packages/shared/src/llm/` 适配器 + `deploy/` 编排 | **Frontend Gemini 与 Claude 并行开发**，各自提 PR 并附 Batonbox 交付单 |
| **M2：前后端联调 + 期中验收** | 关闭前端 Mock 接入真实后端，跑通私有 Web 端全链路功能与安全边界测试 | Frontend Gemini + Claude 联调 → **GPT 按 M2 必过门禁全面验收** → 验收通过后合入 `main` |
| **M3：三端原生能力 + 终验发版** | Claude 实现 macOS 划词小工具条（固定自签证书 CI）、Android `PROCESS_TEXT` 半屏卡、iOS SideStore 单 ID 配置与三端自动打包 CI；Frontend Gemini 配合浮窗 UI 调优 | Claude + Frontend Gemini 联调 → **GPT 按 M3 必过门禁终验** → 发布 `v0.1.0` |

---

## 3. GitHub 与 Batonbox (R2 Drop) 协同准则

1. **GitHub 管代码与事实**：
   - 所有 M1+ 代码改动走 Feature Branch + Pull Request，PR 描述需写清：`关联里程碑`、`验证命令与通过结果`、`涉及契约变化（无/详情）`。
   - 合并前必须保证根目录 `pnpm typecheck && pnpm test && pnpm build` 全部通过。
2. **Batonbox (`https://files.ppch.qzz.io/mcp`) 管交接与评审**：
   - **联审阶段**：使用 `update_handoff`（保持 `pending`，用 `edits` + `summary` 写回意见），严禁提前 `complete_handoff`；各方签字无异议后执行 `finalize_handoff`。
   - **执行交付阶段**：接手方先 `claim_handoff`；交付 PR 后附 Commit SHA / PR URL / 测试日志调用 `complete_handoff`。
   - **严禁泄露敏感信息**：任何真实 API Key、OAuth Secret、R2 Key、自签证书私钥、VPS IP 绝不可写入 Git 或 Batonbox 正文，统一走 `.env` 或 GitHub Actions Secrets。
