# GeminiWebBridge

个人学习与实验性开源项目：通过 Chrome Manifest V3 扩展与零第三方依赖的本机守护进程，将浏览器中已登录的 Gemini 网页版桥接给本地 CLI Agent（MCP）以及兼容 OpenAI 协议的本地客户端，同时支持在 ChatGPT 网页端快速调用 Gemini 网页端。

## 1.2.3 固定对话与迁移

本版整合纯图片完成判定。部署、三任务专用路径、原配置保留及回滚见 [DEPLOY.md](DEPLOY.md)。

升级时先排空队列，再一起更新 daemon、扩展和 MCP，重启常驻客户端并刷新工具参数缓存。旧扩展未声明固定对话能力时，新 daemon 返回 `CONVERSATION_PROTOCOL_REQUIRED`。请勿将新客户端接到旧守护进程，旧版本可能忽略新字段。原有认证、附件和 `config.json` 保持不变。ChatGPT 页面侧的快捷操作仍使用原设置。

HTTP 请求体顶层与 MCP 工具参数按以下顺序选择对话。

1. `conversation` 优先。接受 16 位小写十六进制 ID，或 `https://gemini.google.com/app/<ID>`、`https://gemini.google.com/u/2/app/<ID>` 形式的完整 URL。可带末尾斜杠。禁止分享页、参数、片段、其他域名和空值。无账号前缀默认账号 0，可通过 HTTP 的 `account_index` 指定账号，若与 URL 明示账号冲突则拒绝。
2. `task_name` 精确匹配映射。找不到时返回 `CONVERSATION_UNMAPPED`，不会改投通用对话。保留名 `Muse 通用` 指向自动记忆的默认对话。以上两种指定均优先于 `new_chat`。
3. 两者都省略时，默认或 `new_chat: false` 复用 Muse 通用。仅显式 `new_chat: true` 单次隔离新建，不改变默认绑定。旧客户端若自动填 true，请删除此默认值，或明确传入任务名。多个客户端共享通用上下文，注意隔离不同项目。通用是本地别名，网页标题由 Gemini 决定。

在桥接配置目录（优先使用 `GEMINI_BRIDGE_CONFIG_DIR`，其次 `GEMINI_BRIDGE_HOME`，默认用户主目录的 `.gemini-web-bridge`）新建 `conversations.json`。以下占位符必须替换为相应已登录账号中打开且有历史回复的真实对话 ID 或完整 URL。未提供的条目请省略。修改后下一次派发即读取。

```json
{
  "Muse-X选题参谋": "<X 对话 ID>",
  "Muse-AI工具雷达": "<工具雷达对话 ID>",
  "Muse-深度研究": "<研究对话 ID>"
}
```

使用已有鉴权的客户端分别调用，例如：

```python
# client 为已配置桥接 base URL 的 OpenAI Python 客户端
for name in ["Muse-X选题参谋", "Muse-AI工具雷达", "Muse-深度研究"]:
    r = client.chat.completions.create(
        model="gemini-web", messages=[{"role": "user", "content": "仅回复测试成功"}],
        extra_body={"task_name": name})
    print(name, r.model_extra["conversationId"])
```

原生 `POST /bridge/ask` 可先发送 `{"prompt":"请记住标记 A7"}`，再将返回的 `conversationId` 作为 `{"prompt":"刚才的标记是什么？","conversation":"<返回的 ID>"}` 的目标。MCP 示例为 `ask_gemini_web(prompt="请总结上轮", task_name="Muse-深度研究")`，查看 `structuredContent.conversationId` 或第二个文本块。OpenAI 非流式响应顶层提供同名字段。流式调用设置 `stream: true`，检查 `[DONE]` 前的 stop 块顶层字段和附件。流开始后失败检查 SSE 的 `error.code`。

Muse 是否透传自定义字段须在实际连接器确认。三个固定任务建议各配专属 Base URL，分别使用 `/muse/x/v1`、`/muse/radar/v1`、`/muse/research/v1`。专属路径锁定任务，省略 `task_name` 仍会查映射，禁止另传 `conversation` 或冲突任务名。模型名和提示词不参与任务选择。

