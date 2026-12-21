// OpenClaw plugin entry: claims matching Telegram messages in `before_dispatch`,
// before any model call, so they cost zero LLM tokens.
import os from "node:os";
import path from "node:path";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { PLUGIN_ID, createHandler, resolveConfig } from "./src/core.js";

function workspaceDirFrom(api) {
  const fromConfig = api?.config?.agents?.defaults?.workspace;
  const raw = process.env.OPENCLAW_WORKSPACE || (typeof fromConfig === "string" && fromConfig) || "~/.openclaw/workspace";
  return raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
}

export default definePluginEntry({
  id: PLUGIN_ID,
  name: "Telegram Triggers",
  description:
    "Claims Telegram messages before the model: stores matching posts in a durable file inbox and runs allowlisted slash commands. Zero LLM tokens per message.",
  register(api) {
    const config = resolveConfig(api.pluginConfig, {
      workspaceDir: workspaceDirFrom(api),
      warn: (message) => api.logger?.warn?.(`[${PLUGIN_ID}] ${message}`),
    });
    if (config.inboxes.length === 0 && config.commands.length === 0) {
      api.logger?.warn?.(`[${PLUGIN_ID}] no inboxes or commands configured; plugin is idle`);
      return;
    }
    api.logger?.info?.(
      `[${PLUGIN_ID}] ${config.inboxes.length} inbox rule(s), ${config.commands.length} command(s); audit log ${config.auditLog}`,
    );
    api.on("before_dispatch", createHandler(config, { log: api.logger }), { priority: 1000, timeoutMs: 5000 });
  },
});
