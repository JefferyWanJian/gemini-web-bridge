# 1.2.3 固定对话与图片回复部署交接

部署包内的 REVISION 对应合并提交。先校验压缩包 SHA-256，再解压到独立临时目录，执行 `shasum -a 256 -c SHA256SUMS`。仅部署包内 bridge 和 dist，保留原有外部运行参数、配置与目录。包内 package.json 供版本核对，运行 daemon 和 MCP 无需安装依赖。

## 切换与保留

1. 暂停 Muse 调度和其他调用。确认健康检查的 activeRequestId、extensionQueueState.activeTaskId 为空且两端队列为零。核对 LaunchAgent 实际启动入口、配置目录及 ego lite 已加载扩展的目录和 ID。备份对应运行文件、现有 conversations.json、muse-default.json 并记录原先不存在的文件。不要输出完整健康响应、认证配置、目录或地址。
2. 保留原有 auth.json、config.json、publicBaseUrl 环境覆盖、附件目录和历史文件，保持 LaunchAgent、既有端口、代理和外部访问入口不变。不要把发布包解压到配置目录。若运行路径指向有用户差异的源码工作区，先由协调器决定独立部署位置，不覆盖用户修改。
3. 在空闲窗口停止旧 daemon 的派发，替换受控部署副本的 bridge 和 dist，受控重启现有服务。保持 Chrome 扩展禁用。在同一个 ego lite 配置文件中对同一目录、同一扩展 ID 执行一次重新加载，不删除扩展、不另装、不清空浏览器存储。原连接设置由扩展本地存储保留。重启常驻 MCP，确认仅 ego lite 建立连接。若扩展 ID 或目录改变，先停止切换。
4. 核验 /health 返回 serverVersion 和 extensionVersion 均为 1.2.3，extensionHealthy、fixedConversations 为 true，extensionStale 为 false，附件公开基址与切换前相同。健康检查不能证明网页模型或附件可用。

## 三任务绑定

用同一 ego lite 账号打开三个已存在、有历史回复的对话。核对业务归属，记录真实 ID 或带账号序号的官方对话 URL，避免把同一对话分给不同任务。若尚无对话，经授权可分别在原生 /bridge/ask 发送一次带 new_chat 为 true、无目标的初始化请求，核对返回 conversationId 与网页；结果未知时先人工核对，禁止自动重发。

用权限受限的临时 JSON 文件提供下表三个任务名到实际 ID 或 URL 的对象，格式见 README。以 daemon 相同配置目录环境在发布根目录执行 `node bridge/bind-muse.mjs < "$MAPPING_INPUT"`。工具只处理 conversations.json，校验三项完整、合法且 ID 不同，已有文件先按原内容备份，再保留其他键并原子替换。避免并发编辑。不会改动 Muse 通用的 muse-default.json 或读取认证文件。映射在派发时读取，无须为此重启。

| task_name 精确值 | 专用 OpenAI Base URL 路径 | 预期 POST 路径 |
| --- | --- | --- |
| Muse-X选题参谋 | /muse/x/v1 | /muse/x/v1/chat/completions |
| Muse-AI工具雷达 | /muse/radar/v1 | /muse/radar/v1/chat/completions |
| Muse-深度研究 | /muse/research/v1 | /muse/research/v1/chat/completions |

给每个任务单独设置连接器，保留原服务地址，仅替换末尾 /v1 路径。专用路径支持 GET models 和 POST chat/completions。请求体示例：

```json
{"model":"gemini-web","messages":[{"role":"user","content":"生成一张绿色圆形图案，只返回图片"}],"stream":false}
```

普通 /v1/chat/completions 请求可在顶层添加 task_name，原生 /bridge/ask 和 MCP ask_gemini_web 使用 prompt 与 task_name。显式 conversation 优先于普通 task_name。专用路径禁止显式 conversation，拒绝冲突任务名，忽略 legacy new_chat，缺映射报 CONVERSATION_UNMAPPED。

**先验证路径再开启自动任务。** 部署前在隔离接收端核对 Muse 实际拼接的路径和字段。若只支持统一连接器，用可控适配层根据可信任务标识转发到对应专用路径，未知任务直接拒绝。若 Muse 或代理同时剥离路径和任务字段，普通 /v1 无法区分通用请求和缺失身份的任务。此时保持三项任务停用，不允许退回通用。禁用客户端自动重试。

## 实测与回滚

