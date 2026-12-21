// Core logic of the telegram-triggers plugin.
// Kept free of OpenClaw imports so it can be unit-tested with plain `node --test`.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, link, mkdir, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const PLUGIN_ID = "telegram-triggers";
export const ENVELOPE_SCHEMA_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 10_000;
const COMMAND_NAME = /^[a-z0-9_]{1,32}$/;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

/**
 * Normalizes and validates the plugin config. Invalid rules are dropped with a
 * warning instead of failing the whole plugin, so one typo does not silently
 * send every message to the model.
 */
export function resolveConfig(raw, { workspaceDir, homeDir = os.homedir(), warn = () => {} } = {}) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  // "~/x" is expanded to the home dir; other relative paths are relative to the workspace.
  const resolve = (p) => {
    if (typeof p !== "string" || p.trim() === "") return null;
    const trimmed = p.trim();
    const expanded = trimmed === "~" ? homeDir : trimmed.startsWith("~/") ? path.join(homeDir, trimmed.slice(2)) : trimmed;
    return path.isAbsolute(expanded) ? expanded : path.resolve(workspaceDir ?? process.cwd(), expanded);
  };

  const stateDir = resolve(cfg.stateDir) ?? path.resolve(workspaceDir ?? process.cwd(), "state", PLUGIN_ID);
  const auditLog = resolve(cfg.auditLog) ?? path.join(stateDir, "events.jsonl");
  const channel = typeof cfg.channel === "string" && cfg.channel ? cfg.channel.toLowerCase() : "telegram";

  const inboxes = [];
  for (const [index, rule] of (Array.isArray(cfg.inboxes) ? cfg.inboxes : []).entries()) {
    const id = typeof rule?.id === "string" && rule.id ? rule.id : `inbox${index + 1}`;
    const chatIds = toIdList(rule?.chatIds);
    if (chatIds.length === 0) {
      warn(`inbox "${id}": chatIds is empty, rule skipped`);
      continue;
    }
    let match = null;
    if (typeof rule?.match === "string" && rule.match) {
      try {
        match = new RegExp(rule.match, typeof rule.matchFlags === "string" ? rule.matchFlags : "");
      } catch (error) {
        warn(`inbox "${id}": invalid match regex (${error.message}), rule skipped`);
        continue;
      }
    }
    inboxes.push({
      id,
      chatIds,
      match,
      dir: resolve(rule?.dir) ?? path.join(stateDir, "inbox", id),
      onWriteError: rule?.onWriteError === "passthrough" ? "passthrough" : "drop",
    });
  }

  const commands = [];
  const seen = new Set();
  for (const command of Array.isArray(cfg.commands) ? cfg.commands : []) {
    const name = typeof command?.name === "string" ? command.name.replace(/^\//, "").toLowerCase() : "";
    if (!COMMAND_NAME.test(name)) {
      warn(`command "${command?.name}": name must match ${COMMAND_NAME}, skipped`);
      continue;
    }
    if (seen.has(name)) {
      warn(`command "/${name}": duplicate name, skipped`);
      continue;
    }
    const chatIds = toIdList(command?.chatIds);
    const argv = Array.isArray(command?.argv) ? command.argv.filter((a) => typeof a === "string") : [];
    if (chatIds.length === 0 || argv.length === 0) {
      warn(`command "/${name}": chatIds and argv are required, skipped`);
      continue;
    }
    seen.add(name);
    commands.push({
      name,
      chatIds,
      allowSenders: toIdList(command?.allowSenders),
      allowChannelPosts: command?.allowChannelPosts === true,
      argv,
      cwd: resolve(command?.cwd) ?? workspaceDir ?? process.cwd(),
      env: command?.env && typeof command.env === "object" ? stringRecord(command.env) : {},
      senderArg: typeof command?.senderArg === "string" && command.senderArg ? command.senderArg : null,
      debounceMs: Number.isFinite(command?.debounceMs) && command.debounceMs >= 0 ? command.debounceMs : DEFAULT_DEBOUNCE_MS,
      reply: typeof command?.reply === "string" && command.reply ? command.reply : null,
      deniedReply: typeof command?.deniedReply === "string" && command.deniedReply ? command.deniedReply : null,
    });
  }

  return { channel, stateDir, auditLog, inboxes, commands };
}

