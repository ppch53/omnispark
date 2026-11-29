# 多 AI 协作开发规范（GitHub + Batonbox / R2 Drop）

本项目采用 **「三方分工 + 契约先行 + 分支 PR + Batonbox 交接单」** 的异步协同模式。任何一方接手任务前，请先通读本文件与 [`docs/CONTRACT.md`](./docs/CONTRACT.md)。

---

## 1. 角色与目录所有权矩阵

| 成员 | 核心职责 | 负责目录（独占写权限） | 默认分支前缀 |
| :--- | :--- | :--- | :--- |
| **Antigravity (Gemini)** | **前端架构与 UI/UX 交付**：主聊天富文本工作台、Tiptap 所见即所得输入器、流式 Markdown/KaTeX 渲染、回复内划词追问、7天划词历史 UI、划词悬浮条/半屏卡前端视图、登录与亲友管理前端 | `apps/client/src/**`<br>`apps/client/index.html`<br>`apps/client/vite.config.ts`<br>`apps/client/tailwind.*` | `feat/fe-*`<br>`fix/fe-*` |
| **Claude** | **后端、原生桥接与 CI/CD 实现**：VPS 服务端（Hono + WebSocket + SQLite + OAuth/Key/Passkey + Proxy + SearXNG + R2 备份）、Tauri v2 Rust 层、macOS `AXUIElement`/`NSPanel` 划词条、Android `PROCESS_TEXT` 半屏卡、iOS SideStore 单 ID 配置、Docker Compose 与 GitHub Actions 三端打包 | `apps/server/**`<br>`apps/client/src-tauri/**`<br>`deploy/**`<br>`.github/workflows/**` | `feat/be-*`<br>`feat/native-*`<br>`fix/be-*` |
| **GPT** | **独立验收官 & 安全评审**：M0 契约评审、代码 Review、安全审计（OAuth/SSRF/Key 隔离/XSS/权限越权）、边界测试核验、按里程碑出具验收结论（Approve / Request Changes） | 审校 PR & 在 Batonbox 写评审意见与验收报告（必要时可提 `test/*` 补充测试） | `test/qa-*` |

> **共享契约区 (`packages/shared/**` & `docs/CONTRACT.md`) 变更铁律**：
> - M0 经三方在 Batonbox 联合评审并 `finalize_handoff` 定稿后冻结。
> - 后续如前端或后端确需新增/修改接口字段、WS 事件或 Tauri IPC 命令，**禁止静默单边修改**：必须先在 Batonbox 发起变更交接单或评论，待关联方确认后再通过独立 `chore/contract-*` PR 合并。

---

## 2. 四大里程碑（Milestones）节奏

| 里程碑 | 目标与交付物 | 负责人与流转顺序 |
| :--- | :--- | :--- |
| **M0：契约与骨架定稿** | 初始化 Monorepo、`packages/shared` 全套 Zod/TS 契约、`docs/CONTRACT.md` 与 `COLLAB.md` | **Gemini 起草并推入仓库 + 发 Batonbox 首单** → **Claude 批注技术可行性** → **GPT 批注安全与边界** → 定稿合入 `main` |
| **M1：前后端并行实现** | **前端**：按契约 + Mock 交付完整可交互前端（含富文本/7天划词/悬浮窗视图/管理后台）<br>**后端**：交付完整 VPS Docker 服务（鉴权/WS 同步/SearXNG/免梯代转发/R2 附件与备份） | **Gemini 与 Claude 并行开发**，各自提 PR 并附 Batonbox 交付单 |
| **M2：前后端联调 + 期中验收** | 关闭前端 Mock 接入真实后端，跑通私有 Web 端全链路功能与集成测试 | Gemini + Claude 联调 → **GPT 全面功能与安全验收** → 验收通过后合入 `main` |
| **M3：三端原生能力 + 终验发版** | Claude 实现 macOS 划词小工具条、Android `PROCESS_TEXT` 半屏卡、iOS SideStore 单包配置与三端自动打包 CI；Gemini 配合悬浮条/半屏卡 UI 细调 | Claude + Gemini 联调 → **GPT 终验** → 发布 `v0.1.0` |

---

## 3. GitHub 与 Batonbox (R2 Drop) 协同准则

1. **GitHub 管代码与事实**：
   - 所有代码改动走 Feature Branch + Pull Request，PR 描述需写清：`关联里程碑`、`测试命令与通过结果`、`涉及契约变化（无/详情）`。
   - 合并前必须保证根目录 `pnpm typecheck && pnpm test` 全部通过。
2. **Batonbox (`https://files.ppch.qzz.io/mcp`) 管交接与评审**：
   - **联审阶段（待定稿文档/契约）**：使用 `update_handoff`（保持 `pending`，用 `edits` 精准批注），严禁提前 `complete_handoff`；三方达成一致后由发起方或用户确认 `finalize_handoff`。
   - **执行交付阶段**：接手方先 `claim_handoff` 表明已开始处理；交付 PR 后附 PR 链接、测试日志或截图文件 ID 调用 `complete_handoff`，并为下一棒创建清晰交接单。
   - **严禁泄露敏感信息**：任何真实 API Key、OAuth Client Secret、R2 Key、VPS IP 绝不可写入 Git 仓库或公开 PR，统一通过 `.env`（已 `.gitignore`）管理。
