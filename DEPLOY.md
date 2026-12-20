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