`model` 接受 `氦`/`Helium`、`Neon` 以及复合别名（如 `"helium high"`、`"helium-high"`、`"氦高"`、`"氦 高"`、`"neon high"`），也可同时传可选顶层字段 `thinking_level`（`low`/`低`、`medium`/`中`、`high`/`高`）。已绑定对话与显式 `new_chat: true` 均支持切换并复核网页标签；未绑定冷启动默认对话（`muse-default.json` 尚未建立）仍返回 `MODEL_REQUIRES_CONVERSATION`，以避免创建结果未知时触发 `CONVERSATION_PENDING`。对于显式 `new_chat: true` 且调用方省略 `model` 时，若扩展声明支持 `fixedNewChatModelSwitch`，默认自动切换到 `config.json` 中的 `defaultNewChatModel` / `defaultNewChatThinkingLevel`（环境变量 `GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODEL` / `GEMINI_BRIDGE_DEFAULT_NEW_CHAT_THINKING_LEVEL` 可覆盖；均未配置时默认为 `helium` + `high`；设为 `null` 或空字符串可禁用默认切换）；旧扩展未声明该能力时会自动跳过默认切换并记录警告，显式指定则明确报错。没有可验证的菜单、唯一选项或生效标签会报 `MODEL_SWITCH_UNSUPPORTED` 或 `MODEL_SWITCH_FAILED`。普通 `gemini-web` 沿用当前模型，`gemini-web-thinking` 仅保留原超时语义。

#### 新建对话模式切换（`chat` / `task`，默认 `chat`）

空白新建对话（显式 `new_chat: true`）支持可选请求字段 `new_chat_mode`（严格仅接受 `"chat"` 或 `"task"`；非法值返回 HTTP `400 INVALID_NEW_CHAT_MODE`；在已有绑定对话、`conversation`、`task_name` 或未显式 `new_chat: true` 的请求上指定 `"task"` 返回 HTTP `422 TASK_MODE_REQUIRES_NEW_CHAT`）。默认模式可通过 `config.json` 的 `defaultNewChatMode` 或环境变量 `GEMINI_BRIDGE_DEFAULT_NEW_CHAT_MODE` 配置（优先级：请求参数 > 环境变量 > `config.json` > 默认 `"chat"`）。

能力门控方面，升级后的扩展在 `HELLO` 中声明 `fixedNewChatTaskMode: true` 并暴露于 `/v1/bridge/status`。当有效模式为 `"task"` 且已连接扩展未声明该能力时，daemon 返回 HTTP `503 NEW_CHAT_TASK_MODE_UNSUPPORTED`（绝不静默降级为 `"chat"` 发送）；`"chat"` / 省略参数时旧扩展行为保持不变。扩展会**先**切换 `对话`/`任务` 分段按钮并复核 `aria-pressed="true"`，**再**执行模型与 `thinking_level` 切换。当 `new_chat_mode: "task"` 且调用方省略 `model`（且未在 `config.json` / 环境变量中显式覆盖 `defaultNewChatModel`）时，默认模型为 `neon`（对话模式仍保持默认 `helium` + `high`）。由于实测 `任务` 模式下的模式按钮只显示基础模型（如 `氦` / `Neon`，无 `.picker-secondary-text` 且菜单无 `thinking_level` 子菜单），当有效模式为 `"task"` 且 `thinking_level` 仅来自默认 `defaultNewChatThinkingLevel`（调用方未显式传 `thinking_level` 或复合模型别名）时，会自动跳过/放宽 `thinking_level` 步骤并仅核对基础模型（如 `Neon` / `氦`）；若调用方显式指定 `thinking_level` 且子菜单缺失对应选项，则明确报错 `MODEL_SWITCH_UNSUPPORTED` / `MODEL_SWITCH_FAILED`。若空白 `/app` 页面缺少切换控件，显式 `"task"` 会报 `NEW_CHAT_MODE_UNSUPPORTED`（阻止发送），而 `"chat"` 保持兼容不报错。

> **实测边界说明：** 目前仅 `/app` 新建对话页的 `对话` / `任务` 入口切换控件已完成实机 DOM 验证。进入 `任务` 模式后的**多步执行完成态、确认/审批卡片、输出提取及模型子菜单 `thinking_level` 选项均尚未完成实机验证**；在通过一次受控实机验收测试前，请保持默认 `"chat"`。

首次通用请求在串行派发时独占创建 `muse-default.json`。页面出现实际 ID 和对应用户消息后即原子替换为 `{"id":"<真实 ID>","accountIndex":0}`，无需等待附件。崩溃或超时导致创建结果未知时，保留 pending 并返回 `CONVERSATION_PENDING`。暂停派发并确认无在途任务，在网页核对账号、首条消息和真实 URL 后手动写入上述绑定。仅在确认完全未创建时才移走 pending 文件重试。配置损坏时先备份修复，勿直接删除绑定。

`INVALID_CONVERSATION` 表示目标格式非法。`CONVERSATION_NOT_FOUND`、`CONVERSATION_NAVIGATION_FAILED` 或 `TAB_NAVIGATED` 表示无法确认页面、历史、输入框或导航状态。已有草稿会阻止发送。`CONVERSATION_MISMATCH` 表示返回 ID 异常。先检查登录账号和对话访问权限。扩展不会自动重投执行命令。客户端应关闭自动重试，失败后先核对网页是否已提交，独立 HTTP 请求不做内容去重。

### 孤立草稿自动清理（默认关闭，仅限专用 Muse 浏览器配置）

