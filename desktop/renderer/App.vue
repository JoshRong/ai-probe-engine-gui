<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import { imageMimeTypes, maxChatImages, maxChatImageBytes } from "../chat-images.mjs";

interface Binding { service: string; instance: string }
interface Probe extends Binding { status: "online" | "offline"; lastSeenAt: string }
interface Project { path: string; probes: Binding[] }
interface PublishProposal {
  service: string; id: string; class: string; method: string; path: string;
  line?: number; variable?: string; argument?: number; field?: string;
}
type Proposal = { key: string } & (
  PublishProposal | { service: string; id?: string; operation: "delete" | "clear" } |
  { service: string; class: string; method: string } & (
    { operation: "method-log"; id: string; descriptor?: string; condition?: string } |
    { operation: "register-function"; alias: string }
  )
);
type CodeEdit = { path: string; lines: string[]; added: number; removed: number };
type ReproductionUpdate = { state: "waiting" | "analyzing" | "done" | "stopped" | "error"; message?: string };
type ChatImage = { type: "image"; mimeType: string; data: string };
type Message = { role: "user" | "assistant" | "notice"; body: string; images?: ChatImage[]; thinking?: string; edits?: CodeEdit[] };
type ChatUpdate = { type: "text_delta" | "thinking_delta"; delta: string }
  | { type: "thinking_end" } | { type: "message_end"; body: string };
interface Conversation { file: string; title: string }
type WatchItem = Omit<PublishProposal, "path"> & {
  enabled: boolean; kind?: string;
};
interface WatchResult { timestamp: number; value: string }
interface RuleCall { watchId: string; timestamp: number }
interface RuleLog { timestamp: number; text: string }
type ProjectView = Project & { messages: Message[]; conversations: Conversation[]; active: string };
const api = (window as Window & { probeDesktop: {
  request<T>(action: string, payload?: unknown): Promise<T>;
  onChatUpdate(callback: (update: ChatUpdate) => void): () => void;
  onReproduction(callback: (update: ReproductionUpdate) => void): () => void;
} }).probeDesktop;

const project = ref<Project>();
const projects = ref<string[]>([]);
const probes = ref<Probe[]>([]);
const watches = ref<WatchItem[]>([]);
const selectedWatch = ref<WatchItem>();
const watchResults = ref<WatchResult[]>([]);
const engineWatchResultCount = ref(0);
const ruleCalls = ref<RuleCall[]>([]);
const selectedCall = ref<RuleCall>();
const ruleLogs = ref<RuleLog[]>([]);
const ruleLogError = ref("");
const logTime = new Intl.DateTimeFormat(undefined, {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", fractionalSecondDigits: 3,
});
// 保留多行正文，并沿用引擎对同毫秒日志的排序。
const ruleLogText = computed(() => ruleLogs.value.map(({ timestamp, text }) =>
  `${logTime.format(timestamp)}  ${text}`).join("\n"));
const watchError = ref("");
const bindingDialog = ref<HTMLDialogElement>();
const settingsDialog = ref<HTMLDialogElement>();
type Provider = "openai" | "deepseek";
type SettingsView = {
  provider: Provider; modelId?: string; statusUrl?: string; hasApiKey: boolean; hasMcpToken: boolean;
  unreadableApiKey: boolean; unreadableMcpToken: boolean; mcpServers?: object;
};
const settingsProvider = ref<Provider>("openai");
const settingsModel = ref("");
const settingsKey = ref("");
const settingsEngine = ref("");
const hasStoredKey = ref(false);
const settingsMcpToken = ref("");
const settingsMcpServers = ref("");
const hasStoredMcpToken = ref(false);
const unreadableApiKey = ref(false);
const unreadableMcpToken = ref(false);
const deleteDialog = ref<HTMLDialogElement>();
const watchToDelete = ref<WatchItem>();
const serviceQuery = ref("");
const messages = ref<Message[]>([]);
const conversations = ref<Conversation[]>([]);
const activeConversation = ref<string>();
const proposals = ref<Proposal[]>([]);
const proposalMessageIndex = ref<number>();
const prompt = ref("");
const promptImages = ref<ChatImage[]>([]);
const imagePicker = ref<HTMLInputElement>();
const readingImages = ref(false);
const chatStopped = ref(false);
const chatRunning = ref(false);
const stoppingChat = ref(false);
const error = ref("");
const requestBusy = ref("");
const reproductionState = ref<ReproductionUpdate["state"]>();
const busy = computed(() => requestBusy.value || (reproductionState.value === "analyzing" ? "正在分析复现结果" : ""));
const ready = ref(false);
const workspace = ref<HTMLElement>();
type Side = "left" | "right";
const panelMinimum = { left: 215, right: 258 };
const panelPreference = ref({ left: 240, right: 310 });
const availableWidth = ref(1040);
const splitterWidth = 8;
const chatMinimum = 360;
const availableForPanels = computed(() => availableWidth.value - chatMinimum - splitterWidth * 2);
const panelWidths = computed(() => {
  const left = Math.max(panelMinimum.left, Math.min(panelPreference.value.left, availableForPanels.value - panelMinimum.right));
  const right = Math.max(panelMinimum.right, Math.min(panelPreference.value.right, availableForPanels.value - left));
  return { left, right };
});
const panelStyle = computed(() => ({
  "--left-panel": `${panelWidths.value.left}px`,
  "--right-panel": `${panelWidths.value.right}px`,
  "--splitter-width": `${splitterWidth}px`,
  "--chat-minimum": `${chatMinimum}px`,
}));
const splitDrag = ref<{ side: Side; pointer: number; x: number; width: number }>();
let workspaceObserver: ResizeObserver | undefined;

