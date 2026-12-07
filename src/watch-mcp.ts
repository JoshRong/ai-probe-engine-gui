interface WatchTarget {
  service: string;
  id: string;
  class: string;
  method: string;
}

export type WatchRule = WatchTarget & (
  { line: number; variable: string } |
  { argument: number; field?: string }
);

export type WatchRemoval = { service: string; id?: string };

export function createWatchPublisher(endpoint: string, token?: string) {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("PROBE_ENGINE_MCP_URL 必须是无内嵌凭据的 HTTP(S) 地址。");
  }

  return async (watch: WatchRule | WatchRemoval): Promise<string> => {
    if (!token?.trim()) throw new Error("请在 .env 设置 PROBE_ENGINE_MCP_TOKEN。");
    const signal = AbortSignal.timeout(10_000);
    let id = 0;
    const send = async (method: string, params: object, notification = false) => {
      const requestId = notification ? undefined : ++id;
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(method !== "initialize" && { "MCP-Protocol-Version": "2025-11-25" }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`测点 MCP 请求失败（HTTP ${response.status}）。`);
      }
      if (notification) {
        await response.body?.cancel();
        return undefined;
      }
      const reply = await response.json() as {
        jsonrpc?: string;
        id?: number;
        result?: { protocolVersion?: string; isError?: boolean; content?: { type: string; text: string }[] };
        error?: { message?: string };
      };
      if (reply.jsonrpc !== "2.0" || reply.id !== requestId) throw new Error("测点 MCP 响应格式无效。");
      if (reply.error || !reply.result) throw new Error(reply.error?.message || "测点 MCP 缺少工具结果。");
      return reply.result;
    };

    // 与引擎完成 MCP 握手后才发送显式的测点写入请求。
    const initialized = await send("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "ai-probe-engine-gui", version: "1.0.0" },
    });
    if (initialized?.protocolVersion !== "2025-11-25") throw new Error("引擎 MCP 协议版本不受支持。");
    await send("notifications/initialized", {}, true);
    const name = "argument" in watch ? "set_argument_watch" : "line" in watch
      ? "set_line_watch" : watch.id ? "delete_watch" : "clear_watches";
    const result = await send("tools/call", { name, arguments: watch });
    const message = result?.content?.find((item) => item.type === "text")?.text;
    if (result?.isError || !message) throw new Error(message || "引擎未返回测点发布结果。");
    return message;
  };
}