- 分别以同一任务连续发两次带不同标记的请求。比对网页地址、用户消息增量、非流式顶层 conversationId 及 SSE 最终 stop 块 conversationId，核对三项互不串线，无新增对话。用不存在的任务验证未触发提交。
- 用现有 ego lite 在已绑定对话发送上面的纯图片请求。文字允许为空，必须有本轮图片、stored 为 true、无 attachmentError。用现有已授权下载链路核对下载状态 200、大小、格式和落盘 SHA-256 一致，未授权下载应拒绝。再经真实 Muse 连接器复验，单独记录客户端是否展示图片。超时请留存错误码和脱敏 diagnostics，先看网页是否已经提交。
- 模型专项先检查实际页面是否提供氦或 Helium 和 Neon 的明确标签。要求唯一模式按钮、通过 aria-controls 或 aria-owns 关联的菜单和唯一可用选项。用已绑定目标分别请求两个模型，确认徽标、URL、实际回复及每次仅一条新增消息。只在模拟菜单做过双向切换，真实网页缺少对应标签或控件关系时将阻断模型请求。常规模型固定路由及发图可独立验收。
- 回滚时暂停任务、排空请求、恢复配套 bridge 和 dist、重启原服务并在原 ego lite 配置中重载同一扩展。按需恢复映射备份，保留新增的绑定证据和附件。旧版无固定路由能力时保持三项任务停用。核对健康与原连接后再恢复其他调用。

## 持久化游标事件信箱与异步任务接口（仅 daemon + MCP）

本次增量 **不改动 Chrome 扩展协议与 `dist/`**，无需重装或重载扩展。所有新增接口沿用原有 Bearer 鉴权、敏感凭据扫描、固定对话隔离与全局 FIFO 单并发限速，且 **严禁自动重试/重发**。

### 存储与保留策略

- `${GEMINI_BRIDGE_HOME}/events.json`（`0600` 原子写）：单调递增 `cursor`，保留 **7 天** / 最多 **1000 条**；超出裁剪并推进 `minCursor`。仅保存轻量摘要与 `/attachments/...` 相对路径，不含 base64、Token 或 prompt 全文。
- `${GEMINI_BRIDGE_HOME}/jobs.json`（`0600` 原子写）：记录任务元数据（`jobId`/`taskId`/`status`/`channel`/`taskName`/`conversationId`/`errorCode`/`replyPreview`/`attachments`/`idempotencyKey`），保留 **7 天** / 最多 **500 条**。
- `${GEMINI_BRIDGE_HOME}/job-results/` 目录权限为 `0700`，每个有正文的成功任务单独原子写入 `<jobId>.json`（`0600`）。按 `savedAt` 保留 **7 天**，最多 **500 条**，启动和保存时清理。迟到的成功回复也会保存。事件和任务的 `textPreview`、`replyPreview` 仍限 500 字符。全文可能含敏感内容，按私有数据管理。
- **终态先落盘与迟到结果补落盘**：`done`/`failed`/`timed_out` 事件先原子写入 `events.json` 再更新任务并唤醒等待者；若 `504 TIMEOUT` 或断开后扩展仍回传该 `taskId` 的结果，daemon 会以 `lateResult: true` 补落盘为 `done`/`failed`（不重发）。
- **启动恢复**：重启时若 `jobs.json` 中仍有 `queued`/`started` 未决任务，安全收敛为 `failed`（`errorCode: "DAEMON_RESTARTED"`，提示人工核对网页），绝不自动重新提交。

### 新增 HTTP 接口

1. `POST /v1/jobs`：接收与 `/bridge/ask` 相同参数（兼容别名 `task`/`account`/`upload_ids`/`no_popup` 及 `channel`、`idempotency_key`），立即返回 `202` `{ jobId, status: "queued", cursor, next_cursor, deduplicated }`；相同 `idempotency_key` 直接返回已有任务。
2. `GET /v1/events/wait?since=<cursor>&timeout=<sec>&limit=<n>`（兼容 `timeoutSeconds`，上限 `55` 秒）：有新事件立即返回，超时返回空数组与 `timedOut: true`；当 `minCursor > 1 && since < minCursor - 1` 时返回 `410 CURSOR_EXPIRED`（含 `min_cursor`、`latest_cursor`）。
3. `GET /v1/jobs?limit=50`（上限 `100`，最新倒序）与 `GET /v1/jobs/:jobId`：供 `CURSOR_EXPIRED` 对账与单任务结果查询。
4. 收到 `job.done` 后，带原有 Bearer 鉴权调用 `GET /v1/jobs/:jobId/result`。成功返回 `200`，顶层字段为 `ok: true`、`jobId`、`status: "done"`、`delivery: "sent"`、`conversationId`、`text`、`textLength`、`textBytes`、`truncated`、`attachments`、`attachmentStatus`、`attachmentError`、`savedAt`（ISO 时间），迟到时另有 `lateResult: true`。正文超过 2 MiB（2,097,152 UTF-8 字节）时保留完整字符前缀，`truncated: true`，`textLength`（JavaScript UTF-16 码元数）和 `textBytes` 始终表示原文长度。