function panelMaximum(side: Side) {
  const other = side === "left" ? "right" : "left";
  return Math.max(panelMinimum[side], availableForPanels.value - panelWidths.value[other]);
}

function resizePanel(side: Side, width: number) {
  // 给另一侧和对话区留出空间，拖动只改变当前侧栏的宽度。
  panelPreference.value = {
    ...panelWidths.value,
    [side]: Math.max(panelMinimum[side], Math.min(width, panelMaximum(side))),
  };
}

function startResize(event: PointerEvent, side: Side) {
  if (event.button !== 0 || splitDrag.value) return;
  (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
  splitDrag.value = { side, pointer: event.pointerId, x: event.clientX, width: panelWidths.value[side] };
}

function moveResize(event: PointerEvent) {
  const drag = splitDrag.value;
  if (!drag || drag.pointer !== event.pointerId) return;
  const delta = event.clientX - drag.x;
  resizePanel(drag.side, drag.width + (drag.side === "left" ? delta : -delta));
}

function endResize(event: PointerEvent) {
  if (splitDrag.value?.pointer === event.pointerId) splitDrag.value = undefined;
}

function resizeWithKey(event: KeyboardEvent, side: Side) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const delta = event.key === "ArrowRight" ? 16 : -16;
  resizePanel(side, panelWidths.value[side] + (side === "left" ? delta : -delta));
}
const thread = ref<HTMLElement>();
const activeAssistantMessage = ref<number>();
const liveThinking = ref("");
let startThinkingLine = true;
let completedBodyLength = 0;
const thinkingBlock = ref<HTMLElement>();
const projectName = computed(() => project.value && folderName(project.value.path));
// 以当前项目的绑定为准，探针快照只提供在线状态。
const boundProbes = computed(() => (project.value?.probes ?? []).map((binding) => ({
  ...binding,
  status: probes.value.find((probe) => sameProbe(probe, binding))?.status,
})));
const online = computed(() => boundProbes.value.filter((probe) => probe.status === "online").length);
const matchingProbes = computed(() => {
  const query = serviceQuery.value.trim().toLowerCase();
  // 默认只展示最近上报的实例，搜索时仍可找到较早上报的探针。
  const matches = probes.value.filter((probe) => !isBound(probe) &&
    (!query || probe.service.toLowerCase().includes(query) || probe.instance.toLowerCase().includes(query)));
  matches.sort((a, b) => (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0));
  return query ? matches : matches.slice(0, 8);
});

function sameProbe(left: Binding, right: Binding) {
  return left.service === right.service && left.instance === right.instance;
}

function folderName(path: string) {
  return path.split(/[/\\]/).filter(Boolean).at(-1) || path;
}

function isBound(probe: Binding) {
  return project.value?.probes.some((binding) => sameProbe(binding, probe)) ?? false;
}

function errorMessage(failure: unknown) {
  const message = failure instanceof Error ? failure.message : String(failure);
  return message.replace(/^(?:Error: )?Error invoking remote method '[^']+': (?:Error: )?/, "");
}

async function run(label: string, action: () => Promise<void>) {
  if (busy.value) return;
  requestBusy.value = label;
  error.value = "";
  try {
    await action();
  } catch (failure) {
    error.value = errorMessage(failure);
  } finally {
    requestBusy.value = "";
  }
}

function chooseProject(path?: string) {
  return run(path ? "正在切换项目" : "正在选择项目目录", async () => {
    const result = await api.request<ProjectView | undefined>(
      path ? "project:select" : "project:add", path,
    );
    if (!result) return;
    if (!projects.value.includes(result.path)) {
      projects.value = [...projects.value, result.path].sort((a, b) => a.localeCompare(b));
    }
    applyProjectView(result);
    await reloadWatches();
  });
}

async function reloadWatches() {
  selectedWatch.value = undefined;
  watchResults.value = [];
  ruleCalls.value = [];
  selectedCall.value = undefined;
  ruleLogs.value = [];
  ruleLogError.value = "";
  watches.value = [];
  watchError.value = "";
  if (!project.value?.probes.length) return;
  try {
    watches.value = await api.request<WatchItem[]>("watches");
  } catch (failure) {
    watchError.value = errorMessage(failure);
  }
}

function readWatchResults(watch: WatchItem) {
  return run("正在查询测点结果", async () => {
    selectedWatch.value = watch;
    watchResults.value = [];
    engineWatchResultCount.value = 0;
    ruleCalls.value = [];
    selectedCall.value = undefined;
    ruleLogs.value = [];
    ruleLogError.value = "";
    watchError.value = "";
    try {
      const target = { service: watch.service, id: watch.id };
      if (watch.kind === "methodLogs") {
        ruleCalls.value = await api.request<RuleCall[]>("watch:rule-calls", target);
        const latest = ruleCalls.value[0];
        if (latest) await loadRuleLogs(watch, latest);
      } else {
        const { total, results } = await api.request<{ total: number; results: WatchResult[] }>("watch:results", target);
        engineWatchResultCount.value = total;
        watchResults.value = results;
      }
    } catch (failure) {
      watchError.value = errorMessage(failure);
    }
  });
}

function readRuleLogs(call: RuleCall) {
  const watch = selectedWatch.value;
  if (watch?.kind !== "methodLogs") return;
  return run("正在查询调用日志", () => loadRuleLogs(watch, call));
}