在 `config.json` 中显式设置 `"autoClearOrphanDraftOnDedicatedProfile": true`（或设置环境变量 `GEMINI_BRIDGE_AUTO_CLEAR_ORPHAN_DRAFT=true`，优先级：显式选项 > 环境变量 > `config.json` > 默认 `false`）后，且已连接扩展声明 `orphanDraftAutoClear: true` 能力时，daemon 仅在以下条件全部满足时允许自动清理残留草稿并继续单次发送：

1. 目标路由作用域（`accountIndex:id|new`）在 daemon 状态与 `jobs.json` 中**没有**未解决的 `delivery: "unknown"` 记录；
2. 当前页面**没有**可见 Stop 按钮 / 正在生成的任务，且精确匹配目标路由与账号；
3. 清理后短暂复核（约 250ms）确认输入框保持为空且草稿未回弹，并记录不含任何提示词/草稿正文或凭据的元数据审计日志 `draft_auto_cleared`（`scope`、`draftLength`、`hashPrefix`、`lineCount`）。

若任一条件不满足，仍会 **fail closed** 返回 `409 DRAFT_PRESENT` 并附带具体原因（`unresolved_unknown_guard` / `generation_active` / `clear_failed`）。默认关闭以保护人工草稿。

## 架构说明

项目由三层松耦合组件组成，全部运行在用户本机，不依赖任何远端中转服务器：

```text
本地 CLI Agent / MCP 客户端 / OpenAI 兼容客户端
        │
        ├── [MCP stdio] ──▶ bridge/mcp-server.mjs
        │                        │ (本机 HTTP)
        └── [HTTP /v1/*] ───────▶▼
                           bridge/daemon.mjs (仅绑定 127.0.0.1:18765)
                                 │ (本机 WebSocket + Token 鉴权 + 全局 FIFO 队列)
                                 ▼
                    Chrome MV3 扩展 (dist/)
                    ├── background.js (SessionTaskStore 持久化队列 + alarms 看门狗)
                    ├── content-gemini.js (DOM 注入、流式监听、正文清洗)
                    ├── content-chatgpt.js (可选：ChatGPT 网页端斜杠指令与悬浮面板)
                    └── popup.html / popup.js (本地桥接开关、Token 配置与紧急停止)
                                 │
                                 ▼
                     浏览器已登录的 Gemini 网页端
```

## 核心功能清单

- **本地 MCP Server（`stdio`）**：提供 `ask_gemini_web` 与 `gemini_bridge_status` 工具，启动时如本机守护进程未运行可自动拉起；默认复用 Muse 通用。
- **本地 OpenAI 兼容端点**：同一守护进程暴露 `/v1/models`、`/v1/chat/completions`（支持非流式与 `stream: true` 增量 SSE）及 `/health`。
- **附件回传层**：自动提取 Gemini 助手回复区生成的图片、PDF/Office/zip/代码/文本文件与 Canvas 文本，落盘到 `~/GeminiBridgeFiles/<YYYY-MM-DD>/` 并通过 Bearer 鉴权下载接口回传给远程调用方。
- **心跳/过期连接与受控恢复**：daemon 以心跳判断扩展连接健康度并拒绝向过期连接派发任务；扩展重载后对旧 Gemini 标签页做内容脚本就绪探测与受控注入恢复（保留已有对话）；相同 taskId 幂等执行避免重复生成；区分扩展未接单、页面未响应、Gemini 超时与附件回传失败诊断。
- **Token 鉴权与回环隔离**：本机守护进程仅监听 `127.0.0.1`，所有 HTTP 与 WebSocket 请求均需校验本机随机生成的 Bearer Token（新版扩展通过 WebSocket 子协议传递凭据，连接地址中不含 Token）；扩展侧强制拒绝非 `127.0.0.1` / `localhost` / `[::1]` 的 WebSocket 连接地址。
- **全局串行队列与限速**：无论本地有多少个并行 Agent 同时发起请求，守护进程与扩展均按 FIFO 严格串行调度，并强制保持最小发送间隔，降低高频并发风险。
- **本地敏感凭据扫描**：转发给网页端前默认扫描常见敏感凭据模式（API Key、AWS Key、PEM 私钥、JWT、GitHub PAT、Bearer Token 等），命中即拦截。
- **MV3 抗休眠与 Trusted-Types/CSP 合规**：基于 `chrome.storage.session` 状态机与 `chrome.alarms` 看门狗恢复任务；构建期静态扫描全仓禁止 `innerHTML` / `outerHTML` / `insertAdjacentHTML` / `eval`。

## 环境要求

- Node.js 22+（内置 `fetch` 与 `WebSocket`，`bridge/` 目录零第三方运行时依赖）
- Chrome / Edge 120+

## 安装与构建步骤

```bash
git clone <your-repo-url>
cd GeminiWebBridge

npm install
npm run typecheck
npm test
npm run build
```

加载 Chrome 扩展：

