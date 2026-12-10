import { defineTool } from "@earendil-works/pi-coding-agent";
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  createMcpToolName,
  limitMcpContent,
  normalizeMcpInputSchema,
  toMcpModelContent,
} from "@earendil-works/pi-mcp";

export type McpServers = Record<string, { url: string; headers?: Record<string, string> } | { command: string; args?: string[] }>;

export async function discoverMcpTools(servers: McpServers) {
  const clients = new Map<string, McpClient>();
  const dispose = async () => {
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
    clients.clear();
  };

  try {
    const groups = await Promise.allSettled(Object.entries(servers).map(async ([name, server]) => {
      const client = new McpClient({ name: "ai-probe-engine-gui", version: "1.0.0", requestTimeoutMs: 15_000 });
      clients.set(name, client);
      try {
        const transport = "url" in server
          ? new StreamableHttpTransport({
              url: server.url,
              headers: server.headers,
              fetch: server.headers && ((input, init) => fetch(input, { ...init, redirect: "error" })),
            })
          : new StdioTransport({ command: server.command, args: server.args });
        await client.connect(transport);
        return { name, client, tools: await client.listTools() };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`MCP Server「${name}」工具发现失败。 ${message}`, { cause: error });
      }
    }));

    const names = new Set<string>();
    const tools = groups.flatMap((group) => {
      if (group.status === "rejected") throw group.reason;
      const { name, client, tools } = group.value;
      return tools.map((tool) => {
        const toolName = createMcpToolName(name, tool.name, (candidate) => names.has(candidate));
        names.add(toolName);
        return defineTool({
          name: toolName,
          label: `${name} · ${tool.name}`,
          description: `MCP ${name} / ${tool.name}。 ${tool.description ?? ""}`,
          parameters: normalizeMcpInputSchema(tool.inputSchema),
          async execute(_toolCallId, args, signal) {
            const result = await client.callTool(tool.name, args as Record<string, unknown>, { signal, timeoutMs: 60_000 });
            // 工具结果沿用 Pi 的 MCP 内容转换和长度限制。
            const output = await toMcpModelContent(name, result);
            if (result.isError) {
              const message = output.find((item) => item.type === "text")?.text;
              throw new Error(message || `MCP 工具 ${tool.name} 执行失败。`);
            }
            const { content } = await limitMcpContent(output);
            return { content, details: undefined };
          },
        });
      });
    });
    // 保持会话连接，让后续工具调用可使用服务端的会话状态。
    return { tools, dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