async function loadRuleLogs(watch: WatchItem, call: RuleCall) {
  selectedCall.value = call;
  ruleLogs.value = [];
  ruleLogError.value = "";
  try {
    ruleLogs.value = await api.request<RuleLog[]>("watch:rule-logs", {
      service: watch.service, id: watch.id, watchId: call.watchId,
    });
  } catch (failure) {
    ruleLogError.value = errorMessage(failure);
  }
}

function askDeleteWatch(watch: WatchItem) {
  error.value = "";
  watchToDelete.value = watch;
  deleteDialog.value?.showModal();
}

function deleteWatch() {
  const watch = watchToDelete.value;
  if (!watch) return;
  return run("正在删除测点", async () => {
    const receipt = await api.request<string>("watch:delete", { service: watch.service, id: watch.id });
    deleteDialog.value?.close();
    messages.value.push({ role: "notice", body: receipt });
    scrollThread();
    await reloadWatches();
  });
}

function applyProjectView(view: ProjectView) {
  const changed = project.value?.path !== view.path || activeConversation.value !== view.active;
  project.value = { path: view.path, probes: view.probes };
  conversations.value = view.conversations;
  activeConversation.value = view.active;
  if (!changed) return;
  messages.value = view.messages;
  proposals.value = [];
  serviceQuery.value = "";
  prompt.value = "";
  promptImages.value = [];
  chatStopped.value = false;
  scrollThread();
}

function chooseConversation(file: string) {
  if (file === activeConversation.value) return;
  return run("正在切换会话", async () => {
    applyProjectView(await api.request<ProjectView>("conversation:select", file));
  });
}

function newConversation(path: string) {
  return run("正在新建会话", async () => {
    const switching = path !== project.value?.path;
    if (switching) applyProjectView(await api.request<ProjectView>("project:select", path));
    try {
      // 先切到加号所在的项目，确保会话写入该项目。
      applyProjectView(await api.request<ProjectView>("conversation:new"));
    } finally {
      if (switching) await reloadWatches();
    }
  });
}

let probeRefreshTimer: ReturnType<typeof setInterval> | undefined;

function refreshProbes() {
  return run("正在刷新探针", async () => {
    const result = await api.request<{ probes: Probe[]; updatedProject?: Project }>("probes");
    probes.value = result.probes;
    if (result.updatedProject) {
      project.value = result.updatedProject;
      await reloadWatches();
    }
  });
}

function openBindingDialog() {
  serviceQuery.value = "";
  bindingDialog.value?.showModal();
  void refreshProbes();
}

function updateSettingsForm(settings: SettingsView) {
  settingsProvider.value = settings.provider;
  settingsModel.value = settings.modelId ?? "";
  settingsEngine.value = settings.statusUrl ?? "";
  hasStoredKey.value = settings.hasApiKey;
  hasStoredMcpToken.value = settings.hasMcpToken;
  unreadableApiKey.value = settings.unreadableApiKey;
  unreadableMcpToken.value = settings.unreadableMcpToken;
}

function openSettings() {
  return run("正在读取设置", async () => {
    settingsKey.value = "";
    settingsMcpToken.value = "";
    settingsDialog.value?.showModal();
    const settings = await api.request<SettingsView>("settings:get");
    updateSettingsForm(settings);
    settingsMcpServers.value = JSON.stringify(settings.mcpServers ?? {}, null, 2);
  });
}

function changeSettingsProvider(event: Event) {
  const provider = (event.target as HTMLSelectElement).value as Provider;
  return run("正在读取厂商配置", async () => {
    const engine = settingsEngine.value;
    settingsKey.value = "";
    updateSettingsForm(await api.request<SettingsView>("settings:get", provider));
    settingsEngine.value = engine;
  });
}

async function saveSettings() {
  let saved = false;
  await run("正在保存设置", async () => {
    const result = await api.request<{ projects: string[] }>("settings:save", {
      provider: settingsProvider.value, modelId: settingsModel.value,
      apiKey: settingsKey.value, statusUrl: settingsEngine.value, mcpToken: settingsMcpToken.value,
      mcpServersJson: settingsMcpServers.value,
    });
    projects.value = result.projects;
    ready.value = true;
    proposals.value = [];
    settingsKey.value = "";
    settingsDialog.value?.close();
    saved = true;
  });
  if (saved) {
    await refreshProbes();
    if (project.value) await reloadWatches();
  }
}

function toggleBinding(probe: Binding) {
  return run("正在更新绑定", async () => {
    const bound = isBound(probe);
    project.value = await api.request<Project>(bound ? "unbind" : "bind", {
      service: probe.service, instance: probe.instance,
    });
    proposals.value = [];
    if (!bound) bindingDialog.value?.close();
    await reloadWatches();
  });
}

function scrollThread() {
  void nextTick(() => {
    const messages = thread.value;
    // 只滚动消息列表，标题、输入框和两侧面板都留在各自的位置。
    if (messages) messages.scrollTop = messages.scrollHeight;
  });
}

function finishThinking() {
  const index = activeAssistantMessage.value;
  // 收起实时预览，把已收到的思考内容留在当前回复下供回看。
  if (index !== undefined && messages.value[index] && liveThinking.value) messages.value[index].thinking = liveThinking.value;
  activeAssistantMessage.value = undefined;
  liveThinking.value = "";
  startThinkingLine = true;
}

