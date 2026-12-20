---
name: gemini-web-bridge
description: 通过本机 GeminiWebBridge v1.2.3 守护进程调用浏览器中已登录的 Gemini 网页版/Pro，支持固定对话续聊、固定通道（x/radar/research）、模型选择、查看桥接状态与下载附件回传。当用户要求用本机 Gemini 网页版/Pro、固定对话通道或检查本地桥接时使用本技能；不要误调按量收费的 gemini-api-* skill。
---

# GeminiWebBridge 本机调用技能

本技能通过零依赖薄 CLI 脚本直接调用本机 `GeminiWebBridge v1.2.3`（`http://127.0.0.1:18765`）HTTP 接口，复用浏览器中已登录的 Gemini 网页版会话。

> **运行时版本要求**：本技能需要 **`GeminiWebBridge v1.2.3`** 运行时（`/health` 返回 `fixedConversations: true`）。仓库 `main` 分支当前仍为 `v1.1.0`（不含固定对话、固定通道与模型切换等能力），请勿混淆。

## 1. 定位与安全边界

- **本地网页态，非官方付费 API**：需要调用本机已登录 Gemini 网页版/Pro 时使用本技能，**不要误调收费的 `gemini-api-*` skill**。
- **全局串行排队**：守护进程按 FIFO 串行调度并强制发送间隔（默认 `2500ms`），不要并发狂发请求。
- **严禁自动重试**：遇到超时或错误码（如 `504 TIMEOUT`、`409 CONVERSATION_PENDING`）先查状态或人工核对网页是否已提交，不要自动重发。
- **严禁泄露 Token**：脚本自动从 `${GEMINI_BRIDGE_HOME || ~/.gemini-web-bridge}/auth.json` 读取 `{ host, port, token }`，不要 `cat auth.json`、不要打印或把 Token 写入日志/回复。
- **内置凭据扫描**：服务端默认拦截 API Key、PEM 私钥、JWT、GitHub PAT、Bearer Token 等敏感模式；仅在确认内容安全时才显式传 `--allow-secrets`。

## 2. MCP vs 本技能脚本怎么选

当前已知环境状态：
- 本机后台守护进程已运行 **`v1.2.3`**（`fixedConversations: true`）。
- 仓库工作区 `.mcp.json` 仍指向 **`v1.1.0`** 的 `bridge/mcp-server.mjs`，存在以下缺口：
  - 缺少 `conversation`、`task_name`、`model` 参数且丢弃返回中的 `conversationId`；
  - 强制发送 `new_chat: args.new_chat !== false`，省略 `new_chat` 时会向 `1.2.3` 发送 `new_chat: true`，每次误开新对话而不会复用 `Muse 通用`。

**选用规则**：在 MCP 切换到 `1.2.3` 之前，凡涉及**固定对话、续聊、固定通道（`x`/`radar`/`research`）、指定模型（氦/Helium/Neon）或下载附件回传**，优先使用本技能脚本；仅需最简单检查时也可辅以 `gemini_bridge_status`。

## 3. 脚本路径

- 仓库内路径：`skills/gemini-web-bridge/scripts/gemini-web-bridge.mjs`（请相对于你的仓库根目录引用，不要硬编码个人绝对路径）。
- 若本目录已复制到某个 Agent/Bot 的 skills 目录下，使用相对路径：`scripts/gemini-web-bridge.mjs`（需 Node.js 22+，直接 `node <script>` 或可执行 `./scripts/gemini-web-bridge.mjs`）。

常用环境变量（按需覆盖）：`GEMINI_BRIDGE_HOME`、`GEMINI_BRIDGE_HOST`、`GEMINI_BRIDGE_PORT`、`GEMINI_BRIDGE_TOKEN`、`GEMINI_BRIDGE_URL`（仅限合法 `http`/`https` 无凭据 URL）。

## 4. 常用命令示例

以下以 `SCRIPT=skills/gemini-web-bridge/scripts/gemini-web-bridge.mjs` 为例：

