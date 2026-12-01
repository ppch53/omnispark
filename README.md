# OmniSpark

轻量、纯净的跨端 **全局划词翻译/解释 + 全方位富文本 AI 聊天 + 单步免 Key 网页搜索 + 实时同步** 工具。

> **设计哲学**：彻底拒绝重型 Agent、MCP、知识库切片等臃肿复杂度，只把「高频划词 + 极致富文本聊天 + 极速联网 + 多端无缝同步」打磨到极致。

## 核心特性

- **四端统一体验（Tauri v2 + React + TypeScript）**
  - **macOS (`.dmg`)**：主窗口 + **鼠标选中文字自动浮现小工具栏**（类似浏览器插件，无焦点 `NSPanel`，支持自定义提示词动作与软件黑名单）。
  - **Android (`.apk`)**：主应用 + **系统原生选中菜单 (`ACTION_PROCESS_TEXT`) 弹出半屏悬浮卡片**（零悬浮球、零无障碍权限）。
  - **iOS (SideStore 单 ID `.ipa`)**：专为 SideStore 优化，**仅占 1 个 App ID 名额**，不做系统扩展折腾，专注富文本聊天、传图传文档与三端同步（含 7 天划词历史续聊）。
  - **私有 Web 端**：由 VPS 顺带托管，任意浏览器登录即用。
- **全方位富文本与轻量多模态**
  - 输入框采用 **Tiptap 所见即所得（WYSIWYG）富文本编辑器**（加粗/斜体/颜色高亮/代码块）。
  - 回复支持流式 Markdown、语法高亮代码块、表格、KaTeX 公式、折叠思考块与网页引用角标。
  - 支持在 **AI 回复内划选任意句子触发「💬 引用追问 / 翻译 / 解释」**。
  - 支持 `Cmd+V` 贴图/拍照与拖入 `PDF / DOCX / TXT / MD` 轻量全文提取提问。
- **「7 天自动过期划词历史 + 一键续聊」**
  - 划词结果默认不污染主聊天列表，而是存入独立的 7 天自动清理划词历史并跨端同步；7 天内在任意设备点「💬 续聊」立即升级为永久正式对话。
- **邀请制多账号 + 亲友模型共享 + VPS 免梯代转发**
  - 支持 GitHub / Google OAuth、Passkey、Access Key 与移动端 6 位设备码登录，默认关闭陌生人公开注册。
  - 支持多渠道（第三方中转站 + 官方 API）并存与一键切模型；支持单渠道切换「客户端直连 / VPS 免梯转发」；管理员可**一键安全共享指定模型给亲友子号**（服务端代调，绝不暴露 API Key 明文）。
- **VPS Docker + Cloudflare R2 双保险**
  - WebSocket 毫秒级实时同步 + VPS 内置 **SearXNG 免 Key 全网搜索** + Cloudflare R2 附件存储与 SQLite 定时自动快照备份。

## 目录结构与多 AI 协作分工

详见 [`COLLAB.md`](./COLLAB.md) 与完整接口契约 [`docs/CONTRACT.md`](./docs/CONTRACT.md)。

本轮原生修复、提交范围、三端安装版本与待补验项目，见 [2026-12-01 原生修复与部署交接](./docs/NATIVE_HANDOFF_2026-12-01.md)（汇总于草稿 [PR #11](https://github.com/ppch53/omnispark/pull/11)）。

```text
omnispark/
├── packages/
│   └── shared/          # [三方共建契约] Zod Schema、REST/WS/Tauri IPC 协议与共享 LLM 适配器 (src/llm/)
├── apps/
│   ├── client/          # [前端: Frontend Gemini] React + Tiptap + Tailwind UI
│   │   └── src-tauri/   # [原生外壳: Claude] Rust + macOS NSPanel + Android PROCESS_TEXT + iOS SideStore
│   └── server/          # [后端: Claude] Hono + WebSocket + SQLite(WAL) + OAuth + Proxy + SearXNG + R2
├── deploy/              # [部署: Claude] VPS docker-compose.yml + SearXNG 配置 + .env.example
└── docs/                # 架构与接口契约文档（安全评审与验收: GPT）
```

## 快速开发命令

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```