function toIdList(value) {
  const list = Array.isArray(value) ? value : value == null ? [] : [value];
  return list.map((v) => String(v).trim()).filter(Boolean);
}

function stringRecord(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (typeof v === "string") out[k] = v;
  return out;
}

// ---------------------------------------------------------------------------
// Message helpers
// ---------------------------------------------------------------------------

export function messageText(event) {
  for (const v of [event?.content, event?.body, event?.bodyForAgent, event?.transcript]) {
    if (typeof v === "string" && v.trim().length > 0) return v;
  }
  return "";
}

/** Strings that may carry the chat id. OpenClaw puts it in sessionKey / conversationId. */
function chatCandidates(event, ctx) {
  return [event?.sessionKey, ctx?.sessionKey, event?.conversationId, ctx?.conversationId]
    .filter((v) => typeof v === "string" || typeof v === "number")
    .map(String);
}

/** True if `chatId` appears as a whole `:`-separated segment of any candidate. */
export function findChat(event, ctx, chatIds) {
  const candidates = chatCandidates(event, ctx);
  for (const chatId of chatIds) {
    for (const value of candidates) {
      if (value === chatId || value.split(":").includes(chatId)) return chatId;
    }
  }
  return null;
}

/**
 * Returns { senderId, isChannelPost }. Posts in a Telegram *channel* have no
 * `from`; OpenClaw then reports the channel itself as the sender. Only channel
 * admins can post there, which is why such posts can be trusted when
 * `allowChannelPosts` is on.
 */
export function resolveSender(event, ctx, chatId) {
  const raw = String(event?.senderId ?? ctx?.senderId ?? "");
  if (!raw) return { senderId: null, isChannelPost: false };
  if (raw === chatId || raw.split(":").includes(chatId)) return { senderId: chatId, isChannelPost: true };
  const m = raw.match(/(?:^|:)(-?\d{3,})$/);
  return { senderId: m ? m[1] : null, isChannelPost: false };
}

export function parseCommand(text) {
  // Exact command only: "/name" or "/name@bot". Arguments are refused on purpose,
  // message text never reaches the spawned process.
  const m = text.trim().match(/^\/([A-Za-z0-9_]{1,32})(?:@[A-Za-z0-9_]+)?$/);
  return m ? m[1].toLowerCase() : null;
}