function handleComposerKeydown(event: KeyboardEvent) {
  // 输入法确认候选词时，让浏览器先完成文字组合。
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  void send();
}

async function stopChat() {
  if (!chatRunning.value || stoppingChat.value) return;
  stoppingChat.value = true;
  try {
    await api.request("chat:stop");
  } catch (failure) {
    error.value = errorMessage(failure);
    stoppingChat.value = false;
  }
}

function imageSource(image: ChatImage) {
  return `data:${image.mimeType};base64,${image.data}`;
}

async function addImages(files: File[]) {
  if (!files.length || readingImages.value || busy.value || !ready.value) return;
  if (promptImages.value.length + files.length > maxChatImages ||
    files.some((file) => !imageMimeTypes.includes(file.type) || !file.size || file.size > maxChatImageBytes)) {
    error.value = "支持 PNG、JPEG、WebP 和 GIF，每条消息最多 4 张，每张不超过 5 MB。";
    return;
  }
  const draft = promptImages.value;
  readingImages.value = true;
  error.value = "";
  try {
    const images = await Promise.all(files.map((file) => new Promise<ChatImage>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({
        type: "image",
        mimeType: file.type,
        data: String(reader.result).split(",", 2)[1],
      });
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    })));
    if (promptImages.value === draft) draft.push(...images);
  } catch {
    if (promptImages.value === draft) error.value = "无法读取所选图片。";
  } finally {
    readingImages.value = false;
  }
}

function pickImages(event: Event) {
  const picker = event.target as HTMLInputElement;
  void addImages(Array.from(picker.files ?? []));
  picker.value = "";
}

function pasteImages(event: ClipboardEvent) {
  const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
  if (!files.length) return;
  void addImages(files);
  if (!event.clipboardData?.getData("text/plain")) event.preventDefault();
}

function send(continueChat = false) {
  const input = continueChat ? "请根据当前对话和已有执行结果，继续上一个被中断的任务。" : prompt.value.trim();
  const images = continueChat ? [] : promptImages.value.map((image) => ({ ...image }));
  if ((!input && !images.length) || !ready.value || readingImages.value) return;
  return run("正在分析", async () => {
    // 继续上一次任务时保留输入框里尚未发送的草稿。
    if (!continueChat) {
      prompt.value = "";
      promptImages.value = [];
    }
    chatStopped.value = false;
    proposals.value = [];
    const firstPrompt = !messages.value.some((message) => message.role === "user");
    messages.value.push({ role: "user", body: input, images }, { role: "assistant", body: "" });
    const index = messages.value.length - 1;
    completedBodyLength = 0;
    activeAssistantMessage.value = index;
    chatRunning.value = true;
    scrollThread();
    try {
      const result = await api.request<{ proposals: Proposal[]; edits: CodeEdit[]; error?: string; stopped: boolean }>(
        "chat", { text: input, images },
      ).catch((failure) => {
        if (!continueChat) {
          if (!prompt.value) prompt.value = input;
          promptImages.value = images;
        }
        messages.value.splice(index - 1, 2);
        throw failure;
      });
      chatStopped.value = result.stopped;
      proposals.value = result.proposals;
      if (result.edits.length) messages.value[index].edits = result.edits;
      if (result.error) error.value = result.error;
      if (firstPrompt) {
        const entry = conversations.value.find((item) => item.file === activeConversation.value);
        if (entry) entry.title = input || "请查看附上的图片。";
      }
      if (proposals.value.length) proposalMessageIndex.value = index;
    } finally {
      finishThinking();
      chatRunning.value = false;
      stoppingChat.value = false;
      if (messages.value[index] && !messages.value[index].body) {
        if (proposals.value.length) messages.value[index].body = "方案已准备。";
        else if (!messages.value[index].thinking && !messages.value[index].edits?.length) messages.value.splice(index, 1);
      }
      scrollThread();
    }
  });
}

function decide(proposal: Proposal, publish: boolean) {
  return run(publish ? "正在更新测点" : "正在取消方案", async () => {
    try {
      const notice = await api.request<string | undefined>(publish ? "publish" : "cancel", proposal.key);
      messages.value.push({ role: "notice", body: notice || "已取消测点方案。" });
      scrollThread();
      if (publish) await reloadWatches();
    } finally {
      proposals.value = proposals.value.filter((item) => item.key !== proposal.key);
    }
  });
}

function cancelReproduction() {
  return run("正在取消等待", async () => { await api.request("reproduction:stop"); });
}