1. 打开 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择构建生成的 `dist/` 目录。
3. 在同一浏览器中登录 `https://gemini.google.com`（建议将 Gemini 保持在可见标签页或独立小窗中，避免浏览器后台节流）。

## 配置与使用说明

### 1. 初始化本机 Token

运行以下命令会在 `~/.gemini-web-bridge/auth.json`（权限 `0600`）生成随机本机凭据并打印配置：

```bash
npm run bridge:token
```

配置结构可参考根目录下的 `config.example.json`：

```json
{
  "host": "127.0.0.1",
  "port": 18765,
  "token": "REPLACE_WITH_YOUR_GENERATED_LOCAL_TOKEN"
}
```

可通过环境变量覆盖默认配置：
- `GEMINI_BRIDGE_HOME`：自定义 `auth.json` 存放目录
- `GEMINI_BRIDGE_PORT`：自定义本地监听端口（默认 `18765`）
- `GEMINI_BRIDGE_TOKEN`：显式指定鉴权 Token（优先级高于 `auth.json`）

### 2. 在 Chrome 扩展弹窗中启用本地桥接

1. 点击浏览器工具栏的 **GeminiWebBridge** 图标。
2. 勾选启用本地桥接，保持地址为 `ws://127.0.0.1:18765/ws`。
3. 粘贴 `~/.gemini-web-bridge/auth.json` 中的 `token`，点击 **保存并连接**。

### 3. 接入本地 MCP 客户端

参考根目录的 `mcp.example.json`，将路径替换为你本机的实际路径后加入 MCP 客户端配置：

```json
{
  "mcpServers": {
    "gemini-web-bridge": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/GeminiWebBridge/bridge/mcp-server.mjs"]
    }
  }
}
```

可用 MCP 工具：
- `gemini_bridge_status()`：检查守护进程状态、扩展连接状态与鉴权就绪状态。
- `ask_gemini_web(prompt, conversation?, task_name?, model?, new_chat?, timeout_ms?, allow_secrets?)`：发送提示词并返回 Gemini 网页端回复；若回复区产生附件，会在文本回复后追加附件元信息 JSON（及 `structuredContent.attachments`），不含内联 base64。

### 4. 启动与调用 OpenAI 兼容端点

MCP 客户端拉起 `mcp-server.mjs` 时会自动在后台启动守护进程；也可手动前台启动：

```bash
npm run bridge:daemon
```

- **Base URL**：`127.0.0.1:18765/v1`（HTTP 协议）
- **API Key**：`~/.gemini-web-bridge/auth.json` 中的 `token`
- **可用模型**：`gemini-web`、`gemini-web-thinking`
- **健康检查**：`GET /health`（端口 `127.0.0.1:18765`）

### 5. ChatGPT 网页端内置用法（可选）

打开 `https://chatgpt.com` 后：
- 输入 `/gemini 你的问题` 按 Enter 可直接呼出侧边栏流式查看回复；
- 点击回复下方的「交给 Gemini 复核」可一键复核。

### 6. 附件回传层（图片 / 文档 / Canvas 文本）

Gemini 助手回复区生成的内容会由扩展自动提取、经 WebSocket 以 base64 回传给守护进程，守护进程校验后落盘，并只在响应中返回元信息与可供拉取的下载地址。

#### 输出目录与限制配置

- **默认输出目录**：`~/GeminiBridgeFiles/<YYYY-MM-DD>/`（按本地日期分目录）。
- **目录覆盖**：环境变量 `GEMINI_BRIDGE_FILES_DIR`（或 `GEMINI_BRIDGE_OUTPUT_DIR`），或 `createBridgeDaemon({ outputDir })`。
- **限制**（默认值，可用环境变量或 daemon 选项覆盖）：
  - 单文件上限：20 MiB（`GEMINI_BRIDGE_MAX_ATTACHMENT_BYTES` / `maxAttachmentBytes`）
  - 附件数量上限：10（`GEMINI_BRIDGE_MAX_ATTACHMENTS` / `maxAttachments`）
  - 总大小上限：40 MiB（`GEMINI_BRIDGE_MAX_TOTAL_ATTACHMENT_BYTES` / `maxTotalAttachmentBytes`）