```bash
# 1) 检查健康状态（免鉴权）与模型列表（Bearer）
node "$SCRIPT" status
node "$SCRIPT" status --json
node "$SCRIPT" models

# 2) 普通续聊（不传 --new-chat 时省略该字段，v1.2.3 默认复用 "Muse 通用"）
node "$SCRIPT" ask --prompt '总结刚才的要点'

# 3) 新建隔离对话（单次测试或跨任务隔离，不修改默认绑定）
node "$SCRIPT" ask --new-chat --timeout-ms 60000 --prompt '请只回复 OK，不要输出其他内容。'

# 4) 按任务名续聊 / 按 conversation ID 或官方 URL 续聊（<task_name> 需在 conversations.json 中配置）
node "$SCRIPT" ask --task '<task_name>' --prompt '补充对比表格' --json
node "$SCRIPT" ask --conversation '<16位小写hex或官方URL>' --account 0 --prompt '继续上一轮'

# 5) 走固定通道（POST /muse/<channel>/v1/chat/completions，与 --conversation/--task/--new-chat/--account/--no-popup 互斥）
node "$SCRIPT" ask --channel x --prompt '给 3 个 X 选题'
node "$SCRIPT" ask --channel radar --prompt '整理本周 AI 工具动态'
node "$SCRIPT" ask --channel research --model gemini-web-thinking --prompt '做深度分析'

# 6) 指定网页模型切换（仅在已绑定的既有对话内生效；网页菜单需存在唯一对应标签）
node "$SCRIPT" ask --task '<task_name>' --model helium --prompt '请详细推导'

# 7) 长文本输入（文件或 stdin）
node "$SCRIPT" ask --task '<task_name>' --prompt-file /path/to/prompt.md
cat /path/to/prompt.md | node "$SCRIPT" ask --new-chat --stdin

# 8) 自动下载本轮附件 / 单独下载附件（仅允许同源 /attachments/ 路径，禁用重定向）
node "$SCRIPT" ask --new-chat --download-dir ./out-files --prompt '生成一张绿色圆形图标'
node "$SCRIPT" download '/attachments/att_xxxxxxxx/report.pdf' --out ./report.pdf
```

## 5. 参数约束与错误码速查

- **互斥约束**：`--channel <x|radar|research>` 与 `--conversation` / `--task` / `--new-chat` / `--account` / `--no-popup` 互斥，脚本会在本地拒绝（退出码 `2`）。
- **范围约束**：`--timeout-ms` 为 `5000..600000`（默认 `120000`；`--channel` 下模型含 `thinking` 时默认 `600000`）；`--account` 为 `0..9999`；请求体上限 `2 MiB`；附件上限单文件 `20 MiB`、最多 `10` 个、总计 `40 MiB`。

| HTTP / 错误码 | 含义 | 处理建议 |
| --- | --- | --- |
| `2` (`AUTH_TOKEN_MISSING` / `EMPTY_PROMPT` / `INVALID_*` / `DOWNLOAD_ORIGIN_REJECTED`) | 本地参数或配置校验失败 | 检查参数、`auth.json` 是否存在或下载 URL 是否为同源 `/attachments/` |
| `400` (`SECRET_DETECTED` / `INVALID_CONVERSATION` / `CONVERSATION_ROUTE_CONFLICT`) | 敏感凭据拦截或对话参数非法/冲突 | 移除密钥文本；核对 16 位 hex ID 或官方 URL；移除冲突参数 |
| `401` (`invalid_api_key`) | Bearer Token 无效 | 检查是否轮换了 `auth.json` Token，确认与运行中 daemon 一致 |
| `404` (`CONVERSATION_UNMAPPED`) | `task_name` 或通道未在 `conversations.json` 映射 | 检查配置目录下的 `conversations.json`，不要退回通用对话 |
| `409` (`CONVERSATION_PENDING`) | 首次默认对话创建结果未知 | 暂停调用并人工核对网页与 `muse-default.json` |
| `422` (`MODEL_REQUIRES_CONVERSATION` / `MODEL_SWITCH_UNSUPPORTED`) | 切换模型缺少绑定对话或网页菜单不支持 | 绑定既有对话或核查网页端模型菜单标签 |
| `502` (`AUTH_REQUIRED` / `GEMINI_BLOCKED` / `GEMINI_RATE_LIMITED` / `SELECTOR_FAILED` / `CONVERSATION_MISMATCH`) | Gemini 未登录、风控、限流或页面异常 | 在已登录的浏览器中打开 Gemini 检查登录态与验证页面 |
| `503` (`EXTENSION_DISCONNECTED` / `EXTENSION_STALE` / `CONVERSATION_PROTOCOL_REQUIRED`) | 扩展未连接、心跳超时或版本不匹配 | 等待扩展重连或检查 `status` 输出的 `extensionVersion` / `fixedConversations` |
| `504` (`EXTENSION_NO_ACK` / `TIMEOUT` / `PAGE_UNRESPONSIVE`) | 扩展未接单、生成超时或页面无响应 | **不要自动重发**；先查看网页是否已提交，确认后再决定是否增大 `--timeout-ms` |
