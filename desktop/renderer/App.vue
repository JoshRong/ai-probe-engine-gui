<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref } from "vue";

interface Binding { service: string; instance: string }
interface Probe extends Binding { status: "online" | "offline"; lastSeenAt: string }
interface Project { path: string; probes: Binding[] }
interface Proposal {
  service: string; id: string; class: string; method: string; path: string;
  line?: number; variable?: string; argument?: number; field?: string;
}
type Message = { role: "user" | "assistant" | "notice"; body: string };
const api = (window as Window & { probeDesktop: {
  request<T>(action: string, payload?: unknown): Promise<T>;
  onChatUpdate(callback: (delta: string) => void): () => void;
} }).probeDesktop;

const project = ref<Project>();
const projects = ref<string[]>([]);
const probes = ref<Probe[]>([]);
const bindingDialog = ref<HTMLDialogElement>();
const serviceQuery = ref("");
const messages = ref<Message[]>([]);
const projectThreads = reactive(new Map<string, Message[]>());
const proposal = ref<Proposal>();
const proposalMessageIndex = ref<number>();
const prompt = ref("");
const error = ref("");
const busy = ref("");
const ready = ref(false);
const thread = ref<HTMLElement>();
const activeAssistantMessage = ref<number>();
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

function threadTitle(path: string) {
  return projectThreads.get(path)?.find((message) => message.role === "user")?.body;
}

function isBound(probe: Binding) {
  return project.value?.probes.some((binding) => sameProbe(binding, probe)) ?? false;
}

async function run(label: string, action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = label;
  error.value = "";
  try {
    await action();
  } catch (failure) {
    error.value = (failure instanceof Error ? failure.message : String(failure))
      .replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
  } finally {
    busy.value = "";
  }
}

function chooseProject(path?: string) {
  return run(path ? "正在切换项目" : "正在选择项目目录", async () => {
    const result = await api.request<(Project & { messages: Message[] }) | undefined>(
      path ? "project:select" : "project:add", path,
    );
    if (!result) return;
    const { messages: history, ...selected } = result;
    if (!projects.value.includes(selected.path)) {
      projects.value = [...projects.value, selected.path].sort((a, b) => a.localeCompare(b));
    }
    if (project.value?.path === selected.path) return;
    project.value = selected;
    if (!projectThreads.has(selected.path)) projectThreads.set(selected.path, history);
    messages.value = projectThreads.get(selected.path)!;
    proposal.value = undefined;
    serviceQuery.value = "";
    prompt.value = "";
    scrollThread();
  });
}

function refreshProbes() {
  return run("正在刷新探针", async () => {
    probes.value = await api.request<Probe[]>("probes");
  });
}

function openBindingDialog() {
  serviceQuery.value = "";
  bindingDialog.value?.showModal();
  void refreshProbes();
}

function toggleBinding(probe: Binding) {
  return run("正在更新绑定", async () => {
    const bound = isBound(probe);
    project.value = await api.request<Project>(bound ? "unbind" : "bind", {
      service: probe.service, instance: probe.instance,
    });
    proposal.value = undefined;
    if (!bound) bindingDialog.value?.close();
  });
}

function scrollThread() {
  void nextTick(() => thread.value?.scrollTo({ top: thread.value.scrollHeight }));
}

function send() {
  const input = prompt.value.trim();
  if (!input || !ready.value) return;
  return run("正在分析", async () => {
    prompt.value = "";
    proposal.value = undefined;
    messages.value.push({ role: "user", body: input }, { role: "assistant", body: "" });
    const index = messages.value.length - 1;
    activeAssistantMessage.value = index;
    scrollThread();
    try {
      proposal.value = await api.request<Proposal | undefined>("chat", input);
      if (proposal.value) proposalMessageIndex.value = index;
    } finally {
      activeAssistantMessage.value = undefined;
      if (!messages.value[index].body) {
        if (proposal.value) messages.value[index].body = "测点方案已准备。";
        else messages.value.splice(index, 1);
      }
      scrollThread();
    }
  });
}

function decide(publish: boolean) {
  return run(publish ? "正在发布测点" : "正在取消方案", async () => {
    try {
      const notice = await api.request<string | undefined>(publish ? "publish" : "cancel");
      messages.value.push({ role: "notice", body: notice || "已取消测点方案。" });
      scrollThread();
    } finally {
      proposal.value = undefined;
    }
  });
}