未授权返回 `401`，编码错误返回 `400 INVALID_JOB_ID`。无可读全文时返回 `404` 和 `{ "ok": false, "code": "JOB_RESULT_NOT_FOUND", "error": "Job result not found" }`。任务记录仍在时附带 `status` 和 `delivery`（可能为 `null`）。未完成、失败、无正文、已清理、写入失败或升级前已完成的任务都可能返回此响应。可继续等事件或查任务状态，勿自动重发。

### 新增 MCP 工具

在保留 `ask_gemini_web` 与 `gemini_bridge_status` 的基础上新增：
- `gemini_submit_job`（调 `POST /v1/jobs`）
- `gemini_wait_events`（调 `GET /v1/events/wait`，透传 `410 CURSOR_EXPIRED` 的 `min_cursor`/`latest_cursor`）
- `gemini_list_jobs`（调 `GET /v1/jobs`）
- `gemini_get_job`（调 `GET /v1/jobs/:jobId`）
- `gemini_get_job_result`（调 `GET /v1/jobs/:jobId/result`，接受 `jobId` 或 `job_id`，需使用新版 MCP 进程）

### 调用示例

```bash
# 需预先注入 TOKEN（勿在终端或日志中回显）
curl -sS -X POST "http://127.0.0.1:18765/v1/jobs" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"prompt":"生成测试摘要","task_name":"Muse-深度研究","channel":"muse-cloud","idempotency_key":"demo-1"}'

curl -sS "http://127.0.0.1:18765/v1/events/wait?since=0&timeout=25" \
  -H "Authorization: Bearer $TOKEN"

curl -sS "http://127.0.0.1:18765/v1/jobs?limit=20" \
  -H "Authorization: Bearer $TOKEN"
```

### 弹性与运维可观测性增量（仅 daemon + MCP）

本次增量同样 **不改动 Chrome 扩展协议与 `dist/`**，保持全局 FIFO 串行、固定对话隔离与 **严禁自动重试/重发**。

#### 1. `bridge.needs_attention` / `bridge.recovered` 运维事件

`events.json` 中除原有 `job.*` 事件外，新增两类严格白名单事件（仍参与 `cursor`/`since`/`410 CURSOR_EXPIRED`，并立即唤醒长轮询 `GET /v1/events/wait`）：

- 允许字段（严格白名单，绝不含 prompt、回复、Token、Cookie、带查询参数 URL 或本地路径）：
  `cursor`, `eventId`, `eventType` (`"bridge.needs_attention" | "bridge.recovered"`), `reasonCode`, `severity` (`"warning" | "error" | "info"`), `source` (`"extension" | "gemini" | "conversation" | "breaker"`), `jobId`, `channel`, `taskName`, `timestamp`。
- 覆盖 `reasonCode`：
  - `EXTENSION_DISCONNECTED` / `EXTENSION_STALE`（`source: "extension"`，`warning`）：在活跃 `GET /v1/events/wait`（`timeout > 0`）中做防抖（默认 `15s`）且 fail-open 检测（`timeout=0` 探测跳过）；断连带默认 `3s` 宽限期，重连时仅发送一次 `bridge.recovered`。
  - `AUTH_REQUIRED` / `GEMINI_BLOCKED`（`source: "gemini"`，`error`）与 `GEMINI_RATE_LIMITED`（`source: "gemini"`，`warning`）：后续任意任务成功（含迟到 `TASK_DONE`）后发送一次 `bridge.recovered`。
  - `CONVERSATION_PENDING`（`source: "conversation"`，`warning`）：默认对话路由后续成功解析并完成后发送一次 `bridge.recovered`。
  - `CIRCUIT_OPEN`（`source: "breaker"`，`warning`）：熔断器恢复放行后发送一次 `bridge.recovered`。
- **跨重启去重**：`events.json` 新增有界 `activeAttention` 映射（上限 32 项），按 `source + reasonCode` 持久去重；即使旧事件已被裁剪或 daemon 重启，未恢复前不会重复告警。

#### 2. 显式 `delivery` 投递语义（`"not_sent" | "unknown" | "sent"`）

