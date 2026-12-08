import { randomUUID } from "node:crypto";
import { open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { structuredPatch } from "diff";
import type { createProjectCommands } from "./project-bindings.ts";
import type { MethodLogRule, WatchFunction, WatchRule, WatchRemoval } from "./watch-mcp.ts";

const ignored = new Set(["target", "build", "out", "dist", "desktop-dist", "node_modules", "vendor"]);
// 只开放常见文本源码类型，隐藏目录与生成目录仍排除在外。
const sourceExtensions = new Set([
  ".java", ".kt", ".kts", ".scala", ".groovy", ".gradle",
  ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".vue", ".svelte",
  ".py", ".rs", ".go", ".c", ".cc", ".cpp", ".h", ".hpp", ".cs", ".fs", ".swift", ".m", ".mm",
  ".rb", ".php", ".lua", ".sql", ".sh", ".ps1", ".html", ".css", ".scss", ".less",
]);
const maxSourceBytes = 256 * 1024;

function isSourceFile(path: string) {
  return sourceExtensions.has(extname(path).toLowerCase());
}

async function readSourceFile(project: string, path: string) {
  const file = await realpath(resolve(project, path));
  const inside = relative(project, file);
  if (isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`) ||
      !isSourceFile(inside) || inside.split(sep).some((part) => part.startsWith(".") || ignored.has(part.toLowerCase()))) {
    throw new Error("请选择当前项目内受支持的源码文件。");
  }
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("请选择源码文件。");
    const buffer = Buffer.alloc(maxSourceBytes + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > maxSourceBytes) throw new Error("源码文件过大。");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, bytesRead));
    return { file, text, mode: info.mode };
  } finally {
    await handle.close();
  }
}

async function readSource(project: string, path: string): Promise<string[]> {
  return (await readSourceFile(project, path)).text.split(/\r?\n/);
}

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

export function createWatchDialogue(
  getProject: ReturnType<typeof createProjectCommands>["getProject"],
  publishWatch: (watch: WatchRule | WatchRemoval | MethodLogRule | WatchFunction) => Promise<string>,
  confirmationHint: string,
  statusUrl: string,
  token?: string,
  enableReproduction = false,
) {
  type Proposal = WatchRule & { path: string };
  type Removal = WatchRemoval & { operation: "delete" | "clear" };
  type LogChange = (MethodLogRule & { operation: "method-log" }) | (WatchFunction & { operation: "register-function" });
  type Edit = { path: string; before: string; after: string; line: number };
  type Pending = { project: string; proposal: Proposal; source: string } | { project: string; proposal: Removal | LogChange };
  const pending = new Map<string, Pending>();
  const reproductionTargets = new Set<string>();
  let automaticAnalysis = false;
  const appliedEdits = new Map<string, { before: string; after: string }>();

  function stage(item: Pending) {
    if (automaticAnalysis) throw new Error("自动复现分析仅可读取数据。");
    const proposal = item.proposal;
    // 同一服务和测点的同类方案可以更新，不同测点各自等待确认。
    const key = JSON.stringify([proposal.service, "alias" in proposal ? proposal.alias : proposal.id ?? null,
      "operation" in proposal ? proposal.operation : "publish"]);
    pending.set(key, item);
  }

  async function stageLogChange(proposal: LogChange) {
    const project = await getProject();
    if (!project.probes.some(({ service }) => service === proposal.service)) throw new Error("该服务没有绑定到当前项目。");
    stage({ project: project.path, proposal });
    return textResult({ proposal, message: `配置待确认。${confirmationHint}` });
  }

  const nonEmpty = { type: "string", minLength: 1 } as const;
  const methodTarget = { service: nonEmpty, class: nonEmpty, method: nonEmpty };
  const tools = [
    defineTool({
      name: "propose_method_log_watch",
      label: "准备方法日志规则",
      description: "为绑定服务准备方法日志规则，每次一条。入口条件 condition 使用 Agent EL，例如 args[0] == 40。按源码签名从 0 开始取参，支持字段、单引号字符串、比较、布尔运算和已注册的无参函数。condition 和 JVM 方法描述符 descriptor 可省略。确认后保存并启用。",
      parameters: {
        type: "object", required: ["service", "id", "class", "method"], additionalProperties: false,
        properties: { ...methodTarget, id: nonEmpty, condition: { ...nonEmpty, maxLength: 512 }, descriptor: nonEmpty },
      },
      async execute(_id, params) {
        const { service, id, class: className, method, condition, descriptor } = params as MethodLogRule;
        if (condition !== undefined) {
          if (!condition.trim() || condition.length > 512) throw new Error("入口条件须包含 1 到 512 个字符。");
          // 字符串中的井号属于业务数据，只拦截表达式中的 SpEL 参数写法。
          if (condition.replace(/'(?:[^'\\]|\\['\\])*'/g, "").includes("#")) {
            throw new Error("入口条件不支持 #id 等 SpEL 写法。请按目标方法签名使用 args[n]，例如第一个参数等于 40 写 args[0] == 40。");
          }
        }
        return stageLogChange({ service, id, class: className, method, condition, descriptor, operation: "method-log" });
      },
    }),
    defineTool({
      name: "propose_watch_function",
      label: "准备注册条件函数",
      description: "仅在用户要求注册或更新条件函数时，为绑定服务准备一条别名映射。目标方法须公开、无参、静态，Agent 校验调用权限。确认后保存。",
      parameters: {
        type: "object", required: ["service", "alias", "class", "method"], additionalProperties: false,
        properties: { ...methodTarget, alias: nonEmpty },
      },
      async execute(_id, params) {
        const { service, alias, class: className, method } = params as WatchFunction;
        return stageLogChange({ service, alias, class: className, method, operation: "register-function" });
      },
    }),
    defineTool({
      name: "get_method_call_logs",
      label: "查询方法调用日志",
      description: "不传 watchId 时列出当前项目已绑定实例的方法调用。传入列表返回的 watchId 读取该次调用的连续日志。offset 为从 0 开始的分页偏移。",
      parameters: {
        type: "object", additionalProperties: false,
        properties: { watchId: nonEmpty, offset: { type: "integer", minimum: 0 } },
      },
      async execute(_id, params, signal) {
        const { watchId, offset = 0 } = params as { watchId?: string; offset?: number };
        if (watchId !== undefined && !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(watchId)) {
          throw new Error("方法调用 ID 无效。");
        }
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("分页偏移无效。");
        const { probes } = await getProject();
        if (!probes.length) throw new Error("请先为当前项目绑定探针实例。");
        const url = new URL(watchId ? "/api/probes/watch-logs" : "/api/probes/watch-calls", statusUrl);
        if (watchId) url.searchParams.set("watchId", watchId);
        const timeout = AbortSignal.timeout(10_000);
        const response = await fetch(url, {
          redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`方法调用日志查询失败（HTTP ${response.status}）。`);
        }
        const rows: unknown = await response.json();
        if (!Array.isArray(rows)) throw new Error("引擎返回的方法调用日志格式无效。");
        // 两个接口都按项目绑定过滤，详情沿用引擎返回的时间及同毫秒接收顺序。
        const bindings = new Set(probes.map(({ service, instance }) => JSON.stringify([service, instance])));
        const matches = rows.filter((row) => row && bindings.has(JSON.stringify([row.service, row.instance])));
        const page = matches.slice(offset, offset + (watchId ? 10 : 50));
        return textResult({ total: matches.length, offset, count: page.length, results: page });
      },
    }),
    defineTool({
      name: "edit_project_code",
      label: "修改代码",
      description: "用户要求修改代码时直接替换当前项目源码。before 必须取自已读取的原文且只匹配一次，after 可为空以删除原文。完成后汇报改动。",
      executionMode: "sequential",
      parameters: {
        type: "object", required: ["path", "before", "after"], additionalProperties: false,
        properties: {
          path: { type: "string", minLength: 1 },
          before: { type: "string", minLength: 1, maxLength: 10000 },
          after: { type: "string", maxLength: 10000 },
        },
      },
      async execute(_id, params) {
        if (automaticAnalysis) throw new Error("自动复现分析仅可读取数据。");
        const { path, before, after } = params as Pick<Edit, "path" | "before" | "after">;
        const project = await getProject();
        const source = await readSourceFile(project.path, path);
        const newline = source.text.includes("\r\n") ? "\r\n" : "\n";
        const oldText = before.replace(/\r?\n/g, newline);
        const newText = after.replace(/\r?\n/g, newline);
        if (!oldText.trim() || oldText === newText) throw new Error("修改内容为空。");
        const offset = source.text.indexOf(oldText);
        if (offset < 0 || source.text.indexOf(oldText, offset + 1) !== -1) {
          throw new Error("原文在文件中必须唯一匹配，请重新读取并补充定位上下文。");
        }
        const proposal: Edit = {
          path: relative(project.path, source.file), before: oldText, after: newText,
          line: source.text.slice(0, offset).split("\n").length,
        };
        const updated = source.text.slice(0, offset) + newText + source.text.slice(offset + oldText.length);
        if (Buffer.byteLength(updated, "utf8") > maxSourceBytes) throw new Error("修改后的源码文件过大。");
        // 在同目录准备替换文件，并在写入前核对当前版本，避免覆盖编辑器的改动。
        const temporary = join(dirname(source.file), `.probe-edit-${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, updated, { flag: "wx", mode: source.mode });
          const current = await getProject();
          if (current.path !== project.path) throw new Error("当前项目已切换，请重新读取源码。");
          const latest = await readSourceFile(current.path, proposal.path);
          if (latest.file !== source.file || latest.text !== source.text) {
            throw new Error("源码已变化，请重新读取后再修改。");
          }
          await rename(temporary, source.file);
          const previous = appliedEdits.get(proposal.path);
          appliedEdits.set(proposal.path, { before: previous?.before ?? source.text, after: updated });
        } finally {
          await rm(temporary, { force: true });
        }
        return textResult({ path: proposal.path, line: proposal.line, message: "源码已写入。" });
      },
    }),
    defineTool({
      name: "get_watch_project",
      label: "读取当前项目绑定",
      description: "返回已选项目及绑定的服务和实例。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      async execute() {
        return textResult(await getProject());
      },
    }),
    defineTool({
      name: "search_project_code",
      label: "搜索项目代码",
      description: "在已选项目中按类名、文件名或源码关键字搜索，返回相对路径和候选行号。",
      parameters: {
        type: "object", required: ["query"], additionalProperties: false,
        properties: { query: { type: "string", minLength: 1, maxLength: 100 } },
      },
      async execute(_id, params, signal) {
        const { query } = params as { query: string };
        const { path } = await getProject();
        const term = query.trim().toLowerCase();
        if (!term) throw new Error("请输入源码关键字。");
        const matches: { path: string; lines: number[] }[] = [];
        const stack = [path];
        let visited = 0;
        while (stack.length && matches.length < 20 && visited < 4000) {
          signal?.throwIfAborted();
          for (const entry of await readdir(stack.pop()!, { withFileTypes: true })) {
            if (++visited > 4000 || matches.length >= 20) break;
            if (entry.name.startsWith(".") || ignored.has(entry.name.toLowerCase())) continue;
            const file = resolve(entry.parentPath, entry.name);
            if (entry.isDirectory()) stack.push(file);
            else if (entry.isFile() && isSourceFile(entry.name)) {
              const source = await readSource(path, file).catch(() => undefined);
              if (!source) continue;
              const lines: number[] = [];
              for (let index = 0; index < source.length && lines.length < 5; index++) {
                if (source[index].toLowerCase().includes(term)) lines.push(index + 1);
              }
              if (lines.length || entry.name.toLowerCase().includes(term)) {
                matches.push({ path: relative(path, file), lines });
              }
            }
          }
        }
        return textResult({ matches, limited: visited >= 4000 || matches.length >= 20 });
      },
    }),
    defineTool({
      name: "read_project_code",
      label: "读取代码片段",
      description: "读取当前项目内的源码文件，每次最多 40 行，并返回实际源码行号。",
      parameters: {
        type: "object", required: ["path", "startLine"], additionalProperties: false,
        properties: { path: { type: "string" }, startLine: { type: "integer", minimum: 1 } },
      },
      async execute(_id, params) {
        const { path, startLine } = params as { path: string; startLine: number };
        const project = await getProject();
        const source = await readSource(project.path, path);
        return textResult(source.slice(startLine - 1, startLine + 39)
          .map((code, index) => ({ line: startLine + index, code: code.slice(0, 500) })));
      },
    }),
    defineTool({
      name: "propose_watch",
      label: "准备测点方案",
      description: "根据源码准备测点。行测点填写 line 和 variable。方法入口测点填写从 0 开始的 argument，可选 field 字段路径。两种模式选其一。",
      parameters: {
        type: "object", required: ["service", "id", "path", "class", "method"],
        additionalProperties: false,
        properties: {
          service: { type: "string" }, id: { type: "string" }, path: { type: "string" },
          class: { type: "string" }, method: { type: "string" },
          line: { type: "integer", minimum: 1 }, variable: { type: "string" },
          argument: { type: "integer", minimum: 0 }, field: { type: "string", minLength: 1 },
        },
      },
      async execute(_id, params) {
        const proposal = params as Proposal;
        const parameterWatch = "argument" in proposal;
        // 两种测点对应不同的 Agent 规则结构，避免混填后发布无效配置。
        if (parameterWatch
          ? "line" in proposal || "variable" in proposal
          : !("line" in proposal) || !proposal.variable?.trim() || "field" in proposal) {
          throw new Error("行测点填 line 和 variable，入口测点填 argument 和可选的 field，请选择其中一种。");
        }
        const project = await getProject();
        if (!project.probes.some(({ service }) => service === proposal.service)) {
          throw new Error("该服务没有绑定到当前项目。");
        }
        const watchSource = await readSourceFile(project.path, proposal.path);
        if (extname(watchSource.file).toLowerCase() !== ".java") throw new Error("Java 探针测点需要对应的 Java 源文件。");
        const source = watchSource.text.split(/\r?\n/);
        const lineText = parameterWatch ? undefined : source[proposal.line - 1];
        if (!parameterWatch && !lineText?.trim()) throw new Error("测点行号缺少有效源码。");
        stage({ project: project.path, proposal, source: source.join("\n") });
        return textResult({ proposal, lineText,
          message: `方案已准备。${confirmationHint}同名服务的实例共享规则。` });
      },
    }),
    defineTool({
      name: "propose_remove_watch",
      label: "准备删除或清空测点",
      description: "为当前项目绑定的服务准备删除操作。删除单个填写 id，只有用户明确要求清空所选服务时才省略 id。实际变更需要用户确认。",
      parameters: {
        type: "object", required: ["service"], additionalProperties: false,
        properties: { service: { type: "string", minLength: 1 }, id: { type: "string", minLength: 1 } },
      },
      async execute(_id, params) {
        const { service, id } = params as WatchRemoval;
        if (id !== undefined && !id.trim()) throw new Error("请输入要删除的测点 ID。");
        const project = await getProject();
        if (!project.probes.some((probe) => probe.service === service)) throw new Error("该服务没有绑定到当前项目。");
        const proposal: Removal = { service, id, operation: id ? "delete" : "clear" };
        stage({ project: project.path, proposal });
        return textResult({ proposal, message: `${confirmationHint}同名服务的实例共享规则。` });
      },
    }),
    defineTool({
      name: "wait_for_reproduction",
      label: "安排等待复现",
      description: "为刚准备的测点安排等待复现。用户确认发布后，桌面端每秒读取一次新采集结果，并自动交给助手分析。先调用 propose_watch，然后为需要等待的测点调用此工具。工具立即返回，用户随后去复现。",
      parameters: {
        type: "object", required: ["service", "id"], additionalProperties: false,
        properties: { service: { type: "string", minLength: 1 }, id: { type: "string", minLength: 1 } },
      },
      async execute(_id, params) {
        if (!enableReproduction || automaticAnalysis) throw new Error("当前会话无法安排等待复现。");
        const { service, id } = params as { service: string; id: string };
        const key = JSON.stringify([service, id, "publish"]);
        if (!pending.has(key)) throw new Error("请先准备同一服务和 ID 的测点方案。");
        reproductionTargets.add(key);
        return textResult({ service, id, message: "已安排。用户确认发布后，去应用复现问题即可。" });
      },
    }),
    defineTool({
      name: "get_watch_results",
      label: "查询测点采集结果",
      description: "按服务和测点 ID 查询当前项目已绑定实例的最近采集结果。",
      parameters: {
        type: "object", required: ["service", "id"], additionalProperties: false,
        properties: { service: { type: "string", minLength: 1 }, id: { type: "string", minLength: 1 } },
      },
      async execute(_id, params, signal) {
        const { service, id } = params as { service: string; id: string };
        const project = await getProject();
        const instances = new Set(project.probes.filter((probe) => probe.service === service).map((probe) => probe.instance));
        if (!instances.size) throw new Error("该服务没有绑定到当前项目。");
        const url = new URL("/api/probes/watch-results", statusUrl);
        url.search = new URLSearchParams({ service, id }).toString();
        const timeout = AbortSignal.timeout(10_000);
        const response = await fetch(url, {
          redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(response.status === 404 ? "测点不存在，或当前引擎未提供测点结果接口。"
            : `测点结果查询失败（HTTP ${response.status}）。`);
        }
        const results: unknown = await response.json();
        if (!Array.isArray(results)) throw new Error("引擎返回的测点结果格式无效。");
        const matches = results.filter((row) => row && instances.has(row.serviceInstance));
        return textResult({ total: matches.length, results: matches.slice(0, 20) });
      },
    }),
  ];

  async function handleConfirmation(input: string): Promise<boolean> {
    if (!/^(确认发布|取消发布)[。！!]?$/.test(input)) {
      // 新一轮对话或项目命令使旧方案失效，避免确认时误发旧方案。
      clearPending();
      return false;
    }
    const key = pending.keys().next().value;
    if (!key) throw new Error("当前没有对应的待确认方案。");
    if (input.startsWith("取消")) {
      cancelPending(key);
      console.log("已取消方案。");
      showPending();
      return true;
    }
    console.log(await publishPending(key));
    showPending();
    return true;
  }

  function clearPending() {
    pending.clear();
    reproductionTargets.clear();
  }

  function cancelPending(key = pending.keys().next().value) {
    return key !== undefined && pending.delete(key);
  }

  async function publishPending(key = pending.keys().next().value) {
    const selected = key === undefined ? undefined : pending.get(key);
    if (!selected) throw new Error("当前没有待确认的测点方案。");
    cancelPending(key);
    if (!("source" in selected)) {
      const current = await getProject();
      const { operation, ...watch } = selected.proposal;
      const { service } = watch;
      if (current.path !== selected.project || !current.probes.some((probe) => probe.service === service)) {
        throw new Error("项目或服务绑定已变化，请重新确认。");
      }
      return `${service}：${await publishWatch(watch)}`;
    }
    const current = await getProject();
    const { path, ...watch } = selected.proposal;
    if (current.path !== selected.project || !current.probes.some(({ service }) => service === watch.service) ||
        (await readSource(current.path, path)).join("\n") !== selected.source) {
      throw new Error("项目、服务绑定或源码已变化，请重新生成方案。");
    }
    return `${watch.service} / ${watch.id}：${await publishWatch(watch)}`;
  }

  function showPending() {
    const next = pending.values().next().value;
    if (!next) return;
    if (!("source" in next)) {
      const watch = next.proposal;
      const operation = watch.operation === "register-function" ? `注册函数 ${watch.alias} → ${watch.class}#${watch.method}`
        : watch.operation === "method-log" ? `启用日志规则 ${watch.id} → ${watch.class}#${watch.method}${watch.descriptor ?? ""}${watch.condition ? `，条件 ${watch.condition}` : ""}`
          : watch.id ? `删除测点 ${watch.id}` : "清空全部测点";
      console.log(`待确认：${watch.service} · ${operation}。同名服务的实例共享规则。回复「确认发布」或「取消发布」。`);
      return;
    }
    const watch = next.proposal;
    const target = "argument" in watch
      ? `${watch.path}，参数索引 ${watch.argument}${watch.field ? `，字段 ${watch.field}` : ""}`
      : `${watch.path}:${watch.line}，变量 ${watch.variable}`;
    console.log(`待发布：${watch.service} / ${watch.id}，${watch.class}#${watch.method}，${target}。\n同名服务的实例共享规则。回复「确认发布」或「取消发布」。`);
  }

  return {
    tools: enableReproduction ? tools : tools.filter((tool) => tool.name !== "wait_for_reproduction"),
    handleConfirmation, showPending, clearPending, publishPending, cancelPending,
    getPending: (key: string) => pending.get(key)?.proposal,
    listPending: () => Array.from(pending, ([key, item]) => ({ key, ...item.proposal })),
    shouldWaitForReproduction: (key: string) => reproductionTargets.delete(key),
    setAutomaticAnalysis(value: boolean) { automaticAnalysis = value; },
    takeAppliedEdits() {
      const files = [...appliedEdits];
      appliedEdits.clear();
      // 同一轮多次修改同一文件时，汇总最初内容与最终写入内容的净差异。
      return files.flatMap(([path, { before, after }]) => {
        if (before === after) return [];
        const { hunks } = structuredPatch(path, path, before, after, "", "", { context: 2 });
        const lines = hunks.flatMap((hunk) => [
          `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines,
        ]);
        return [{ path, lines, added: lines.filter((line) => line.startsWith("+")).length,
          removed: lines.filter((line) => line.startsWith("-")).length }];
      });
    },
  };
}