- **Muse 下载地址前缀（持久化配置）**：`downloadUrl` 的基址按优先级 `daemon 选项 publicBaseUrl` > 环境变量 `GEMINI_BRIDGE_PUBLIC_BASE_URL` > 非敏感配置文件 `~/.gemini-web-bridge/config.json` 中的 `publicBaseUrl` 解析（可选环境变量 `GEMINI_BRIDGE_CONFIG_DIR` / `GEMINI_BRIDGE_CONFIG_PATH` 覆盖配置路径）。即使后续由 MCP 自动拉起 daemon 且未设置环境变量，也会读取 `config.json`，因此元信息里的 `downloadUrl` 仍指向 Tailscale 8443 等远程可达地址，而不会退回不可达的本机地址。

  配置文件只保存非敏感值，**不要写入 Token**；Token 仍只保存在 `auth.json`，鉴权语义不变。示例：

  ```json
  {
    "publicBaseUrl": "https://your-mac.tailnet.ts.net:8443"
  }
  ```

  首次手动启动 daemon 时若设置了 `GEMINI_BRIDGE_PUBLIC_BASE_URL`，daemon 也会尽力将该非敏感基址写入 `config.json`，便于之后 MCP 无环境变量自动拉起时继续生效。未配置时 `downloadUrl` 回退到本地 `http://127.0.0.1:18765`；`localUrl` 始终是本机地址，`downloadPath` 是相对路径。

#### 附件提取范围

- **只扫描 Gemini 助手回复区**（`model-response` / 助手消息容器），显式排除 `user-query`、用户上传区与输入框；按回复分组，适配器只取本次新回复，避免误取旧消息或用户上传附件。
- **图片**：回复区中的 `<img>`（含 `blob:`、`data:`、https 地址），在页面上下文 `fetch` 后转 base64。
- **文档/代码/文本文件**：回复区中的下载链接、`download` 链接、`blob:` 链接、带下载语义的按钮（含点击后在页面内生成的下载链接），在页面内获取字节并转 base64。
- **Canvas 文本**：`canvas-panel` / `canvas-document` / `canvas-output` / `generated-canvas` / Canvas 编辑器等输出中的 Markdown、纯文本直接抓取为 `text/markdown` 或 `text/plain` 附件（`kind: "canvas"`）。
- 没有附件时，HTTP / MCP 响应与旧版一致（不新增字段）。

#### 返回格式（元信息，不含 base64）

- `POST /bridge/ask` 在存在附件时附带 `attachments` 数组；每项包含：`id`、`filename`、`originalFilename`、`mimeType`、`size`、`kind`（`image` / `file` / `canvas`）、`source`、`responseIndex`、`order`、`stored`，成功落盘时还有 `dateDir`、`storedFilename`、`path`（本机绝对路径）、`downloadPath`、`downloadUrl`、`localUrl`、`createdAt`。
- `POST /v1/chat/completions` 非流式：`choices[0].message.content` 仍是纯文本；存在附件时顶层增加 `attachments`，并在 `choices[0].message.attachments` 放置同一份元信息。
- `POST /v1/chat/completions` 流式：在 `finish_reason: "stop"` 的最后一个 SSE chunk（`data: [DONE]` 之前）附带 `attachments` 字段；其余内容增量不变。
- MCP `ask_gemini_web`：第一个 `content` 仍是 Gemini 文本回复；有附件时追加第二个 JSON 文本块 `{ "attachments": [...] }` 及 `structuredContent.attachments`。
- 超限或未落盘的附件仍返回元信息，但 `stored: false`、`rejected: true`、`reason`（如 `file_too_large`、`executable_not_allowed`、`type_mismatch`、`invalid_base64`、`total_size_exceeded`），没有 `path` / `downloadUrl`，且无法通过下载接口拉取。

#### 安全规则

- **类型白名单**：图片（png/jpg/jpeg/gif/webp/bmp/avif/svg 等）、PDF、Office（docx/xlsx/pptx/doc/xls/ppt）、zip、文本与代码文件（txt/md/json/csv/xml/yaml/html/css/js/ts/py/go/rs/java/c/cpp 等）。
- **可执行文件一律拒绝**：按扩展名（exe/msi/dmg/pkg/app/com/scr/bat/cmd/sh/bash/zsh/ps1/jar/apk/dll 等）、MIME（`application/x-msdownload`、`application/x-sh` 等）以及魔数（PE `MZ`、ELF、Mach-O、`#!` shell 脚本、DMG/`xar!` 等）多重校验；伪装扩展名的可执行字节同样拒绝。
- **单文件与总量限制**：在解码 base64 后检查真实字节大小；超限仅返回元信息，不写盘、不提供下载。
- **文件名清洗**：取 basename、去除路径分隔符/控制字符/`..`/非法字符并限长；落盘名为 `<id>__<清洗后的文件名>`，冲突时追加 `_1`、`_2` 后缀，不覆盖已有文件；所有写入严格限制在输出根目录内。
- **下载防护**：仅允许下载已在索引中登记且 `stored: true` 的附件；校验 id、文件名、真实路径，拒绝目录穿越、路径分隔符、非法编码与符号链接逃逸。
- **非法输入**：非法 base64、缺失内容、非对象条目会安全跳过或标记拒绝，不会使进程崩溃。
- 元信息响应不包含内联 base64；输出目录下的 `.attachments-index.json` 仅用于跨重启解析已登记附件。

#### 下载接口与示例

```http
GET /attachments/<id>/<encodedFilename>
Authorization: Bearer <token>
```

