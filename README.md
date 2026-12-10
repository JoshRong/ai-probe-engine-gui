# 探针引擎 GUI

探针引擎 GUI 提供基于 Electron 和 Vue 的桌面界面，也支持命令行。项目使用 TypeScript 和 [Pi Coding Agent SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md) 进行多轮对话。CLI 通过 `createAgentSession` 创建内存会话，通过 `customTools` 注册健康查询工具。

## 命令行启动

需要 Node.js 22.19 或更新版本。在项目根目录的 `.env` 中填写 API 密钥和引擎地址，然后运行以下命令。`npm start` 会自动读取 `.env` 并直接运行 TypeScript。系统环境变量优先于 `.env` 中的同名配置。

```powershell
npm install
npm start
```

- `PROBE_ENGINE_STATUS_URL` 填写实际健康端点的完整 URL。当前 Java 引擎可填 `http://127.0.0.1:8080/` 检查 HTTP 是否可达。
- `PROBE_ENGINE_TOKEN` 可选，用于发送 Bearer Token。
- `PROBE_ENGINE_PROBES_URL` 可选，默认使用与健康地址同源的 `/api/probes/status`。该接口以 HTTP NDJSON 流返回完整状态快照。
- `PI_PROVIDER` 可选，默认使用 `openai`，从 `OPENAI_API_KEY` 读取密钥。
- `PI_MODEL` 可选，OpenAI 默认使用 `gpt-5-mini`，DeepSeek 默认使用 `deepseek-flash`。

使用 DeepSeek 官方 API 时，在 `.env` 设置以下配置，并保留实际的引擎健康端点。

```dotenv
PI_PROVIDER=deepseek
DEEPSEEK_API_KEY=你的DeepSeek密钥
PI_MODEL=deepseek-flash
```

也可将 `PI_MODEL` 设为 `deepseek-v4-pro`。

进入终端后，可以输入「探针引擎现在健康吗？」。输入 `/exit` 退出。

要查看实例状态，输入「列出所有探针状态」。列表包含当前引擎进程收到过心跳、实例属性或有效链路的探针，按服务名和实例名区分。默认 180 秒没有上报即视为离线，可在引擎设置 `probe.status.offline-after-seconds`。记录保存在引擎内存，重启后随新上报重新建立。

## 将探针绑定到项目

项目以已有目录为标识。在命令行里输入以下命令，路径可直接粘贴，支持空格。先用「列出所有探针状态」找到需要绑定的完整服务名和实例名。

也可以输入 `/bind demo-app`。客户端会实时查询引擎，只有一个匹配实例时直接绑定，有多个实例时列出可复制的绑定命令。

```text
/project I:\java-workspace\my-app
/bind demo-app | demo-instance-1
/bind demo-app | demo-instance-2
/bindings
/unbind demo-app | demo-instance-1
```

绑定保存在 项目根目录的 `.probe-projects/`。重启后重新用 `/project` 选择目录即可查看原有绑定。绑定使用引擎报告的完整服务名和实例名，实例名变化时需要更新绑定。

## 动态发布测点

在引擎启动环境中设置 `PROBE_MCP_TOKEN`，在 项目根目录的 `.env` 中用 `PROBE_ENGINE_MCP_TOKEN` 填写同一个令牌。可选的 `PROBE_ENGINE_MCP_URL` 默认为引擎同源的 `/mcp`。

选择项目并绑定探针后，直接描述想观察的业务行为和变量。例如：

```text
我想看保存任务后生成的 task.id，帮我找一个合适的测点。
```

LLM 会读取当前项目相关的 Java 代码片段，提出类、方法、行号和变量。核对终端显示的方案后回复「确认发布」，或者回复「取消发布」。源码片段会提供给当前配置的模型。引擎按服务下发，同名服务的实例共享规则。发布成功表示规则已保存，Agent 实时安装需要启用运行时重转换。

如果想观察方法收到的对象字段，可以说「在进入保存方法时观察第一个参数的 title 字段」。入口测点使用 MCP 的 `set_argument_watch`，参数索引从 0 开始，`field` 可选。行测点继续使用 `set_line_watch` 的 `line` 和 `variable`。

## TypeScript

- `npm run typecheck` 检查类型。
- `npm run build` 生成 `dist/`，然后可在项目根目录用 `node --env-file-if-exists=.env dist/cli.js` 启动。

## GUI 启动（Electron + Vue）

