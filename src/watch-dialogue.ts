import { open, readdir, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { createProjectCommands } from "./project-bindings.ts";
import type { WatchRule } from "./watch-mcp.ts";

const ignored = new Set(["target", "build", "out", "node_modules", "vendor"]);
const maxSourceBytes = 256 * 1024;

async function readSource(project: string, path: string): Promise<string[]> {
  const file = await realpath(resolve(project, path));
  const inside = relative(project, file);
  if (isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`) ||
      !inside.endsWith(".java") || inside.split(sep).some((part) => part.startsWith(".") || ignored.has(part))) {
    throw new Error("只能读取当前项目中的 Java 源码。");
  }
  const handle = await open(file, "r");
  try {
    if (!(await handle.stat()).isFile()) throw new Error("请选择 Java 源文件。");
    const buffer = Buffer.alloc(maxSourceBytes + 1);
    const { bytesRead } = await handle.read(buffer);
    if (bytesRead > maxSourceBytes) throw new Error("Java 源文件过大。");
    return buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/);
  } finally {
    await handle.close();
  }
}

function textResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

export function createWatchDialogue(
  getProject: ReturnType<typeof createProjectCommands>["getProject"],
  publishWatch: (watch: WatchRule) => Promise<string>,
  confirmationHint: string,
) {
  type Proposal = WatchRule & { path: string };
  let pending: { project: string; proposal: Proposal; source: string } | undefined;
  const tools = [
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
      name: "search_project_java",
      label: "搜索项目 Java 源码",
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
            if (entry.name.startsWith(".") || ignored.has(entry.name)) continue;
            const file = resolve(entry.parentPath, entry.name);
            if (entry.isDirectory()) stack.push(file);
            else if (entry.isFile() && entry.name.endsWith(".java")) {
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
      name: "read_project_java",
      label: "读取 Java 代码片段",
      description: "读取项目内的 Java 源文件，每次最多 40 行，并返回实际源码行号。",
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
        const source = await readSource(project.path, proposal.path);
        const lineText = parameterWatch ? undefined : source[proposal.line - 1];
        if (!parameterWatch && !lineText?.trim()) throw new Error("测点行号缺少有效源码。");
        pending = { project: project.path, proposal, source: source.join("\n") };
        return textResult({ proposal, lineText,
          message: `方案已准备。${confirmationHint}同名服务的实例共享规则。` });
      },
    }),
  ];

  async function handleConfirmation(input: string): Promise<boolean> {
    if (!/^(确认发布|取消发布)[。！!]?$/.test(input)) {
      // 新一轮对话或项目命令使旧方案失效，避免确认时误发旧方案。
      pending = undefined;
      return false;
    }
    if (input.startsWith("取消")) {
      if (!pending) throw new Error("当前没有待发布的测点方案。");
      clearPending();
      console.log("已取消测点方案。");
      return true;
    }
    console.log(await publishPending());
    return true;
  }

  function clearPending() {
    pending = undefined;
  }

  async function publishPending() {
    const selected = pending;
    clearPending();
    if (!selected) throw new Error("当前没有待发布的测点方案。");
    const current = await getProject();
    const { path, ...watch } = selected.proposal;
    if (current.path !== selected.project || !current.probes.some(({ service }) => service === watch.service) ||
        (await readSource(current.path, path)).join("\n") !== selected.source) {
      throw new Error("项目、服务绑定或源码已变化，请重新生成方案。");
    }
    return `${watch.service} / ${watch.id}：${await publishWatch(watch)}`;
  }

  function showPending() {
    if (!pending) return;
    const watch = pending.proposal;
    const target = "argument" in watch
      ? `${watch.path}，参数索引 ${watch.argument}${watch.field ? `，字段 ${watch.field}` : ""}`
      : `${watch.path}:${watch.line}，变量 ${watch.variable}`;
    console.log(`待发布：${watch.service} / ${watch.id}，${watch.class}#${watch.method}，${target}。\n同名服务的实例共享规则。回复「确认发布」或「取消发布」。`);
  }

  return { tools, handleConfirmation, showPending, clearPending, publishPending,
    getPending: () => pending?.proposal };
}
