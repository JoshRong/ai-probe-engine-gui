import { createHash, randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

interface ProbeBinding {
  service: string;
  instance: string;
}

function hashKey(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function createProjectCommands(
  workspace: string,
  queryProbes: () => Promise<ProbeBinding[]>,
) {
  let projectPath: string | undefined;
  const storage = join(workspace, ".probe-projects");

  async function selectProject(path: string) {
    // 将桌面目录选择器与 TUI 输入统一规范化为同一个绑定键。
    const directory = await realpath(resolve(workspace, path));
    if (!(await stat(directory)).isDirectory()) throw new Error("项目路径必须是目录。");
    projectPath = directory;
    return getProject();
  }

  async function getProject() {
    if (!projectPath) throw new Error("请先用 /project <目录路径> 选择项目。");
    const path = projectPath;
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

    await mkdir(directory, { recursive: true });
    // 每个绑定单独保存，使用原子替换避免并发写入不同绑定时相互覆盖。
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, JSON.stringify(binding) + "\n", { flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    console.log(`已绑定：${service} | ${instance}`);
    return true;
  }

  return { handleCommand, getProject, selectProject };
}