export function dedupeKey(chatId, event, text) {
  const messageId = event?.messageId;
  const parts =
    messageId != null && String(messageId) !== ""
      ? ["mid", chatId, String(messageId)]
      : ["ts", chatId, String(Number.isFinite(Number(event?.timestamp)) ? Math.trunc(Number(event.timestamp)) : ""), text];
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

// ---------------------------------------------------------------------------
// Durable writes
// ---------------------------------------------------------------------------

/** Create `file` atomically. Returns created:false if it already exists (duplicate). */
export async function atomicCreateJson(file, payload) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
  try {
    await link(temporary, file);
    return { created: true, file };
  } catch (error) {
    if (error?.code === "EEXIST") return { created: false, file };
    throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function appendJsonl(file, entry) {
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // The audit log must never break message handling.
  }
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Builds the `before_dispatch` handler.
 * deps: { spawnCommand(command, args, cwd, env), now(), log }
 */
export function createHandler(config, deps = {}) {
  const now = deps.now ?? Date.now;
  const runCommand = deps.spawnCommand ?? spawnDetached;
  const log = deps.log ?? { info() {}, warn() {}, error() {} };
  const audit = (entry) => appendJsonl(config.auditLog, entry);
  const lastRun = new Map();

  async function handleCommand(event, ctx, text) {
    const name = parseCommand(text);
    if (!name) return null;
    const command = config.commands.find((c) => c.name === name);
    if (!command) return null;
    const chatId = findChat(event, ctx, command.chatIds);
    if (!chatId) return null;

    const { senderId, isChannelPost } = resolveSender(event, ctx, chatId);
    const allowed = isChannelPost ? command.allowChannelPosts : senderId != null && command.allowSenders.includes(senderId);
    if (!allowed) {
      await audit({ event: "COMMAND_DENIED", command: name, chat_id: chatId, sender_id: senderId, channel_post: isChannelPost });
      return command.deniedReply ? { handled: true, text: command.deniedReply } : { handled: true };
    }

    const key = `${name}:${chatId}:${senderId}`;
    const t = now();
    if (t - (lastRun.get(key) ?? -Infinity) < command.debounceMs) {
      await audit({ event: "COMMAND_DEBOUNCED", command: name, chat_id: chatId, sender_id: senderId });
      return { handled: true };
    }
    lastRun.set(key, t);

    const [executable, ...rest] = command.argv;
    const args = [...rest];
    if (command.senderArg) args.push(command.senderArg, isChannelPost ? "channel" : senderId);
    await audit({ event: "COMMAND_ACCEPTED", command: name, chat_id: chatId, sender_id: senderId, channel_post: isChannelPost });
    try {
      runCommand(executable === "$NODE" ? process.execPath : executable, args, command.cwd, command.env, (error) => {
        void audit({ event: "COMMAND_SPAWN_FAILED", command: name, error: String(error?.message ?? error) });
        log.error?.(`[${PLUGIN_ID}] /${name} failed to start: ${error?.message ?? error}`);
      });
    } catch (error) {
      await audit({ event: "COMMAND_SPAWN_FAILED", command: name, error: String(error?.message ?? error) });
    }
    return command.reply ? { handled: true, text: command.reply } : { handled: true };
  }

  async function handleInbox(event, ctx, text) {
    for (const rule of config.inboxes) {
      const chatId = findChat(event, ctx, rule.chatIds);
      if (!chatId) continue;
      const match = rule.match ? text.match(rule.match) : null;
      if (rule.match && !match) continue;

      const key = dedupeKey(chatId, event, text);
      const file = path.join(rule.dir, `${chatId.replace(/[^\w-]/g, "_")}--${key.slice(0, 32)}.json`);
      const timestamp = Number.isFinite(Number(event?.timestamp)) ? Math.trunc(Number(event.timestamp)) : now();
      const envelope = {
        schema_version: ENVELOPE_SCHEMA_VERSION,
        plugin: PLUGIN_ID,
        inbox: rule.id,
        received_at: new Date(now()).toISOString(),
        chat_id: chatId,
        message_id: event?.messageId ?? ctx?.messageId ?? null,
        sender_id: event?.senderId ?? ctx?.senderId ?? null,
        account_id: ctx?.accountId ?? null,
        routing: {
          channel: String(event?.channel ?? ctx?.channelId ?? ""),
          conversation_id: ctx?.conversationId ?? null,
          session_key: event?.sessionKey ?? ctx?.sessionKey ?? null,
          is_group: event?.isGroup ?? null,
        },
        message: { text, timestamp },
        match: match ? match[0] : null,
        dedupe_key: key,
      };
      try {
        const result = await atomicCreateJson(file, envelope);
        if (!result.created) await audit({ event: "INBOX_DUPLICATE", inbox: rule.id, chat_id: chatId, dedupe_key: key });
      } catch (error) {
        await audit({ event: "INBOX_WRITE_FAILED", inbox: rule.id, chat_id: chatId, dedupe_key: key, error: String(error?.message ?? error) });
        log.error?.(`[${PLUGIN_ID}] inbox "${rule.id}" write failed: ${error?.message ?? error}`);
        if (rule.onWriteError === "passthrough") return null;
      }
      return { handled: true };
    }
    return null;
  }

  return async function beforeDispatch(event, ctx) {
    const provider = String(event?.channel ?? ctx?.channelId ?? "").toLowerCase();
    if (provider !== config.channel) return undefined;
    const text = messageText(event);
    if (!text) return undefined;
    return (await handleCommand(event, ctx, text)) ?? (await handleInbox(event, ctx, text)) ?? undefined;
  };
}

function spawnDetached(executable, args, cwd, env, onError) {
  const child = spawn(executable, args, {
    cwd,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, ...env },
  });
  child.on("error", onError);
  child.unref();
}