- 与 daemon 同一端口 `127.0.0.1:18765`，通过现有 Tailscale Serve `8443` 自动可达，无需修改 ACL。
- 带正确 Bearer：`200`，返回文件字节，响应头含正确的 `Content-Type`、`Content-Disposition: attachment; filename="..."; filename*=UTF-8''...`、`X-Content-Type-Options: nosniff`。
- 无认证或错误 token：`401`；附件不存在、未登记、文件名不匹配或越界：`404`。
- 示例（从 `auth.json` 读取 token，切勿打印到终端或日志）：

```bash
export TOKEN="$(node -e "const a=require(process.env.HOME+'/.gemini-web-bridge/auth.json');process.stdout.write(a.token)")"
# 使用返回元信息中的 downloadPath / downloadUrl，例如：
curl -fL -H "Authorization: Bearer $TOKEN" \
  "https://your-mac.tailnet.ts.net:8443/attachments/att_xxxxxxxxxxxxxxxx/report.pdf" \
  -o report.pdf
unset TOKEN
```

### 7. 运行维护、受控部署与验收

#### 7.1 受控部署、启动与重启

- **手动前台启动**：`npm run bridge:daemon`（仅监听 `127.0.0.1:18765`）。
- **LaunchAgent 常驻部署**：在 `~/Library/LaunchAgents/` 放置一个仅托管本机 daemon 的 plist（文件名和 Label 使用你自己的通用命名，例如 `com.example.gemini-web-bridge`），示例：

  ```xml
  <key>Label</key><string>com.example.gemini-web-bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/path/to/GeminiWebBridge/bridge/daemon.mjs</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/tmp/gemini-web-bridge.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/gemini-web-bridge.err.log</string>
  ```

  加载/启用后，daemon 退出（崩溃、重启、睡眠唤醒后）会被 LaunchAgent 自动拉起；本地 MCP 客户端在 daemon 不可用时也会尝试自动拉起。守护进程不会把 Token 写入日志。
- **受控重启流程**：
  1. 先确认没有进行中的请求：`curl -s http://127.0.0.1:18765/health` 中 `activeRequestId` 为 `null` 且 `daemonQueueLength` 为 `0`。
  2. 重启 LaunchAgent（例如 `launchctl kickstart -k gui/$(id -u)/com.example.gemini-web-bridge`），或结束进程后等待 LaunchAgent/MCP 自动拉起；扩展会在约 2 秒内自动重连。
  3. 确认健康（输出不含 Token）：

     ```bash
     curl -s http://127.0.0.1:18765/health
     ```

     期望 `extensionConnected=true`、`extensionHealthy=true`、`extensionSocketOpen=true`、`extensionStale=false`、`extensionLastError=null`，且 `attachmentsPublicBaseUrl` 为持久化配置的远程/Tailscale 基址。
- **Token 轮换**：运行 `npm run bridge:token` 后重启 daemon，并在 Chrome 扩展弹窗重新保存新 Token；旧 Token 请求应返回 `401`。切勿在终端回显、日志、Issue 或 PR 中输出 Token。
- **非敏感配置分离**：`~/.gemini-web-bridge/auth.json`（`0600`）仅保存 Token/端口；`~/.gemini-web-bridge/config.json`（`0600`）只保存 `publicBaseUrl` 等非敏感配置，勿提交到仓库。

#### 7.2 扩展重载与旧 Gemini 标签页受控恢复

- 更新扩展代码后执行 `npm run build`，在 `chrome://extensions/` 点击 **GeminiWebBridge** 的“重新加载”。`manifest.json` 包含 `scripting` 权限，用于重载后向既有 Gemini 标签页受控注入内容脚本。
- 派发任务前后台会先向目标标签页发送 `GET_GEMINI_TASK` 做就绪探测：
  - **就绪**：直接使用该标签页，不刷新、不跳转，已有 Gemini 对话保持不变。
  - **缺少接收端**（Chrome 报 `Receiving end does not exist`，常见于扩展重载后的旧标签页）：通过 `chrome.scripting.executeScript` 将当前 `content-gemini.js` 注入现有文档，随后重试探测；不整页刷新，以保护已有对话。
  - **页面超时/仍无响应**：固定路由派发时返回 `CONVERSATION_NAVIGATION_FAILED`，其他入口返回 `PAGE_UNRESPONSIVE` 并附带原因（`unresponsive` / `injection_failed`），不会自动导航或改写已有对话。
- **避免重复生成**：
  - 固定路由在发送执行命令前记录 `dispatchedAt` 标记。
  - 若扩展重载/页面失联导致旧内容脚本状态丢失，后台会中止该任务并报 `PAGE_UNRESPONSIVE`，不会自动重发提示词。
  - 内容脚本对相同 `taskId` 做幂等保护：执行中重复投递不会重启任务，已完成任务的重复投递会回放缓存结果而不是再次生成。
