import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { existsSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const renderer = fileURLToPath(new URL("../desktop-dist/index.html", import.meta.url));
const rendererUrl = pathToFileURL(renderer).href;
const preload = fileURLToPath(new URL("./preload.cjs", import.meta.url));
const workspace = fileURLToPath(new URL("../", import.meta.url));
let window;
let assistant;
let activeRuntime;
let busy = false;
let selectedPath;

function visibleMessages(session) {
  // 从完整分支提取聊天文本，已压缩的早期消息也能显示在界面上。
  return session.sessionManager.getBranch().flatMap((entry) => {
    if (entry.type !== "message") return [];
    const { role, content } = entry.message;
    if (role !== "user" && role !== "assistant") return [];
    const body = typeof content === "string" ? content
      : content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
    return body ? [{ role, body }] : [];
  });
}

async function startAssistant() {
  try {
    loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const { createProbeAssistant } = await import("../src/assistant.ts");
  const runtime = await createProbeAssistant(workspace, "desktop");
  activeRuntime = runtime;
  return runtime;
}

function engineRequest(runtime, path) {
  // 固定使用配置中的引擎来源，界面只能传入编码后的 Trace ID。
  return fetch(new URL(path, runtime.statusUrl), {
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
    headers: runtime.token ? { Authorization: `Bearer ${runtime.token}` } : undefined,
  }).then(async (response) => {
    if (!response.ok) throw new Error(`引擎返回 HTTP ${response.status}。`);
    return response.json();
  });
}

ipcMain.handle("probe:request", async (event, action, payload) => {
  if (!window || event.sender !== window.webContents || event.senderFrame?.url !== rendererUrl) {
    throw new Error("未知的界面来源。");
  }
  if (busy) throw new Error("当前操作尚未完成。");
  busy = true;
  try {
    const runtime = await (assistant ??= startAssistant());
    const { project, dialogue } = runtime;
    switch (action) {
      case "status":
        return { ready: true, projects: await project.listProjects() };
      case "project:add":
      case "project:select": {
        let path = payload;
        if (action === "project:add") {
          const result = await dialog.showOpenDialog(window, { properties: ["openDirectory"] });
          if (result.canceled) return undefined;
          [path] = result.filePaths;
        } else if (!(await project.listProjects()).includes(path)) {
          throw new Error("请从已添加的项目中选择目录。");
        }
        const selection = await project.selectProject(path);
        if (selectedPath !== selection.path) {
          dialogue.clearPending();
          await runtime.switchConversation(selection.path);
          selectedPath = selection.path;
        }
        return { ...selection, messages: visibleMessages(runtime.session) };
      }
      case "probes":
        return await runtime.queryProbes();
      case "bind":
      case "unbind": {
        const { service, instance } = payload ?? {};
        if (![service, instance].every((part) => typeof part === "string" && part.trim() &&
          !/[|\r\n]/.test(part))) throw new Error("探针标识无效。");
        await project.handleCommand(`/${action} ${service} | ${instance}`);
        dialogue.clearPending();
        return await project.getProject();
      }
      case "chat": {
        if (typeof payload !== "string" || !payload.trim() || payload.length > 16_000) {
          throw new Error("请输入不超过 16000 字符的问题。");
        }
        const activeSession = runtime.session;
        dialogue.clearPending();
        const unsubscribe = activeSession.subscribe((update) => {
          if (event.sender.isDestroyed()) return;
          if (update.type === "message_update" && update.assistantMessageEvent.type === "text_delta") {
            event.sender.send("probe:chat-update", update.assistantMessageEvent.delta);
          }
        });
        try {
          await activeSession.prompt(payload);
          const final = activeSession.messages.at(-1);
          if (final?.role === "assistant" && final.stopReason === "error") {
            dialogue.clearPending();
            throw new Error(final.errorMessage || "模型请求失败。");
          }
          return dialogue.getPending();
        } catch (error) {
          dialogue.clearPending();
          throw error;
        } finally {
          unsubscribe();
        }
      }
      case "publish":
        return await dialogue.publishPending();
      case "cancel":
        dialogue.clearPending();
        return undefined;
      case "traces": {
        const ids = await engineRequest(runtime, "/api/traces");
        if (!Array.isArray(ids)) throw new Error("引擎返回了无效的链路列表。");
        return ids.filter((id) => typeof id === "string").slice(0, 50);
      }
      case "snapshots": {
        if (typeof payload !== "string" || !payload || payload.length > 512 || payload === "." || payload === "..") {
          throw new Error("链路 ID 无效。");
        }
        const segments = await engineRequest(runtime, `/api/traces/${encodeURIComponent(payload)}`);
        return segments.flatMap((segment) => (segment.spans ?? []).flatMap((span) =>
          (span.logs ?? []).flatMap((log) => (log.data ?? []).filter((item) => item.key === "probe.snapshot")
            .map((item) => String(item.value ?? "")))));
      }
      default:
        throw new Error("未知的桌面操作。");
    }
  } finally {
    busy = false;
  }
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  activeRuntime?.dispose();
});

async function openWindow() {
  if (!existsSync(renderer)) throw new Error("找不到桌面界面，请先运行 npm run desktop:build。");
  window = new BrowserWindow({
    title: "探针工作台",
    width: 1360,
    height: 870,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: "#f6f6f6",
    autoHideMenuBar: true,
    webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  await window.loadFile(renderer);
  console.log("[桌面版] 窗口已加载。");
}

// 先结束入口模块的加载，再等待 Electron 触发 ready，避免顶层 await 阻塞启动。
console.log("[桌面版] Electron 主进程已启动。");
void app.whenReady().then(openWindow).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[桌面版] 启动失败：${message}`);
  dialog.showErrorBox("探针工作台启动失败", message);
  app.exit(1);
});