let unsubscribe: (() => void) | undefined;
let unsubscribeReproduction: (() => void) | undefined;
onMounted(async () => {
  const panel = workspace.value;
  if (panel) {
    availableWidth.value = panel.clientWidth;
    workspaceObserver = new ResizeObserver(() => { availableWidth.value = panel.clientWidth; });
    workspaceObserver.observe(panel);
  }
  unsubscribeReproduction = api.onReproduction(({ state, message }) => {
    const wasAnalyzing = reproductionState.value === "analyzing";
    reproductionState.value = state;
    if (state === "analyzing") {
      messages.value.push({ role: "notice", body: message || "已收到新的测点结果。" }, { role: "assistant", body: "" });
      completedBodyLength = 0;
      activeAssistantMessage.value = messages.value.length - 1;
      scrollThread();
    } else if (wasAnalyzing) {
      const index = activeAssistantMessage.value;
      finishThinking();
      if (index !== undefined && !messages.value[index].body && !messages.value[index].thinking) messages.value.splice(index, 1);
    }
    if (state === "error") error.value = message || "等待复现失败。";
  });
  unsubscribe = api.onChatUpdate((update) => {
    const index = activeAssistantMessage.value;
    if (index === undefined) return;
    const message = messages.value[index];
    if (update.type === "text_delta") {
      // 收到正文增量就立即更新消息框。
      message.body += update.delta;
      startThinkingLine = true;
      scrollThread();
      return;
    }
    // 思考预览只跟随当前回复，历史消息仍然只加载正文。
    if (update.type === "thinking_delta") {
      const block = thinkingBlock.value;
      // 停在底部时跟随新内容，向上翻阅时保留当前位置。
      const follow = !block || block.scrollHeight - block.clientHeight - block.scrollTop <= 2;
      if (!update.delta) return;
      // 每段思考另起一行，同一段的增量继续拼接。
      if (startThinkingLine && liveThinking.value) liveThinking.value += "\n";
      liveThinking.value += update.delta;
      startThinkingLine = false;
      if (follow) void nextTick(() => {
        const current = thinkingBlock.value;
        if (current) current.scrollTop = current.scrollHeight;
      });
    } else {
      startThinkingLine = true;
      if (update.type === "message_end") {
        // 仅校准本段正文，保留同一轮中工具调用前已完成的回复。
        if (update.body) message.body = message.body.slice(0, completedBodyLength) + update.body;
        completedBodyLength = message.body.length;
      }
    }
    scrollThread();
  });
  await run("正在初始化", async () => {
    const initial = await api.request<{ projects: string[] }>("status");
    projects.value = initial.projects;
    ready.value = true;
  });
  if (ready.value) {
    // 当前有操作时由 run 跳过本轮，下一轮继续检查已选项目。
    probeRefreshTimer = setInterval(() => {
      if (project.value?.probes.length) void refreshProbes();
    }, 5_000);
    await refreshProbes();
  }
});
onUnmounted(() => {
  clearInterval(probeRefreshTimer);
  workspaceObserver?.disconnect();
  unsubscribe?.();
  unsubscribeReproduction?.();
});
</script>