- 重载验收：保留一个已有 Gemini 对话标签页 → 重新加载扩展 → 显式传入该页 `conversation` 发起请求，确认页面未刷新、对话未丢失且回复与附件正常；同一任务重发不会产生第二次生成。

#### 7.3 睡眠唤醒与心跳验收

- daemon 每 20 秒向扩展发送应用层 `PING`（同时发送 WebSocket ping）；超过 45 秒未收到扩展任何消息（含 `PONG`/`STATUS_REPORT` 等）即判定连接过期：健康状态返回 `extensionStale=true`、`extensionConnected=false`，主动关闭过期 socket，并在派发时拒绝返回 `EXTENSION_STALE`（不会向死连接发任务）。扩展侧超过 60 秒未收到 daemon 消息也会在下次 alarm/`ensureConnected` 时主动重连。
- **验收步骤**：
  1. 让 Mac 进入睡眠后唤醒（或模拟断网/daemon 重启）；观察扩展约 2 秒内自动重连。
  2. 请求 `GET /health`，确认 `extensionConnected=true`、`extensionHealthy=true`、`extensionStale=false`、`extensionSocketOpen=true`，且 `extensionLastPongAgeMs` 处于心跳间隔内、`extensionLastError=null`。
  3. 发起一次简单 `ask_gemini_web` 确认文本正常；再生成一次图片/文档附件，确认元信息、落盘目录及 Bearer 下载均正常。
  4. 若睡眠/重启期间有请求等待，可能快速得到 `EXTENSION_STALE`/`EXTENSION_DISCONNECTED` 而不是长时间假死；待连接恢复后重新发起即可。

#### 7.4 故障诊断与错误码

- **完成判定**：同时跟踪回复文本与回复区媒体内容（图片 `img`/`generated-image`、Canvas 面板/编辑器、下载链接）；即使 Gemini 只返回图片/媒体而没有文字，也会在停止按钮消失、媒体内容稳定且结束操作栏出现后正常完成并提取附件，不会因等待文本而拖到 90 秒超时。
- **附件抓取保护**：页面内单次附件 `fetch` 默认 10 秒超时，整体附件提取默认 15 秒超时；超时或失败时保留文本回复并通过 `attachmentError` 回报，不阻塞任务完成。
- **幂等与新任务隔离**：同一 `taskId` 在内容脚本中重复投递会复用缓存结果/执行态；旧任务被中止后其迟到结果不会清空或干扰新任务的 tracker 状态。
- **最小诊断字段**：HTTP 错误响应可能附带非敏感 `diagnostics`（如 `stage`、`elapsedMs`、`accepted`、`chunksReceived`、`lastChunkAgeMs`、`lastTextLength`、`hasMedia`、`stopVisible`、`actionBarPresent`），不包含提示词、回复正文或 Token。

| 错误码/字段 | 典型含义 | 建议处理 |
| --- | --- | --- |
| `EXTENSION_DISCONNECTED` (503) | 扩展 WebSocket 未连接 | 检查扩展弹窗开关/Token 与 daemon 是否运行，等待自动重连 |
| `EXTENSION_STALE` (503) | 扩展连接心跳超时（socket 可能仍显示打开但已失活） | 无需手动操作，daemon 会关闭过期连接，扩展约 2 秒内重连 |
| `EXTENSION_NO_ACK` (504) | 扩展已连接但 15 秒内未接单（`TASK_ACCEPTED`），常见于扩展 Service Worker 失联 | 检查扩展后台/弹窗状态，稍后重试 |
| `PAGE_UNRESPONSIVE` (504) | 内容脚本缺失/注入失败/未响应，或发送后 20 秒内 Gemini 页面未产生响应 | 查看原因字段；必要时手动刷新 Gemini 标签页；后台不会重复发送提示词 |
| `TIMEOUT` (504) | 已接单但 Gemini 生成超过请求 `timeout_ms` | 可增大 `timeout_ms` 或稍后重试 |
| `AUTH_REQUIRED` / `GEMINI_BLOCKED` / `GEMINI_RATE_LIMITED` / `SELECTOR_FAILED` | Gemini 登录/风控/限流/页面选择器异常 | 在浏览器完成登录/验证或更新选择器 |
| `attachmentError` 或附件项 `stored:false, rejected:true, reason` | 附件提取/落盘失败或单文件被安全策略拒绝（如 `file_too_large`、`executable_not_allowed`、`invalid_base64`） | 文本回复仍保留；按 `reason` 修正或重新生成 |
| `attachmentError` 包含 `附件回传落盘失败` | daemon 写盘异常 | 检查输出目录权限与磁盘空间 |

#### 7.5 WebSocket URL 与日志脱敏

