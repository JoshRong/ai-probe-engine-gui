import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { safeStorage } from "electron";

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
    return {
      provider,
      modelId: (settings.provider === provider ? settings.modelId
        : provider === envProvider ? process.env.PI_MODEL?.trim() : "") || "",
      statusUrl: settings.statusUrl || process.env.PROBE_ENGINE_STATUS_URL,
      apiKey: encrypted ? safeStorage.decryptString(Buffer.from(encrypted, "base64")) : envKey?.trim(),
      mcpToken: settings.mcpToken ? safeStorage.decryptString(Buffer.from(settings.mcpToken, "base64"))
        : process.env.PROBE_ENGINE_MCP_TOKEN?.trim(),
    };
  }

  return {
    async current() {
      return resolve(await load());
    },
    async describe(provider) {
      const { apiKey, mcpToken, ...settings } = resolve(await load(), provider);
      return { ...settings, hasApiKey: Boolean(apiKey), hasMcpToken: Boolean(mcpToken) };
    },
    async prepare(input) {
      const { provider, modelId, apiKey, statusUrl, mcpToken = "" } = input ?? {};
      if (provider !== "openai" && provider !== "deepseek") throw new Error("请选择模型厂商。");
      if (![modelId, apiKey, statusUrl, mcpToken].every((value) => typeof value === "string" && value.length <= 4096)) {
        throw new Error("模型设置格式无效。");
      }
      const previous = await load();
      const settings = { provider, modelId: modelId.trim(), statusUrl: statusUrl.trim(),
        keys: { ...previous.keys }, mcpToken: previous.mcpToken };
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
      return { settings, config: resolve(settings) };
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
