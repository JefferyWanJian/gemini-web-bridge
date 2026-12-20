# GeminiWebBridge

个人学习与实验性开源项目：通过 Chrome Manifest V3 扩展与零第三方依赖的本机守护进程，将浏览器中已登录的 Gemini 网页版桥接给本地 CLI Agent（MCP）以及兼容 OpenAI 协议的本地客户端，同时支持在 ChatGPT 网页端快速调用 Gemini 网页端。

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

- **本地 MCP Server（`stdio`）**：提供 `ask_gemini_web` 与 `gemini_bridge_status` 工具，启动时如本机守护进程未运行可自动拉起；默认每次开启新对话（`new_chat: true`）以隔离多工作区上下文。
- **本地 OpenAI 兼容端点**：同一守护进程暴露 `/v1/models`、`/v1/chat/completions`（支持非流式与 `stream: true` 增量 SSE）及 `/health`。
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
- `ask_gemini_web(prompt, new_chat?, timeout_ms?, allow_secrets?)`：发送提示词并返回 Gemini 网页端回复。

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
