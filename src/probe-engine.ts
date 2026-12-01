import { defineTool } from "@earendil-works/pi-coding-agent";

interface ProbeEngineConfig {
  statusUrl: string;
  token?: string;
}

interface ProbeStatus {
  service: string;
  instance: string;
  status: "online" | "offline";
  lastSeenAt: string;
}

const localTime = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
  timeZoneName: "shortOffset",
});

export function createProbeStatusQuery({ statusUrl, token }: ProbeEngineConfig) {
  const url = new URL(statusUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("PROBE_ENGINE_PROBES_URL 必须是无内嵌凭据的 HTTP(S) 地址。");
  }

  // 终端命令与 Pi 工具共用查询，绑定时读取引擎的最新快照。
  return async (signal?: AbortSignal): Promise<ProbeStatus[]> => {
    const timeout = AbortSignal.timeout(15_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetch(url, {
        redirect: "manual",
        headers: { Accept: "application/x-ndjson", ...(token && { Authorization: `Bearer ${token}` }) },
        signal: requestSignal,
      });
      const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`探针状态端点请求失败（HTTP ${response.status}）。`);
      }
      if (contentType !== "application/x-ndjson") {
        await response.body?.cancel();
        throw new Error(
          `探针状态端点返回 HTTP ${response.status}，Content-Type 为 ${contentType || "缺失"}，预期 application/x-ndjson。请检查引擎版本及状态端点配置。`,
        );
      }
      if (!response.body) throw new Error("探针状态端点缺少响应流。");

      // 逐行解析 UTF-8 字节流，保留跨块的半行，并限制单次读取的总字节数。
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const probes: ProbeStatus[] = [];
      let pending = "";
      let bytes = 0;
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 2 * 1024 * 1024) throw new Error("探针快照超过 2 MiB。");
          const lines = (pending + decoder.decode(value, { stream: true })).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) probes.push(parseProbeStatus(line));
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      pending += decoder.decode();
      if (pending.trim()) probes.push(parseProbeStatus(pending));
      return probes;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (timeout.aborted) throw new Error("探针状态查询超时。");
      if (error instanceof TypeError) throw new Error("无法读取探针状态流。");
      throw error;
    }
  };
}

export function createListProbeStatusesTool(query: ReturnType<typeof createProbeStatusQuery>) {
  return defineTool({
    name: "list_probe_statuses",
    label: "查询所有探针状态",
    description: "返回引擎自启动以来观察到的全部探针及其在线状态和最近上报时间。",
    annotations: { readOnlyHint: true },
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params, signal) {
      const probes = await query(signal);
      // 保留原始时间用于程序处理，同时给终端回答提供已换算的本地时间。
      const displayProbes = probes.map(({ lastSeenAt, ...probe }) => {
        const timestamp = Date.parse(lastSeenAt);
        return { ...probe, lastSeenLocal: Number.isFinite(timestamp) ? localTime.format(timestamp) : lastSeenAt };
      });
      return {
        content: [{ type: "text", text: JSON.stringify({ total: probes.length, probes: displayProbes }) }],
        details: { total: probes.length, probes },
      };
    },
  });
}

function parseProbeStatus(line: string): ProbeStatus {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error("探针状态流包含无效的 JSON。");
  }
  if (
    !value || typeof value !== "object" ||
    !("service" in value) || typeof value.service !== "string" ||
    !("instance" in value) || typeof value.instance !== "string" ||
    !("status" in value) || (value.status !== "online" && value.status !== "offline") ||
    !("lastSeenAt" in value) || typeof value.lastSeenAt !== "string"
  ) {
    throw new Error("探针状态流包含格式无效的记录。");
  }
  const { service, instance, status, lastSeenAt } = value;
  return { service, instance, status, lastSeenAt };
}

export function createProbeEngineStatusTool({ statusUrl, token }: ProbeEngineConfig) {
  const url = new URL(statusUrl);

  // 查询地址和认证信息由启动配置提供，模型只能调用这个固定的健康端点。
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("PROBE_ENGINE_STATUS_URL 必须是无内嵌凭据的 HTTP(S) 地址。");
  }

  return defineTool({
    name: "get_probe_engine_health",
    label: "查询探针引擎健康状态",
    description: "查询已配置的探针引擎健康端点，返回对应的 HTTP 状态码。",
    annotations: { readOnlyHint: true },
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_toolCallId, _params, signal) {
      const timeout = AbortSignal.timeout(5_000);
      let response: Response;
      try {
        response = await fetch(url, {
          method: "GET",
          redirect: "manual",
          headers: token ? { Authorization: `Bearer ${token}` } : undefined,
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        throw new Error(timeout.aborted ? "引擎健康查询超时。" : "无法连接引擎健康端点。");
      }

      // 健康判断只使用状态码，响应正文不会进入模型上下文。
      await response.body?.cancel();
      const result = { healthy: response.ok, httpStatus: response.status };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
}
