# 原生修复与部署交接（2026-12-01）

本次同步用于继续开发和对接。用户仍反馈有其他功能、体验问题，尚未逐项收集和排查；以下记录已完成的改动与验证范围，不代表全功能终验或正式发版。

## 代码入口

- 工作分支：[`fix/native-self-signed-macos`](https://github.com/ppch53/omnispark/tree/fix/native-self-signed-macos)。
- 汇总草稿 PR：[#11](https://github.com/ppch53/omnispark/pull/11)，目标分支为 `main`，尚未合并。
- 本轮功能代码快照：[`c9cced1`](https://github.com/ppch53/omnispark/commit/c9cced1dbc49810621aa412d25468a4c60884602)。后续交接文档提交不改变应用行为。
- PR 基线：`ee3831661a0322181158f669728060a51dc1eac8`。
- 关联里程碑：M3；本轮没有修改共享 schema、REST/WS 或既有 IPC 契约。

接手时从上述远端分支获取代码，先阅读 [协作约定](../COLLAB.md)、[冻结契约](./CONTRACT.md) 和 [原生层说明](../apps/client/src-tauri/README.md)。本机仍有较早的 M2 工作副本及未跟踪的原生目录，它们不能代表本轮已上传的状态。

## 这几轮改动

| 范围 | 提交 | 主要改动与代码位置 |
| --- | --- | --- |
| Mac 签名与打包 | `7b35851`、`30ac9af`、`96bbf35` | 固定自签证书的导入和信任范围、临时钥匙串清理、可选 Mac runner；见 `src-tauri/scripts/macos-signing.py` 与 `native-packages.yml`。 |
| iOS 冷启动 | `a2a41e3` | 场景连接时允许 URL contexts 为 nil，避免 iOS 启动直接崩溃；见 `src-tauri/src/ios/mod.rs`。 |
| 原生首次登录 | `7e68cd0` | 原生打包移除冲突的 Web CSP meta；原生请求从首次登录起使用无 Cookie 的凭据模式；增加回归用例和打包产物检查。 |
| 手机安全区与缩放 | `defb691`、`92051ec` | 动态视口、安全区、设置弹窗和通知定位；原生固定缩放，iOS 禁用 pinch 并避免输入聚焦放大；涉及 `App.tsx`、样式、Vite 与 iOS 原生代码。 |
| 自定义模型直连 | `3042244` | 原生流式请求改用官方 HTTP 插件，保留源绑定、取消和重定向限制；见 `tauri-bridge.ts`、`real-adapter.ts`、`sse.ts` 与 HTTP capability。 |
| 构建环境防漏配 | `5dc1747`、`dc96a8f` | 缺少绝对 HTTPS API 地址时拒绝生成原生包；原生 CI 检查显式使用占位地址。 |
| Mac 划词授权崩溃 | `c9cced1` | 使用系统提供的权限键和类型化 CFDictionary，修复错误字典回调导致的空指针崩溃；增加字符串等值查找及真实系统 API 的无弹窗回归检查。 |

前端依赖与 Cargo 锁文件已一并提交。原生 HTTP 插件固定为 `2.9.0`，与当前 Tauri `2.12` 依赖组合使用；后续升级需核对 JS、Rust 两侧版本要求。

## 当前安装状态与实际观察

源码中的客户端统一版本号已到 `0.1.5`；手机没有因此自动升级到同一版本。

| 平台 | 已安装版本 | 本轮实际验证 |
| --- | --- | --- |
| Mac | `0.1.5` | `0.1.3` 曾在真实 App 内分别收到直连回复 `OK` 和 VPS 代理回复 `PROXY OK`。更新 `0.1.5` 时校验签名 designated requirement 一致，原账号登录保留；实点「前往授权」正常打开系统权限页，App 没有退出。 |
| Android | `0.1.3`，versionCode `1003` | 通过 USB 覆盖安装成功；用户在手机发送消息，已从实机镜像独立看到真实模型回复。早先 Access Key 登录也由用户确认通过。 |
| iOS | `0.1.4` | 通过 SideStore 更新；实际启动、登录保留和安全区布局通过。输入聚焦、双击未放大页面；实际收到 `IOS OK`，对话和回复同步回 Mac。 |

当前渠道按用户要求使用 `vps_proxy`：现有上游密钥已迁移到用户自己的服务器加密保存，Base URL 和模型 ID 保持原值；未开启向其他账号共享。这个运行时配置不会由本仓库的源码提交自动创建。

`direct` 模式仍只在各设备本地存放密钥，不会随模型配置和聊天同步。`vps_proxy` 才使用服务器托管的密钥。调试时先确认实际渠道模式，避免把手机缺少本地直连密钥误判为网络故障。

## 验证证据与边界

- 功能快照 `c9cced1` 的根目录 `pnpm typecheck`、`pnpm test`、`pnpm build` 已通过。
- [CI 46660532668](https://github.com/ppch53/omnispark/actions/runs/46660532668) 已通过 Web、Android Rust、macOS/iOS Rust 检查，包括 Mac 授权参数的新增原生回归测试。
- [Mac 打包 46660525353](https://github.com/ppch53/omnispark/actions/runs/46660525353) 已产出并校验固定签名的通用 `0.1.5` 包，已用于本机更新。
- 上述实机结果来自真实 App 操作；Android 测试由用户操作手机、从镜像核对回复。API 或构建检查通过不替代未执行的界面验收。
- Mac 授权入口不再崩溃已经实测；系统控制权限开关由用户选择自行开启，最后是否已开启未继续观察。全局划词捕获、浮窗生成、剪贴板兜底的完整链路仍需后续验收。
- Mac 更新后读取旧钥匙串条目时出现系统授权等待。进程采样显示同步 `secure_store_load` 在主线程等待 `SecItemCopyMatching`；用户允许后恢复。本轮没有重构该凭据 IPC 的线程模型。
- iOS 已在原生层禁用 pinch；本次工具没有注入真实双指捏合手势。SideStore 导入后显示 `7 DAYS`，完整跨有效期的自动续签尚未验证。
- Android `PROCESS_TEXT` 半屏交互、附件/文档导入、富文本交互、OAuth 等没有在这轮修复后的全部平台完成完整回归。用户仍反馈其他问题，后续需要另行收集复现步骤。

本地截图、详细安装和清理记录保存在部署工作目录的 `outputs/`，不随本次代码交接提交到仓库。

## 构建和继续对接

1. 在本分支上继续提交，通过 PR #11 对接；目前 `main` 尚不包含这些修复。
2. 原生打包使用 `Native packages` 工作流，选择此分支和 `platform=macos|android|ios|all`。本次通用 Mac 包使用 `macos_runner=macos-15-intel`。
3. 部署变量为 `PUBLIC_ORIGIN`、`VITE_API_BASE_URL`，按需设置 `R2_UPLOAD_ORIGIN` 和自定义直连源 `OMNISPARK_CSP_CONNECT_EXTRA`。原生 HTTP capability 仅放行已配置的确切源。
4. 本地构建时，部署变量要覆盖配置生成与前端编译两个阶段；仅给生成配置的命令传变量，并不能把 API 地址编译进前端。
5. 覆盖更新复用现有 Mac/Android 签名材料。工作流需要的 Secret 名称见原生层 README；PR 验证包可能使用临时签名，应与可覆盖安装的签名包区分。
6. iOS 更新按本次流程导入 SideStore，并核对实际安装版本。iOS 当前不包含系统级全局划词扩展，这是现有实现边界。

真实 API Key、服务端环境文件、首次登录密钥、R2 凭据、签名私钥和密码、设备配对材料都保留在对应运行环境或私密备份中。生产地址和凭据以环境配置及授权交接为准，不写入本文件。
