#!/usr/bin/env node
// Idempotent notifications through `openclaw message send` (no LLM involved).
//
// Producers drop JSON files into an outbox folder; `flush` sends each one at
// most once. A receipt file is written only after OpenClaw confirms a
// messageId, so a failed send stays in the outbox and is retried next tick,
// and a sent one is never re-sent, even if the process dies afterwards.
//
//   Outbox item (outbox/<key>.json):
//     { "key": "report-123", "target": "-1001234567890", "text": "...",
//       "channel": "telegram", "account": "default", "silent": true, "threadId": null }
//   Messages are sent silently (no notification sound) unless --loud / "silent": false.
//
// Usage:
//   node notify.mjs enqueue --outbox <dir> --key <k> --target <chat> (--text <t> | --text-file <f>) [--loud]
//   node notify.mjs flush   --outbox <dir> [--max N]
//   node notify.mjs send    --outbox <dir> --key <k> --target <chat> (--text <t> | --text-file <f>)   (enqueue + flush one)
//
// Env: OPENCLAW_BIN (default: `openclaw` on PATH), NOTIFY_DRY_RUN=1 (print, do not send).

import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, rename, rmdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const KEY = /^[A-Za-z0-9._-]{1,120}$/;
const LOCK_STALE_MS = 10 * 60_000;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command, loud: false };
  for (let i = 0; i < rest.length; i += 1) {
    const key = rest[i];
    const next = () => {
      if (rest[i + 1] === undefined) throw new Error(`${key} needs a value`);
      i += 1;
      return rest[i];
    };
    if (key === "--outbox") args.outbox = next();
    else if (key === "--key") args.key = next();
    else if (key === "--target") args.target = next();
    else if (key === "--text") args.text = next();
    else if (key === "--text-file") args.textFile = next();
    else if (key === "--channel") args.channel = next();
    else if (key === "--account") args.account = next();
    else if (key === "--thread-id") args.threadId = next();
    else if (key === "--max") args.max = Number(next());
    else if (key === "--loud") args.loud = true;
    else throw new Error(`unknown argument ${key}`);
  }
  return args;
}

async function exists(file) {
  return stat(file).then(() => true, () => false);
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
}

export async function enqueue(outbox, item) {
  if (!KEY.test(item.key ?? "")) throw new Error(`key must match ${KEY}`);
  if (!item.target || !item.text) throw new Error("target and text are required");
  const file = path.join(outbox, `${item.key}.json`);
  const receipt = path.join(outbox, "sent", `${item.key}.receipt.json`);
  if ((await exists(file)) || (await exists(receipt))) return { queued: false, reason: "duplicate key" };
  await writeJsonAtomic(file, { channel: "telegram", silent: true, ...item, queued_at: new Date().toISOString() });
  return { queued: true, file };
}

/** Sends through OpenClaw and returns the Telegram messageId, or throws. */
export function sendViaOpenClaw(item, { bin = process.env.OPENCLAW_BIN || "openclaw", dryRun = process.env.NOTIFY_DRY_RUN === "1" } = {}) {
  const args = ["message", "send", "--channel", item.channel || "telegram", "--target", String(item.target), "--message", item.text, "--json"];
  if (item.account) args.push("--account", item.account);
  if (item.silent !== false) args.push("--silent");
  if (item.threadId) args.push("--thread-id", String(item.threadId));
  if (dryRun) {
    console.error(`[dry-run] ${bin} ${args.map((a) => JSON.stringify(a)).join(" ")}`);
    return `dry-run-${Date.now()}`;
  }
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: 60_000 });
  if (result.error || result.status !== 0) {
    throw new Error(`openclaw message send failed (status ${result.status}): ${String(result.stderr || result.error?.message || "").slice(0, 500)}`);
  }
  const out = String(result.stdout || "");
  let parsed = null;
  try {
    parsed = JSON.parse(out.slice(out.indexOf("{")));
  } catch {
    // fall through
  }
  const messageId = parsed?.messageId ?? parsed?.payload?.messageId ?? parsed?.result?.messageId ?? null;
  if (!messageId) throw new Error(`no messageId in openclaw output: ${out.slice(0, 300)}`);
  return String(messageId);
}

async function withLock(dir, fn) {
  const lock = path.join(dir, ".flush.lock");
  await mkdir(dir, { recursive: true });
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    const info = await stat(lock).catch(() => null);
    if (info && Date.now() - info.mtimeMs < LOCK_STALE_MS) return { skipped: "locked" };
    await rmdir(lock).catch(() => {});
    await mkdir(lock);
  }
  try {
    return await fn();
  } finally {
    await rmdir(lock).catch(() => {});
  }
}

export async function flush(outbox, { max = Infinity, send = sendViaOpenClaw } = {}) {
  return withLock(outbox, async () => {
    const names = (await readdir(outbox).catch(() => [])).filter((n) => n.endsWith(".json") && !n.includes(".tmp-")).sort();
    const summary = { pending: names.length, sent: 0, already_sent: 0, failed: 0, errors: [] };
    for (const name of names) {
      if (summary.sent >= max) break;
      const file = path.join(outbox, name);
      const key = name.slice(0, -".json".length);
      const receipt = path.join(outbox, "sent", `${key}.receipt.json`);
      if (await exists(receipt)) {
        // Sent earlier but the outbox file was not moved (crash): just tidy up.
        await mkdir(path.join(outbox, "sent"), { recursive: true });
        await rename(file, path.join(outbox, "sent", name)).catch(() => {});
        summary.already_sent += 1;
        continue;
      }
      try {
        const item = JSON.parse(await readFile(file, "utf8"));
        const messageId = send(item);
        await writeJsonAtomic(receipt, { key, target: item.target, message_id: messageId, sent_at: new Date().toISOString() });
        await rename(file, path.join(outbox, "sent", name));
        summary.sent += 1;
      } catch (error) {
        summary.failed += 1;
        summary.errors.push({ key, error: String(error?.message ?? error).slice(0, 300) });
      }
    }
    return summary;
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!["enqueue", "flush", "send"].includes(args.command) || !args.outbox) {
    console.log("usage: notify.mjs enqueue|flush|send --outbox <dir> [--key k --target chat --text t | --text-file f] [--loud] [--max N]");
    process.exit(2);
  }
  if (args.command !== "flush") {
    const text = args.textFile ? await readFile(args.textFile, "utf8") : args.text;
    const queued = await enqueue(args.outbox, {
      key: args.key,
      target: args.target,
      text,
      channel: args.channel,
      account: args.account,
      threadId: args.threadId,
      silent: !args.loud,
    });
    if (args.command === "enqueue") {
      console.log(JSON.stringify(queued));
      return;
    }
  }
  const result = await flush(args.outbox, { max: Number.isFinite(args.max) ? args.max : Infinity });
  console.log(JSON.stringify({ at: new Date().toISOString(), step: "notify", ...result }));
  if (result.failed > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