let unsubscribe: (() => void) | undefined;
onMounted(async () => {
  unsubscribe = api.onChatUpdate((delta) => {
    const index = activeAssistantMessage.value;
    if (index === undefined) return;
    messages.value[index].body += delta;
    scrollThread();
  });
  await run("正在初始化", async () => {
    const initial = await api.request<{ projects: string[] }>("status");
    projects.value = initial.projects;
    ready.value = true;
  });
  if (ready.value) await refreshProbes();
});
onUnmounted(() => unsubscribe?.());
</script>

<template>
  <header class="topbar">
    <div class="brand"><span class="brand-mark" aria-hidden="true">⌁</span><h1>探针工作台</h1></div>
    <div class="runtime" role="status"><span :class="['dot', { live: ready }]"></span>{{ busy || (ready ? '助手就绪' : '助手未就绪') }}</div>
  </header>
  <p v-if="error" class="error" role="alert">{{ error }}</p>
  <main class="workspace">
    <aside class="sidebar" aria-label="项目与探针">
      <section class="project">
        <div class="section-header">
          <h2>项目</h2>
          <button class="plain" :disabled="!ready || !!busy" @click="chooseProject()">＋ 添加</button>
        </div>
        <p v-if="!projects.length" class="empty-small">添加 Java 源码目录以定位测点。</p>
        <ul v-else class="project-list">
          <li v-for="path in projects" :key="path" :class="{ current: project?.path === path }">
            <button class="project-row" :title="path" :aria-current="project?.path === path ? 'true' : undefined"
              :disabled="!!busy" @click="chooseProject(path)">
              <span class="folder" aria-hidden="true"></span>
              <span class="folder-name">{{ folderName(path) }}</span>
            </button>
            <button v-if="threadTitle(path)" class="project-thread" :title="threadTitle(path)"
              :disabled="!!busy" @click="chooseProject(path)">{{ threadTitle(path) }}</button>
          </li>
        </ul>
      </section>
    </aside>

    <section class="conversation" aria-label="对话">
      <div class="conversation-heading"><h2>对话</h2><span class="muted">{{ projectName || '通用会话' }}</span></div>
      <div ref="thread" class="thread" aria-live="polite">
        <div v-if="!messages.length" class="welcome">
          <div class="wave" aria-hidden="true">⌁</div>
          <h3>你想观察什么？</h3>
        </div>
        <article v-for="(message, index) in messages" :key="index" :class="['message', message.role]">
          <span v-if="message.role !== 'notice'" class="speaker">{{ message.role === 'user' ? '你' : '探针助手' }}</span>
          <div>{{ message.body || '思考中…' }}</div>
          <div v-if="proposal && index === proposalMessageIndex" class="message-actions" aria-label="测点发布确认">
            <dl>
              <dt>服务 / 测点</dt><dd>{{ proposal.service }} / {{ proposal.id }}</dd>
              <dt>类与方法</dt><dd>{{ proposal.class }}#{{ proposal.method }}</dd>
              <dt>源码</dt><dd>{{ proposal.path }}{{ proposal.line ? ':' + proposal.line : '' }}</dd>
              <dt>采集值</dt><dd>{{ proposal.argument !== undefined ? '参数索引 ' + proposal.argument + (proposal.field ? ' · ' + proposal.field : '') : proposal.variable }}</dd>
            </dl>
            <p class="muted">同名服务的实例共享此规则。</p>
            <div class="actions">
              <button class="primary" :disabled="!!busy" @click="decide(true)">确认发布</button>
              <button class="outline" :disabled="!!busy" @click="decide(false)">取消发布</button>
            </div>
          </div>
        </article>
      </div>
      <form class="composer" @submit.prevent="send">
        <textarea v-model="prompt" aria-label="对话消息" placeholder="描述你想观察的业务行为…" maxlength="16000" rows="2"></textarea>
        <button class="primary" :disabled="!ready || !!busy || !prompt.trim()" type="submit">发送</button>
      </form>
    </section>

    <aside class="inspector" aria-label="项目探针">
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
        <dialog ref="bindingDialog" class="binding-search" aria-labelledby="binding-title"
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
    </aside>
  </main>
</template>