任务记录（`jobs.json`）、任务事件（`events.json`）、异步/原生错误响应与 MCP 错误返回均显式携带 `delivery`（历史记录缺失时为 `null`，不影响向后兼容）：

| `delivery` | 含义与判定规则 | 上游处理建议 |
| --- | --- | --- |
| `"not_sent"` | 确定**未**提交至 Gemini Web（鉴权/参数校验/`SECRET_DETECTED`/`CIRCUIT_OPEN`/`BRIDGE_BUSY`/派发前断连或过期/路由未映射或 `CONVERSATION_PENDING`/排队阶段取消或重启/经源码证实提交前中止的扩展错误码，如 `AUTH_REQUIRED`、`GEMINI_BLOCKED`、`DRAFT_PRESENT`、`PAGE_BUSY`、`INPUT_NOT_READY`、`TAB_SLEEPING`、`CONVERSATION_HISTORY_MISSING`、`CONVERSATION_MISMATCH`（派发前）、`CONVERSATION_NOT_FOUND`、`CONVERSATION_NAVIGATION_FAILED`、`CONVERSATION_SWITCH_TIMEOUT`、`MODEL_SWITCH_FAILED`、`INJECT_VERIFY_FAILED`、`UPLOAD_*`） | 仅在人工或业务策略确认后可重新发起 |
| `"unknown"` | 已派发或**可能**已派发但未获终态确认（`started`、`TIMEOUT`、`EXTENSION_NO_ACK`、`PAGE_UNRESPONSIVE`、`GEMINI_RATE_LIMITED`、`POST_SUBMIT_VERIFY_FAILED`、在途断连/过期/取消、重启时处于 `started` 的任务等，保守归入此类） | **严禁自动重试**，须先人工核对网页或等待迟到 `TASK_DONE` 补落盘 |
| `"sent"` | 正常完成（`done`）或迟到结果补落盘（`lateResult: true`） | 正常消费结果 |

#### 3. 可选提交熔断器（默认关闭）

- 环境变量 / `createBridgeDaemon` 选项（默认 `null`，即关闭，不影响正常使用）：
  - `GEMINI_BRIDGE_MAX_JOBS_PER_HOUR` / `maxJobsPerHour`：全局滚动窗口上限
  - `GEMINI_BRIDGE_MAX_JOBS_PER_SOURCE_PER_HOUR` / `maxJobsPerSourcePerHour`：按来源（`channel`，缺省为 `"default"`）滚动窗口上限
  - `GEMINI_BRIDGE_BREAKER_WINDOW_MS` / `breakerWindowMs`：窗口毫秒数（默认 `3600000`，即 1 小时）
- 保护范围：`POST /v1/jobs`（幂等命中仍直接返回 `202 deduplicated: true`，不扣配额）与 `POST /bridge/ask`；`/v1/chat/completions` 当前保持不受该熔断器拦截以免改变既有 OpenAI 兼容客户端行为。
- 触发时返回 HTTP `429`、`code: "CIRCUIT_OPEN"`、`delivery: "not_sent"`、`Retry-After` 响应头以及 `scope`/`limit`/`count`/`windowMs`/`retryAfterMs`/`retryAfterSec`，并去重发出 `bridge.needs_attention`（`reasonCode: "CIRCUIT_OPEN"`）。

#### 4. 仅鉴权可见的令牌指纹（`authTokenFingerprint`）

- 仅在 **已鉴权** 的 `GET /v1/bridge/status`（及对应 MCP 工具 `gemini_bridge_status`）中返回 `authTokenFingerprint`（`SHA-256(token)` 前 8 位小写十六进制），同时返回 `circuitBreaker` 与 `activeAttention`。
- 未鉴权的 `GET /health` **绝不** 暴露 `authTokenFingerprint`、原始 Token、完整哈希、熔断器状态或活动告警详情。

### 全文接口发布与回滚

- 保留 `~/Library/Application Support/GeminiWebBridge/release-fc915afac234a011`，新建 `release-<new-hash>` 快照部署新版 `bridge/`，原样复制 `dist/`。确认 `/health` 的 daemon 和扩展均空闲，备份 `local.orca.gemini-web-bridge` 的 plist，再切换启动路径和工作目录并重启。核验健康状态和无效任务结果查询（未授权 401，已授权 404）。长文本测试只在隔离环境进行。
- 回滚时确认两端队列均空闲，恢复原 plist 并重启服务。保留 `events.json`、`jobs.json`、`job-results/` 和附件。旧版不提供全文接口，切换和回滚均无需重载浏览器扩展。
