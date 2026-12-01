<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref } from "vue";
import JsonValue from "./JsonValue.vue";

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
const probes = ref<Probe[]>([]);
const messages = ref<Message[]>([]);
const proposal = ref<Proposal>();
const proposalMessageIndex = ref<number>();
const prompt = ref("");
const error = ref("");
const busy = ref("");
const ready = ref(false);
const thread = ref<HTMLElement>();
const traceIds = ref<string[]>([]);
const traceId = ref("");
const snapshots = ref<string[]>([]);
const inspected = ref(false);
const activeAssistantMessage = ref<number>();
const formattedSnapshots = computed(() => snapshots.value.map(parseSnapshot));
const projectName = computed(() => project.value?.path.split(/[/\\]/).filter(Boolean).at(-1));
const online = computed(() => probes.value.filter((probe) => probe.status === "online").length);
const displayedProbes = computed(() => [
  ...probes.value,
  ...(project.value?.probes.filter((binding) => !probes.value.some((probe) => sameProbe(probe, binding))) ?? []),
]);

function sameProbe(left: Binding, right: Binding) {
  return left.service === right.service && left.instance === right.instance;
}

function isBound(probe: Binding) {
  return project.value?.probes.some((binding) => sameProbe(binding, probe)) ?? false;
}

function parseSnapshot(snapshot: string) {
  // 对象和数组可按字段展开；旧版类名占位符仍按原文显示。
  const title = snapshot.split("\n")[0] || "测点快照";
  const index = snapshot.indexOf(" = ");
  if (index < 0) return { title, text: snapshot };
  const value = snapshot.slice(index + 3).trim();
  if (!value.startsWith("{") && !value.startsWith("[")) return { title, text: snapshot };
  try {
    return { title, label: snapshot.slice(title.length + 1, index), data: JSON.parse(value) as unknown };
  } catch {
    return { title, text: snapshot };
  }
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

function chooseProject() {
  return run("正在选择项目", async () => {
    const selected = await api.request<Project | undefined>("project");
    if (!selected) return;
    project.value = selected;
    messages.value = [];
    proposal.value = undefined;
  });
}

function refreshProbes() {
  return run("正在刷新探针", async () => {
    probes.value = await api.request<Probe[]>("probes");
  });
}

function toggleBinding(probe: Binding) {
  return run("正在更新绑定", async () => {
    project.value = await api.request<Project>(isBound(probe) ? "unbind" : "bind", {
      service: probe.service, instance: probe.instance,
    });
    proposal.value = undefined;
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

function loadTraces() {
  return run("正在加载链路", async () => {
    traceIds.value = await api.request<string[]>("traces");
    if (traceId.value && !traceIds.value.includes(traceId.value)) {
      traceId.value = "";
      snapshots.value = [];
      inspected.value = false;
    } else if (traceId.value) {
      snapshots.value = await api.request<string[]>("snapshots", traceId.value);
    }
  });
}

function loadSnapshots(event: Event) {
  const id = (event.target as HTMLSelectElement).value;
  return run("正在读取快照", async () => {
    traceId.value = id;
    snapshots.value = [];
    inspected.value = false;
    if (id) {
      snapshots.value = await api.request<string[]>("snapshots", id);
      inspected.value = true;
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
    await api.request("status");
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
        <h2>项目</h2>
        <div v-if="project" class="project-label">
          <strong>{{ projectName }}</strong>
          <span :title="project.path">{{ project.path }}</span>
        </div>
        <p v-else class="muted">选择 Java 源码目录以定位测点。</p>
        <button class="outline wide" :disabled="!ready || !!busy" @click="chooseProject">{{ project ? '切换目录' : '选择项目目录' }}</button>
      </section>
      <section class="probe-section">
        <div class="section-header"><h2>探针</h2><button class="plain" :disabled="!ready || !!busy" @click="refreshProbes">刷新</button></div>
        <p class="muted">{{ online }} 个在线 · {{ project?.probes.length ?? 0 }} 个已绑定</p>
        <p v-if="!displayedProbes.length" class="empty-small">暂无探针</p>
        <ul class="probes">
          <li v-for="probe in displayedProbes" :key="JSON.stringify([probe.service, probe.instance])">
            <div class="probe-main">
              <span :class="['dot', { live: 'status' in probe && probe.status === 'online' }]" aria-hidden="true"></span>
              <strong>{{ probe.service }}</strong>
              <span class="probe-status">{{ 'status' in probe ? (probe.status === 'online' ? '在线' : '离线') : '未知' }}</span>
            </div>
            <small :title="probe.instance">{{ probe.instance }}</small>
            <button class="plain bind" :class="{ bound: isBound(probe) }" :disabled="!project || !!busy" @click="toggleBinding(probe)">
              {{ isBound(probe) ? '已绑定 · 解绑' : '绑定到项目' }}
            </button>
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
          <p>描述业务行为和想查看的值，助手会从当前项目的 Java 源码里寻找测点。</p>
          <button class="outline" :disabled="!ready || !!busy" @click="prompt = '我想看保存任务后生成的 ID，帮我找一个合适的测点。'">查找保存任务的测点</button>
        </div>
        <article v-for="(message, index) in messages" :key="index" :class="['message', message.role]">
          <span v-if="message.role !== 'notice'" class="speaker">{{ message.role === 'user' ? '你' : '探针助手' }}</span>
          <div>{{ message.body || '思考中…' }}</div>
          <div v-if="proposal && index === proposalMessageIndex" class="actions message-actions" aria-label="测点发布确认">
            <button class="primary" :disabled="!!busy" @click="decide(true)">确认发布</button>
            <button class="outline" :disabled="!!busy" @click="decide(false)">取消发布</button>
          </div>
        </article>
      </div>
      <form class="composer" @submit.prevent="send">
        <textarea v-model="prompt" aria-label="对话消息" placeholder="描述你想观察的业务行为…" maxlength="16000" rows="2"></textarea>
        <button class="primary" :disabled="!ready || !!busy || !prompt.trim()" type="submit">发送</button>
      </form>
    </section>

    <aside class="inspector" aria-label="测点与快照">
      <section>
        <div class="section-header"><h2>测点方案</h2><span v-if="proposal" class="pending">待确认</span></div>
        <p v-if="!proposal" class="empty-small">生成方案后，可在这里核对源码位置和采集字段。</p>
        <template v-else>
          <dl>
            <dt>服务 / 测点</dt><dd>{{ proposal.service }} / {{ proposal.id }}</dd>
            <dt>类与方法</dt><dd>{{ proposal.class }}#{{ proposal.method }}</dd>
            <dt>源码</dt><dd>{{ proposal.path }}{{ proposal.line ? ':' + proposal.line : '' }}</dd>
            <dt>采集值</dt><dd>{{ proposal.argument !== undefined ? '参数索引 ' + proposal.argument + (proposal.field ? ' · ' + proposal.field : '') : proposal.variable }}</dd>
          </dl>
          <p class="muted">同名服务的实例共享此规则。</p>
        </template>
      </section>
      <section>
        <div class="section-header"><h2>链路快照</h2><button class="plain" :disabled="!ready || !!busy" @click="loadTraces">加载链路</button></div>
        <select aria-label="选择链路" :value="traceId" :disabled="!traceIds.length || !!busy" @change="loadSnapshots">
          <option value="">{{ traceIds.length ? '选择 Trace ID' : '暂无可选链路' }}</option>
          <option v-for="id in traceIds" :key="id" :value="id">{{ id }}</option>
        </select>
        <p v-if="inspected && !snapshots.length" class="empty-small">这条链路没有上报测点快照。</p>
        <details v-for="(snapshot, index) in formattedSnapshots" :key="index">
          <summary>{{ snapshot.title }}</summary>
          <pre v-if="'text' in snapshot">{{ snapshot.text }}</pre>
          <JsonValue v-else :label="snapshot.label" :value="snapshot.data" expanded />
        </details>
      </section>
    </aside>
  </main>
</template>
