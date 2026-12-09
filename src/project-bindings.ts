import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

interface ProbeBinding {
  service: string;
  instance: string;
}

interface ProbeStatus extends ProbeBinding {
  status: "online" | "offline";
  lastSeenAt: string;
}

function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function saveRecord(directory: string, name: string, record: object) {
  await mkdir(directory, { recursive: true });
  // 原子替换独立记录，避免并发写入时读到半个 JSON。
  const temporary = join(directory, `${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(record) + "\n", { flag: "wx" });
    await rename(temporary, join(directory, name));
  } finally {
    await rm(temporary, { force: true });
  }
}

export function createProjectCommands(
  workspace: string,
  queryProbes: () => Promise<ProbeBinding[]>,
) {
  let projectPath: string | undefined;
  const storage = join(workspace, ".probe-projects");

  async function selectProject(path: string) {
    // 将桌面目录选择器与 CLI 输入统一规范化为同一个绑定键。
    const directory = await realpath(resolve(workspace, path));
    if (!(await stat(directory)).isDirectory()) throw new Error("项目路径必须是目录。");
    const selected = await readProject(directory);
    await saveRecord(join(storage, hashKey(directory)), "project.json", { path: directory });
    projectPath = directory;
    return selected;
  }

  async function getProject() {
    if (!projectPath) throw new Error("请先用 /project <目录路径> 选择项目。");
    return readProject(projectPath);
  }

  async function switchUnavailableBindings(statuses: ProbeStatus[]) {
    if (!projectPath) return undefined;
    const { path, probes } = await readProject(projectPath);
    const directory = join(storage, hashKey(path));
    const latestOnline = new Map<string, ProbeStatus>();
    const online = new Set<string>();
    for (const probe of statuses) {
      if (probe.status !== "online") continue;
      online.add(JSON.stringify([probe.service, probe.instance]));
      const lastSeen = Date.parse(probe.lastSeenAt);
      const latest = latestOnline.get(probe.service);
      if (Number.isFinite(lastSeen) && (!latest || lastSeen > Date.parse(latest.lastSeenAt))) {
        latestOnline.set(probe.service, probe);
      }
    }

    let changed = false;
    for (const binding of probes) {
      // 引擎重启后快照可能没有旧实例，有同服务的在线实例时也允许换绑。
      if (online.has(JSON.stringify([binding.service, binding.instance]))) continue;
      const latest = latestOnline.get(binding.service);
      if (!latest) continue;
      const replacement = { service: latest.service, instance: latest.instance };
      // 先持久化新绑定再删除旧绑定。中途失败时保留旧记录，下次检查可重试。
      await saveRecord(directory, `${hashKey(JSON.stringify(replacement))}.json`, replacement);
      await rm(join(directory, `${hashKey(JSON.stringify(binding))}.json`), { force: true });
      changed = true;
    }
    return changed ? await readProject(path) : undefined;
  }

  async function listProjects(): Promise<string[]> {
    const entries = await readdir(storage, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const projects = await Promise.all(entries.filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
      .map(async (entry) => {
        try {
          const record = JSON.parse(await readFile(join(storage, entry.name, "project.json"), "utf8")) as { path?: unknown } | null;
          const path = record?.path;
          return typeof path === "string" && hashKey(path) === entry.name ? path : undefined;
        } catch (error) {
          // 旧版只保存绑定，同一目录重新打开一次即可补建项目记录。
          if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
      }));
    return projects.filter((path): path is string => path !== undefined).sort((a, b) => a.localeCompare(b));
  }

  async function readProject(path: string) {
    const directory = join(storage, hashKey(path));
    const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const probes: ProbeBinding[] = await Promise.all(
      files.filter((file) => /^[a-f0-9]{64}\.json$/.test(file)).map(async (file) =>
        JSON.parse(await readFile(join(directory, file), "utf8")) as ProbeBinding,
      ),
    );
    return { path, probes };
  }

  async function handleCommand(line: string): Promise<boolean> {
    const match = /^\/(project|bind|unbind|bindings|help)(?:\s+(.*))?$/.exec(line);
    if (!match) return false;
    const [, command, argument = ""] = match;

    if (command === "help") {
      console.log([
        "/project <目录路径>             选择项目，路径可以含空格",
        "/bind <服务名>                 服务只有一个实例时直接绑定",
        "/bind <服务名> | <实例名>       绑定指定实例",
        "/bindings                      查看当前项目的绑定",
        "/unbind <服务名> | <实例名>     解除绑定",
        "直接描述想观察的业务行为和变量，确认方案后发布测点。",
        "/exit                          退出",
      ].join("\n"));
      return true;
    }
    if (command === "project") {
      if (!argument) {
        console.log(projectPath ? `当前项目：${projectPath}` : "请用 /project <目录路径> 选择项目。");
        return true;
      }
      const selected = await selectProject(argument.replace(/^"(.*)"$/, "$1"));
      console.log(`当前项目：${selected.path}`);
      return true;
    }
    if (!projectPath) throw new Error("请先用 /project <目录路径> 选择项目。");

    const directory = join(storage, hashKey(projectPath));
    if (command === "bindings") {
      const { probes } = await getProject();
      console.log(`项目：${projectPath}（${probes.length} 个绑定）`);
      for (const { service, instance } of probes) console.log(`- ${service} | ${instance}`);
      return true;
    }

    const [service, explicitInstance, ...extra] = argument.split("|").map((part) => part.trim());
    let instance = explicitInstance;
    if (command === "bind" && service && explicitInstance === undefined) {
      // 服务名可能对应多个实例，只有唯一匹配时才写入绑定。
      const matches = [...new Set((await queryProbes()).filter((probe) => probe.service === service)
        .map((probe) => probe.instance))];
      if (matches.length === 0) throw new Error(`引擎快照中没有服务「${service}」的实例。`);
      if (matches.length > 1) {
        console.log("该服务有多个实例，请选择并输入其中一条命令：");
        for (const match of matches) console.log(`/bind ${service} | ${match}`);
        return true;
      }
      [instance] = matches;
    }
    if (!service || !instance || extra.length) {
      throw new Error(`用法：/${command} <服务名> | <实例名>`);
    }
    const binding: ProbeBinding = { service, instance };
    const file = join(directory, `${hashKey(JSON.stringify(binding))}.json`);
    if (command === "unbind") {
      try {
        await rm(file);
        console.log(`已解绑：${service} | ${instance}`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        console.log("当前项目没有这个绑定。");
      }
      return true;
    }

    await saveRecord(directory, `${hashKey(JSON.stringify(binding))}.json`, binding);
    console.log(`已绑定：${service} | ${instance}`);
    return true;
  }

  return {
    handleCommand, getProject, selectProject, listProjects, switchUnavailableBindings,
    conversationDirectory: (path: string) => join(storage, hashKey(path)),
  };
}