左下角「设置」可选择 OpenAI 或 DeepSeek，填写模型 ID、API Key、引擎健康地址和测点 MCP 令牌。MCP 令牌须与引擎的 `PROBE_MCP_TOKEN` 一致。密钥由操作系统加密保存，设置优先于 `.env`，留空会保留已有配置。

在「MCP Server 配置」中按服务名称填写 JSON，可同时配置多个服务。远程服务使用 Streamable HTTP 地址，本地服务使用 stdio 命令。示例中的地址和脚本路径需替换为实际值。

```json
{
  "docs": {
    "url": "http://127.0.0.1:3000/mcp",
    "headers": { "Authorization": "Bearer YOUR_TOKEN" }
  },
  "local": { "command": "node", "args": ["I:/mcp/local-server.mjs"] }
}
```

HTTP 服务可通过 `headers` 配置鉴权或其他自定义请求头，值须为字符串。客户端使用系统凭据加密保存请求头。无需额外请求头的服务可省略该字段。

桌面版保存设置或启动时会连接服务，使用 `tools/list` 把发现的工具注册到助手。连接或发现失败时会显示对应的服务名称，保存失败会保留原配置。清空输入框并保存即可移除这些连接。stdio 会运行配置中的本地命令，请填写可信的程序。

桌面版读取同一个 `.env`，复用终端版的项目绑定数据和测点 MCP。启动 Java 探针引擎后，在本项目根目录运行：

```powershell
npm install
npm run desktop:build
npm run desktop
```

在左侧选择源码目录，在右侧查看或绑定项目探针，在中间描述要观察的业务行为。核对回复下方的测点详情后，点击「确认发布」或「取消发布」。发布前需配置 `PROBE_ENGINE_MCP_TOKEN`。

左侧「添加」可以保存多个项目目录。点击项目名称可切换探针绑定和对话。桌面版会将项目对话保存到本地 `.probe-projects/`，重启后重新打开项目即可继续对话。旧版绑定的项目目录重新添加一次即可显示在列表中。

点击项目名称右侧的「＋」可以单独开始一个话题。旧会话仍可从该项目下方打开，每个会话都有独立的消息和模型上下文。

需要复现问题时，可以告诉助手「布置测点后等我复现，再分析结果」。确认发布后，桌面版每秒查询已安排的测点，只把本次发布后、当前项目已绑定实例的新结果送入同一对话。收到首批新结果后会自动分析。切换项目或会话会结束等待，也可以在对话栏点「取消等待」。

### 方法调用日志

绑定业务实例后，在对话中提出需求。例如「为 ToAgent 的 `TaskController.update` 和 `TaskController.delete` 各加一条方法日志规则，条件都是 `args[0] == 42`」。助手调用 `propose_method_log_watch` 逐条准备，确认发布后由 OAP 启用并下发。可指定规则 ID 或用于区分重载的 JVM 方法描述符。

入口条件使用 Java Agent 的 EL 子集。参数按方法签名从 0 开始取值，例如 `TaskController.update` 的第一个参数 `id` 等于 40 时写 `args[0] == 40`。字段写作 `args[0].tenantId`，字符串用单引号。

需要在条件中调用业务函数时，可以请助手为同一服务注册 `security:tenantId` 和 `security:userId`，分别映射到业务类的 `getTenantId` 和 `getUserId`。助手调用 `propose_watch_function` 准备映射，确认发布后即可在规则中引用。引擎回执表示配置已保存，业务函数能否调用由 Java Agent 校验。

在对话中说「列出当前项目的方法调用」或「看最近一次方法调用的日志」。助手调用 `get_method_call_logs` 分页读取 OAP 保留的调用及日志，查询范围为当前项目绑定的实例。使用支持自动转发的 Java Agent 时，应用可沿用现有的 Logback 或 JUL 配置。调用需要命中规则、实际产生日志并送达 OAP，才能查到。

也可在右侧「测点与结果」点击已保存的方法日志规则。GUI 通过 `GET /api/probes/watch-rule-calls` 读取该规则的调用，并默认展开最近收到的一次日志。点击其他调用可切换。升级 OAP 后需重新触发业务调用，让引擎收到带 `watchRuleId` 标签的日志。

当前适配器假设引擎提供 HTTP GET 健康端点，并以 2xx 表示健康。若引擎采用其他协议，或通过响应正文表达健康结果，需要按实际接口调整 `src/probe-engine.ts`。