- 运行时扩展连接地址固定为 `ws://127.0.0.1:18765/ws`，不包含查询参数 Token 或 `user:pass@` 凭据；Token 仅通过 WebSocket 子协议 `gemini-bridge, auth.<hex>` 传递。
- 扩展保存/展示的 `wsUrl` 会自动清洗：移除 URL 中的 username/password、`token/auth/key/secret/credential/session` 查询参数与 fragment。
- daemon 启动日志与错误日志只输出 host/port、配置文件路径、附件目录等非敏感信息，不输出 Token。

#### 7.6 回滚步骤与分阶段验收证据

**回滚步骤**

1. 先记录当前提交与上一个可部署提交：`git rev-parse HEAD`、`git log --oneline -3`（本次交付为附件回传基线 `44785af` 之上的可靠性修复提交）。
2. 回滚代码：在功能分支使用 `git revert <commit>`（或检出上一可部署提交/发布标签）；不要 force-push `main`，只在功能分支需要时使用带 lease 的推送。
3. 重新构建：`npm run build`；在 `chrome://extensions/` 重新加载扩展；通过 LaunchAgent/MCP 受控重启 daemon。
4. 验证回滚后 `curl -s http://127.0.0.1:18765/health` 返回 `ok=true`，并确认扩展已连接；不要删除 `~/.gemini-web-bridge/auth.json`、`~/.gemini-web-bridge/config.json` 或 `~/GeminiBridgeFiles` 中已生成的附件。
5. 跨 1.2.0 回滚时请同时恢复配套的扩展、daemon 和 MCP，保留映射文件。旧版本不支持固定路由。

**分阶段验收预期证据**（供真实环境操作，全程不要输出 Token）

- **阶段 0 — 可复现构建**：`npm test` 15 个测试文件 102/102 通过、`npm run typecheck` 通过、连续两次 `npm run build` 的 `dist/` 文件 SHA-256 一致，`dist/manifest.json` 包含 `tabs/storage/alarms/scripting` 权限。
- **阶段 1 — daemon 部署与重启**：`GET /health` 返回 `ok=true`、`extensionConnected=true`、`extensionHealthy=true`、`extensionSocketOpen=true`、`extensionStale=false`、`extensionLastError=null`，且 `attachmentsPublicBaseUrl` 为配置的远程/Tailscale 基址；旧 Token 请求返回 401、轮换后的新 Token 请求成功；日志与命令输出不含 Token。
- **阶段 2 — Chrome 扩展重载**：在 `chrome://extensions/` 重载扩展后，既有 Gemini 标签页 URL 与对话保持不变；对已有对话显式传入该页 `conversation` 发起请求成功；若旧内容脚本已失效，后台自动受控注入 `content-gemini.js` 而不刷新页面；重复同一 `taskId` 不产生第二次生成。
- **阶段 3 — Mac 真实睡眠唤醒**：睡眠唤醒后约 2 秒内扩展自动重连；`GET /health` 的 `extensionConnected/extensionHealthy` 恢复为 `true`、`extensionStale=false`、`extensionLastPongAgeMs` 处于心跳间隔内；简单 `ask` 成功；若睡眠期间已有请求等待，可能收到 `EXTENSION_STALE`/`EXTENSION_DISCONNECTED`，重连后重试成功。
- **阶段 4 — Muse 真实生成并下载**：Muse 发起图片生成请求后，HTTP/MCP 响应含附件元信息（`stored:true`、`filename`、`mimeType`、`size`、`path`、`downloadPath`、`downloadUrl`，无内联 base64），文件落在 `~/GeminiBridgeFiles/<YYYY-MM-DD>/`；经配置的 Tailscale 8443 地址带 Bearer 下载返回 200 且内容哈希与落盘文件一致，无 Bearer 返回 401；记录文件名、大小、SHA-256 与 HTTP 状态作为验收证据。

## 安全说明

- 请勿将 `~/.gemini-web-bridge/auth.json`、`.env` 或包含真实 Token 的握手日志提交到公开仓库或粘贴到外部对话中。
- 本地守护进程仅监听 `127.0.0.1`，请勿通过反向代理或端口转发将其暴露到公网或不可信局域网。
- 轮换 Token 后，请重启本地守护进程并在 Chrome 扩展弹窗中重新保存新 Token。
- 如遇异常任务或失控调用，可随时在扩展弹窗点击 **紧急停止** 中断当前生成并清空队列。

## 免责声明

本项目仅作为**个人技术学习与本地工作流实验工具**提供，按“现状（AS IS）”分发，不附带任何明示或暗示的担保。

- 本项目**不鼓励、也不用于**绕过任何服务的付费墙、访问限制或商业化接口规范；如需稳定、合规的生产级调用，请使用官方 API。
- 使用者应自行确认并遵守所访问网站及平台的服务条款（ToS）与相关法律法规，因使用本项目导致的账号限制、封禁、数据丢失或其他任何后果均由使用者自行承担。

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