<template>
  <header class="topbar">
    <div class="brand"><span class="brand-mark" aria-hidden="true">⌁</span><h1>探针工作台</h1></div>
    <div class="runtime" role="status"><span :class="['dot', { live: ready }]"></span>{{ busy || (ready ? '助手就绪' : '助手未就绪') }}</div>
  </header>
  <p v-if="error" class="error" role="alert">{{ error }}</p>
  <main ref="workspace" class="workspace" :class="{ resizing: splitDrag }" :style="panelStyle">
    <aside id="project-sidebar" class="sidebar" aria-label="项目与探针">
      <section class="project">
        <div class="section-header">
          <h2>项目</h2>
          <button class="plain" :disabled="!ready || !!busy" @click="chooseProject()">＋ 添加</button>
        </div>
        <p v-if="!projects.length" class="empty-small">添加 Java 源码目录以定位测点。</p>
        <ul v-else class="project-list">
          <li v-for="path in projects" :key="path" :class="{ current: project?.path === path }">
            <div class="project-heading">
              <button class="project-row" :title="path" :aria-current="project?.path === path ? 'true' : undefined"
                :disabled="!!busy" @click="chooseProject(path)">
                <span class="folder" aria-hidden="true"></span>
                <span class="folder-name">{{ folderName(path) }}</span>
              </button>
              <button class="plain new-thread" title="新建会话" :aria-label="'在 ' + folderName(path) + ' 新建会话'"
                :disabled="!!busy" @click="newConversation(path)">＋</button>
            </div>
            <template v-if="project?.path === path">
              <button v-for="item in conversations" :key="item.file" class="project-thread" :title="item.title"
                :aria-current="item.file === activeConversation ? 'true' : undefined"
                :disabled="!!busy" @click="chooseConversation(item.file)">{{ item.title }}</button>
            </template>
          </li>
        </ul>
      </section>
      <footer class="sidebar-footer">
        <button class="plain settings-button" :disabled="!!busy" aria-haspopup="dialog" @click="openSettings">设置</button>
      </footer>
    </aside>
    <div class="panel-splitter" role="separator" tabindex="0" aria-orientation="vertical"
      aria-label="调整左侧项目栏宽度" aria-controls="project-sidebar"
      :aria-valuemin="panelMinimum.left" :aria-valuemax="panelMaximum('left')" :aria-valuenow="panelWidths.left"
      @pointerdown="startResize($event, 'left')" @pointermove="moveResize"
      @lostpointercapture="endResize" @keydown="resizeWithKey($event, 'left')"></div>

    <section class="conversation" aria-label="对话">
      <div class="conversation-heading">
        <h2>对话</h2>
        <span class="muted">{{ projectName || '通用会话' }}</span>
      </div>
      <div ref="thread" class="thread" aria-live="polite">
        <div v-if="!messages.length" class="welcome">
          <div class="wave" aria-hidden="true">⌁</div>
          <h3>你想观察什么？</h3>
        </div>
        <template v-for="(message, index) in messages" :key="index">
        <!-- 思考期间也保留正文区域，第一段正文到达时替换等待提示。 -->
        <article v-if="message.body || message.images?.length || message.edits?.length || index === proposalMessageIndex || index === activeAssistantMessage"
          :class="['message', message.role]">
          <span v-if="message.role !== 'notice'" class="speaker">{{ message.role === 'user' ? '你' : '探针助手' }}</span>
          <div v-if="message.body">{{ message.body }}</div>
          <div v-else-if="index === activeAssistantMessage" class="muted">等待助手回复…</div>
          <div v-if="message.images?.length" class="chat-images">
            <img v-for="(image, imageIndex) in message.images" :key="imageIndex"
              :src="imageSource(image)" :alt="`附件图片 ${imageIndex + 1}`" loading="lazy" />
          </div>
          <div v-if="message.edits?.length" class="edit-summary">
            <strong>已编辑 {{ message.edits.length }} 个文件</strong>
            <details v-for="edit in message.edits" :key="edit.path">
              <summary>
                <span>{{ edit.path }}</span>
                <span class="edit-count"><span class="edit-added">+{{ edit.added }}</span> <span class="edit-removed">−{{ edit.removed }}</span></span>
              </summary>
              <pre class="edit-diff"><code v-for="(line, row) in edit.lines" :key="row" :class="line.startsWith('+') ? 'edit-after' : line.startsWith('-') ? 'edit-before' : ''">{{ line }}</code></pre>
            </details>
          </div>
          <template v-if="index === proposalMessageIndex">
          <div v-for="proposal in proposals" :key="proposal.key" class="message-actions" aria-label="方案确认">
            <dl v-if="'operation' in proposal && proposal.operation === 'method-log'">
              <dt>服务 / 日志规则</dt><dd>{{ proposal.service }} / {{ proposal.id }}</dd>
              <dt>类与方法</dt><dd>{{ proposal.class }}#{{ proposal.method }}{{ proposal.descriptor }}</dd>
              <dt>入口条件</dt><dd>{{ proposal.condition || '每次调用' }}</dd>
            </dl>
            <dl v-else-if="'operation' in proposal && proposal.operation === 'register-function'">
              <dt>服务 / 函数别名</dt><dd>{{ proposal.service }} / {{ proposal.alias }}</dd>
              <dt>类与方法</dt><dd>{{ proposal.class }}#{{ proposal.method }}()</dd>
            </dl>
            <dl v-else-if="'operation' in proposal">
              <dt>服务</dt><dd>{{ proposal.service }}</dd>
              <dt>操作</dt><dd>{{ proposal.operation === 'clear' ? '清空该服务的全部测点' : '删除测点 ' + proposal.id }}</dd>
            </dl>
            <dl v-else>
              <dt>服务 / 测点</dt><dd>{{ proposal.service }} / {{ proposal.id }}</dd>
              <dt>类与方法</dt><dd>{{ proposal.class }}#{{ proposal.method }}</dd>
              <dt>源码</dt><dd>{{ proposal.path }}{{ proposal.line ? ':' + proposal.line : '' }}</dd>
              <dt>采集值</dt><dd>{{ proposal.argument !== undefined ? '参数索引 ' + proposal.argument + (proposal.field ? ' · ' + proposal.field : '') : proposal.variable }}</dd>
            </dl>
            <p class="muted">同名服务的实例共享此规则。</p>
            <div class="actions">
              <button class="primary" :disabled="!!busy" @click="decide(proposal, true)">
                {{ 'operation' in proposal && proposal.operation === 'clear' ? '确认清空'
                  : 'operation' in proposal && proposal.operation === 'delete' ? '确认删除' : '确认发布' }}
              </button>
              <button class="outline" :disabled="!!busy" @click="decide(proposal, false)">{{ 'operation' in proposal ? '取消' : '取消发布' }}</button>
            </div>
          </div>
          </template>
        </article>
        <div v-if="index === activeAssistantMessage && liveThinking" :ref="(el) => { thinkingBlock = el as HTMLElement | undefined; }"
          class="live-thinking thinking-block" tabindex="0" role="region" aria-label="模型思考过程">{{ liveThinking }}</div>
        <details v-else-if="message.thinking" class="live-thinking thinking-summary">
          <summary>思考过程</summary>
          <div class="thinking-block" tabindex="0" role="region" aria-label="模型思考过程">{{ message.thinking }}</div>
        </details>
        </template>
        <div v-if="reproductionState === 'waiting'" class="reproduction-status">
          <span class="reproduction-loading" role="status">
            <span class="reproduction-spinner" aria-hidden="true"></span>等待复现
          </span>
          <button class="plain" :disabled="!!busy" @click="cancelReproduction">取消等待</button>
        </div>
      </div>
      <form class="composer" @submit.prevent="send()">
        <div class="composer-input">
          <div v-if="promptImages.length" class="chat-images draft-images">
            <div v-for="(image, index) in promptImages" :key="index">
              <img :src="imageSource(image)" :alt="`待发送图片 ${index + 1}`" />
              <button class="outline" type="button" :aria-label="`移除图片 ${index + 1}`"
                :disabled="!!busy" @click="promptImages.splice(index, 1)">×</button>
            </div>
          </div>
          <textarea v-model="prompt" aria-label="对话消息" placeholder="描述你想观察的业务行为…" maxlength="16000" rows="2"
            @keydown="handleComposerKeydown" @paste="pasteImages"></textarea>
          <input ref="imagePicker" type="file" :accept="imageMimeTypes.join(',')" multiple hidden @change="pickImages" />
          <button class="outline" type="button" :disabled="!ready || !!busy || readingImages"
            @click="imagePicker?.click()">{{ readingImages ? '读取图片中…' : '添加图片' }}</button>
        </div>
        <button v-if="chatRunning" class="outline" type="button"
          :disabled="stoppingChat" @click="stopChat">{{ stoppingChat ? '正在停止…' : '停止' }}</button>
        <template v-else>
          <button v-if="chatStopped" class="outline" type="button" :disabled="!ready || !!busy" @click="send(true)">继续</button>
          <button class="primary" :disabled="!ready || !!busy || readingImages || (!prompt.trim() && !promptImages.length)"
            type="submit">发送</button>
        </template>
      </form>
    </section>

    <div class="panel-splitter" role="separator" tabindex="0" aria-orientation="vertical"
      aria-label="调整右侧测点栏宽度" aria-controls="probe-inspector"
      :aria-valuemin="panelMinimum.right" :aria-valuemax="panelMaximum('right')" :aria-valuenow="panelWidths.right"
      @pointerdown="startResize($event, 'right')" @pointermove="moveResize"
      @lostpointercapture="endResize" @keydown="resizeWithKey($event, 'right')"></div>
    <aside id="probe-inspector" class="inspector" aria-label="项目探针与测点">
      <section class="probe-section">
        <div class="section-header">
          <h2>项目探针</h2>
          <div v-if="project">
            <button class="plain" :disabled="!!busy" @click="refreshProbes">刷新</button>
            <button class="plain" :disabled="!!busy" aria-label="绑定探针" title="绑定探针"
              aria-haspopup="dialog" @click="openBindingDialog">＋</button>
          </div>
        </div>
        <p v-if="!project" class="empty-small">选择项目后查看绑定的探针。</p>
        <p v-else-if="!boundProbes.length" class="empty-small">当前项目尚未绑定探针。</p>
        <template v-else>
          <p class="muted">{{ online }} 个在线 · {{ boundProbes.length }} 个已绑定</p>
          <ul class="probes">
            <li v-for="probe in boundProbes" :key="JSON.stringify([probe.service, probe.instance])">
              <div class="probe-main">
                <span :class="['dot', { live: probe.status === 'online' }]" aria-hidden="true"></span>
                <strong>{{ probe.service }}</strong>
                <span class="probe-status">{{ probe.status === 'online' ? '在线' : probe.status === 'offline' ? '离线' : '未知' }}</span>
              </div>
              <small :title="probe.instance">{{ probe.instance }}</small>
              <button class="plain bind" :disabled="!!busy" @click="toggleBinding(probe)">解绑</button>
            </li>
          </ul>
        </template>
        <dialog ref="bindingDialog" class="app-dialog binding-search" aria-labelledby="binding-title"
          @cancel="busy && $event.preventDefault()">
          <div class="section-header">
            <h2 id="binding-title">绑定探针</h2>
            <button class="plain" :disabled="!!busy" @click="bindingDialog?.close()">关闭</button>
          </div>
          <input v-model="serviceQuery" type="search" aria-label="搜索探针" placeholder="输入服务名或实例名" autofocus />
          <p v-if="error" class="empty-small" role="alert">{{ error }}</p>
          <p v-else-if="busy" class="empty-small" role="status">{{ busy }}</p>
          <p v-else-if="!matchingProbes.length" class="empty-small">
            {{ serviceQuery.trim() ? '没有匹配的未绑定实例。' : '暂无可绑定的探针。' }}
          </p>
          <p v-else-if="!serviceQuery.trim()" class="muted binding-list-label">最近上报</p>
          <ul v-if="!busy && !error && matchingProbes.length" class="probes">
            <li v-for="probe in matchingProbes" :key="JSON.stringify([probe.service, probe.instance])">
              <div class="probe-main">
                <strong>{{ probe.service }}</strong>
                <span class="probe-status">{{ probe.status === 'online' ? '在线' : '离线' }}</span>
              </div>
              <small :title="probe.instance">{{ probe.instance }}</small>
              <button class="plain bind" :disabled="!!busy" @click="toggleBinding(probe)">绑定</button>
            </li>
          </ul>
        </dialog>
      </section>
      <section v-if="project?.probes.length" class="watch-section">
        <div class="section-header">
          <h2>测点与结果</h2>
          <button class="plain" :disabled="!!busy" @click="run('正在刷新测点', reloadWatches)">刷新列表</button>
        </div>
        <p v-if="watchError" class="empty-small" role="alert">{{ watchError }}</p>
        <p v-else-if="!watches.length" class="empty-small">当前项目绑定的服务暂无测点。</p>
        <ul v-if="watches.length" class="probes">
          <li v-for="watch in watches" :key="JSON.stringify([watch.service, watch.id])">
            <button class="project-row watch-row" :disabled="!!busy"
              :aria-pressed="selectedWatch?.service === watch.service && selectedWatch?.id === watch.id"
              @click="readWatchResults(watch)">
              <strong>{{ watch.id }}</strong><span class="probe-status">{{ watch.enabled ? '已启用' : '未启用' }}</span>
            </button>
            <small :title="watch.service + ' · ' + watch.class + '#' + watch.method">
              {{ watch.service }} · {{ watch.method }}{{ watch.line ? ':' + watch.line : '' }}
              <template v-if="watch.kind === 'methodLogs'"> · 方法日志</template>
            </small>
            <button class="plain bind" :aria-label="'删除测点 ' + watch.id" :disabled="!!busy" @click="askDeleteWatch(watch)">删除</button>
          </li>
        </ul>
        <template v-if="selectedWatch">
          <div class="section-header watch-results-title">
            <h3>{{ selectedWatch.kind === 'methodLogs' ? '方法调用结果' : '采集结果' }}</h3>
            <button class="plain" :disabled="!!busy" @click="readWatchResults(selectedWatch)">刷新结果</button>
          </div>
          <template v-if="!watchError && selectedWatch.kind === 'methodLogs'">
            <p v-if="!ruleCalls.length && !busy" class="empty-small">此规则在已绑定实例上暂无方法调用日志。</p>
            <ul v-if="ruleCalls.length" class="probes">
              <li v-for="call in ruleCalls" :key="call.watchId">
                <button class="project-row watch-row" :disabled="!!busy"
                  :aria-pressed="selectedCall?.watchId === call.watchId" @click="readRuleLogs(call)">
                  <strong>{{ logTime.format(call.timestamp) }}</strong>
                </button>
              </li>
            </ul>
            <p v-if="ruleLogError" class="empty-small" role="alert">{{ ruleLogError }}</p>
            <template v-else-if="selectedCall">
              <pre v-if="ruleLogs.length" class="rule-log-text">{{ ruleLogText }}</pre>
              <p v-else-if="!busy" class="empty-small">此调用的日志已超出引擎保留范围。</p>
            </template>
          </template>
          <template v-else-if="!watchError">
            <p v-if="!watchResults.length && !busy" class="empty-small">
              {{ engineWatchResultCount
                ? `引擎返回了 ${engineWatchResultCount} 条采集记录，均未匹配当前绑定的实例。`
                : '引擎暂未返回此测点的采集记录。' }}
            </p>
            <details v-for="(result, index) in watchResults" :key="index" class="watch-result">
              <summary>{{ new Date(result.timestamp).toLocaleString() }}</summary>
              <pre>{{ result.value }}</pre>
            </details>
          </template>
        </template>
      </section>
    </aside>
  </main>
  <dialog ref="settingsDialog" class="app-dialog settings-dialog" aria-labelledby="settings-title"
    @cancel="busy && $event.preventDefault()" @close="settingsKey = ''; settingsMcpToken = ''">
    <div class="section-header">
      <h2 id="settings-title">设置</h2>
      <button class="plain" :disabled="!!busy" @click="settingsDialog?.close()">关闭</button>
    </div>
    <form class="settings-form" @submit.prevent="saveSettings">
      <label>
        模型厂商
        <select :value="settingsProvider" :disabled="!!busy" @change="changeSettingsProvider">
          <option value="openai">OpenAI</option>
          <option value="deepseek">DeepSeek</option>
        </select>
      </label>
      <label>
        模型 ID
        <input v-model="settingsModel" :disabled="!!busy" :placeholder="settingsProvider === 'deepseek' ? 'deepseek-flash' : 'gpt-5-mini'" />
      </label>
      <label>
        API Key
        <input v-model="settingsKey" :disabled="!!busy" type="password" autocomplete="new-password"
          :placeholder="hasStoredKey ? '已配置，留空保留' : '输入所选厂商的 API Key'" />
        <small v-if="unreadableApiKey">{{ hasStoredKey
          ? '旧 API Key 无法解密，当前使用环境配置。可输入新值替换旧凭据。'
          : '旧 API Key 无法解密，请重新输入。' }}</small>
      </label>
      <label>
        探针引擎健康地址
        <input v-model="settingsEngine" :disabled="!!busy" type="url" placeholder="http://127.0.0.1:8080/" />
      </label>
      <label>
        测点 MCP 令牌
        <input v-model="settingsMcpToken" :disabled="!!busy" type="password" autocomplete="new-password"
          :placeholder="hasStoredMcpToken ? '已配置，留空保留' : '与引擎的 PROBE_MCP_TOKEN 相同'" />
        <small v-if="unreadableMcpToken">{{ hasStoredMcpToken
          ? '旧令牌无法解密，当前使用环境配置。可输入新值替换旧凭据。'
          : '旧令牌无法解密，需重新输入才能发布测点和日志规则。' }}</small>
      </label>
      <label>
        MCP Server 配置
        <textarea v-model="settingsMcpServers" :disabled="!!busy" rows="6" spellcheck="false"
          placeholder='{"docs":{"url":"http://127.0.0.1:3000/mcp"}}'></textarea>
        <small>按服务名称填写 JSON。HTTP 使用 url 和可选的 headers 对象。stdio 使用 command 和 args。留空可清除配置。</small>
      </label>
      <p v-if="error" class="empty-small" role="alert">{{ error }}</p>
      <div class="actions">
        <button class="outline" :disabled="!!busy" type="button" @click="settingsDialog?.close()">取消</button>
        <button class="primary" :disabled="!!busy" type="submit">保存</button>
      </div>
    </form>
  </dialog>
  <dialog ref="deleteDialog" class="app-dialog delete-dialog" aria-labelledby="delete-title"
    aria-describedby="delete-description" @cancel="busy && $event.preventDefault()" @close="watchToDelete = undefined">
    <h2 id="delete-title">删除测点</h2>
    <p v-if="watchToDelete" id="delete-description">
      删除 <strong>{{ watchToDelete.service }}</strong> 的测点「<strong>{{ watchToDelete.id }}</strong>」？
      同名服务的实例共享此规则。
    </p>
    <p v-if="error" class="empty-small" role="alert">{{ error }}</p>
    <div class="actions">
      <button class="outline" :disabled="!!busy" autofocus @click="deleteDialog?.close()">取消</button>
      <button class="primary" :disabled="!!busy" @click="deleteWatch">{{ busy ? '正在删除…' : '确认删除' }}</button>
    </div>
  </dialog>
</template>
