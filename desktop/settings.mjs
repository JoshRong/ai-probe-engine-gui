import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { safeStorage } from "electron";

function readCredential(encrypted, fallback) {
  if (!encrypted) return { value: fallback?.trim(), unreadable: false };
  try {
    return { value: safeStorage.decryptString(Buffer.from(encrypted, "base64")), unreadable: false };
  } catch {
    // 旧凭据可能无法被当前系统账户解密。保留原密文，允许在设置中重新录入。
    return { value: fallback?.trim(), unreadable: true };
  }
}

function parseMcpServers(source) {
  let servers;
  try {
    servers = JSON.parse(source.trim() || "{}");
  } catch {
    throw new Error("MCP Server 配置必须是有效的 JSON。");
  }
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error("MCP Server 配置应为以服务名称为键的 JSON 对象。");
  }
  // 只允许明确支持的配置字段，避免拼错字段后静默忽略。
  for (const [name, server] of Object.entries(servers)) {
    if (!name.trim() || !server || typeof server !== "object" || Array.isArray(server)) {
      throw new Error("每个 MCP Server 都需要名称和连接配置。");
    }
    const keys = Object.keys(server);
    if (keys.length === 1 && typeof server.url === "string") {
      const url = URL.parse(server.url);
      if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.hash) continue;
    }
    if (keys.every((key) => key === "command" || key === "args") &&
      typeof server.command === "string" && server.command.trim() &&
      (server.args === undefined || (Array.isArray(server.args) && server.args.every((arg) => typeof arg === "string")))) {
      continue;
    }
    throw new Error(`MCP Server「${name}」需要有效的 HTTP(S) url，或 stdio command 和可选的 args 字符串数组。`);
  }
  return servers;
}

export function createDesktopSettings(directory) {
  const file = join(directory, "model-settings.json");

  async function load() {
    try {
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw error;
    }
  }

  function resolve(settings, provider = settings.provider || process.env.PI_PROVIDER?.trim() || "openai") {
    const encrypted = settings.keys?.[provider];
    const envKey = provider === "deepseek" ? process.env.DEEPSEEK_API_KEY : process.env.OPENAI_API_KEY;
    const envProvider = process.env.PI_PROVIDER?.trim() || "openai";
    const apiKey = readCredential(encrypted, envKey);
    const mcpToken = readCredential(settings.mcpToken, process.env.PROBE_ENGINE_MCP_TOKEN);
    return {
      provider,
      modelId: (settings.provider === provider ? settings.modelId
        : provider === envProvider ? process.env.PI_MODEL?.trim() : "") || "",
      statusUrl: settings.statusUrl || process.env.PROBE_ENGINE_STATUS_URL,
      apiKey: apiKey.value,
      mcpToken: mcpToken.value,
      unreadableApiKey: apiKey.unreadable,
      unreadableMcpToken: mcpToken.unreadable,
      mcpServers: settings.mcpServers ?? {},
    };
  }

  return {
    async current() {
      const config = resolve(await load());
      if (config.unreadableApiKey && !config.apiKey) {
        throw new Error("已保存的 API Key 无法解密，请在设置中重新输入。");
      }
      return config;
    },
    async describe(provider) {
      const { apiKey, mcpToken, ...settings } = resolve(await load(), provider);
      return { ...settings, hasApiKey: Boolean(apiKey), hasMcpToken: Boolean(mcpToken) };
    },
    async prepare(input) {
      const { provider, modelId, apiKey, statusUrl, mcpToken = "", mcpServersJson } = input ?? {};
      if (provider !== "openai" && provider !== "deepseek") throw new Error("请选择模型厂商。");
      if (![modelId, apiKey, statusUrl, mcpToken].every((value) => typeof value === "string" && value.length <= 4096)) {
        throw new Error("模型设置格式无效。");
      }
      const previous = await load();
      if (mcpServersJson !== undefined && (typeof mcpServersJson !== "string" || mcpServersJson.length > 65536)) {
        throw new Error("MCP Server 配置格式无效或过长。");
      }
      const settings = { provider, modelId: modelId.trim(), statusUrl: statusUrl.trim(),
        keys: { ...previous.keys }, mcpToken: previous.mcpToken,
        mcpServers: mcpServersJson === undefined ? previous.mcpServers : parseMcpServers(mcpServersJson) };
      if (settings.statusUrl) {
        const parsed = URL.parse(settings.statusUrl);
        if (!parsed || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
          throw new Error("引擎地址必须是有效且不含内嵌凭据的 HTTP(S) 地址。");
        }
      }
      if (apiKey.trim() || mcpToken.trim()) {
        // 只保存系统加密后的密钥，设置查询也不返回密钥原文。
        if (!safeStorage.isEncryptionAvailable()) throw new Error("当前系统无法加密保存密钥。");
        if (apiKey.trim()) settings.keys[provider] = safeStorage.encryptString(apiKey.trim()).toString("base64");
        if (mcpToken.trim()) settings.mcpToken = safeStorage.encryptString(mcpToken.trim()).toString("base64");
      }
      const config = resolve(settings);
      if (config.unreadableApiKey && !config.apiKey) {
        throw new Error("已保存的 API Key 无法解密，请在设置中重新输入。");
      }
      return { settings, config };
    },
    async save(settings) {
      await mkdir(dirname(file), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(settings, null, 2), { flag: "wx", mode: 0o600 });
        await rename(temporary, file);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
