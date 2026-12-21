#!/usr/bin/env node
// Moves envelopes written by the telegram-triggers plugin into a durable JSON queue.
//
// Invariant: the queue is saved atomically FIRST, inbox files are moved to
// processed/ only AFTER that. A crash between the two steps leaves files in
// the inbox; the next run sees them as duplicates (same dedupe_key) and only
// archives them. Nothing is lost and nothing is queued twice.
//
// Usage:
//   node inbox_consumer.mjs --inbox <dir> --queue <file.json> [--transform <module.mjs>]
//                           [--max-age-minutes N] [--keep-done N] [--dry-run]
//
// --transform: optional ES module exporting `transform(envelope) => object | null`.
//   Return extra task fields (e.g. parsed signal), null to skip the message
//   (archived as "ignored"), or throw to reject it (moved to rejected/ with an
//   .error.json next to it).
// --max-age-minutes: messages older than this (by Telegram timestamp) are
//   archived as "stale" instead of queued. Useful after downtime.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${key} needs a value`);
      i += 1;
      return value;
    };
    if (key === "--inbox") args.inbox = next();
    else if (key === "--queue") args.queue = next();
    else if (key === "--transform") args.transform = next();
    else if (key === "--max-age-minutes") args.maxAgeMinutes = Number(next());
    else if (key === "--keep-done") args.keepDone = Number(next());
    else if (key === "--dry-run") args.dryRun = true;
    else if (key === "--help" || key === "-h") args.help = true;
    else throw new Error(`unknown argument ${key}`);
  }
  return args;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

async function writeJsonAtomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, file);
}

async function moveInto(dir, file) {
  await mkdir(dir, { recursive: true });
  const dest = path.join(dir, path.basename(file));
  try {
    await stat(dest);
    await unlink(file); // already archived by an earlier interrupted run
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await rename(file, dest);
  }
  return dest;
}

async function listEnvelopes(inbox) {
  let names;
  try {
    names = await readdir(inbox);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
    const file = path.join(inbox, name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile()) files.push({ file, mtimeMs: info.mtimeMs });
  }
  return files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.file.localeCompare(b.file)).map((f) => f.file);
}

export async function consume({ inbox, queue: queueFile, transform, maxAgeMinutes, keepDone, dryRun = false, now = Date.now }) {
  const queue = await readJson(queueFile, { version: 1, tasks: [] });
  if (!Array.isArray(queue.tasks)) throw new Error(`${queueFile}: "tasks" must be an array`);
  const known = new Set(queue.tasks.map((t) => t.dedupe_key));
  const files = await listEnvelopes(inbox);
  const processedDir = path.join(inbox, "processed");
  const rejectedDir = path.join(inbox, "rejected");
  const summary = { scanned: files.length, added: 0, duplicate: 0, stale: 0, ignored: 0, rejected: 0 };
  const toArchive = [];
  const rejected = [];

  for (const file of files) {
    try {
      const envelope = JSON.parse(await readFile(file, "utf8"));
      const text = envelope?.message?.text;
      if (typeof text !== "string" || text.length === 0) throw new Error("envelope has no message.text");
      const key = envelope.dedupe_key || createHash("sha256").update(`${envelope.chat_id}\n${envelope.message?.timestamp}\n${text}`).digest("hex");
      if (known.has(key)) {
        summary.duplicate += 1;
        toArchive.push(file);
        continue;
      }
      const ts = Number(envelope.message?.timestamp);
      if (Number.isFinite(maxAgeMinutes) && Number.isFinite(ts) && now() - ts > maxAgeMinutes * 60_000) {
        summary.stale += 1;
        toArchive.push(file);
        continue;
      }
      const extra = transform ? await transform(envelope) : {};
      if (extra === null) {
        summary.ignored += 1;
        toArchive.push(file);
        continue;
      }
      const at = new Date(now()).toISOString();
      queue.tasks.push({
        id: `task_${key.slice(0, 16)}`,
        dedupe_key: key,
        status: "pending",
        attempts: 0,
        created_at: at,
        updated_at: at,
        source: { inbox: envelope.inbox ?? null, file: path.basename(file), chat_id: envelope.chat_id ?? null, message_id: envelope.message_id ?? null },
        message: { text, timestamp: Number.isFinite(ts) ? ts : null, received_at: envelope.received_at ?? null },
        ...(extra && typeof extra === "object" ? extra : {}),
      });
      known.add(key);
      summary.added += 1;
      toArchive.push(file);
    } catch (error) {
      summary.rejected += 1;
      rejected.push({ file, error: String(error?.stack ?? error) });
    }
  }

  if (Number.isFinite(keepDone) && keepDone >= 0) {
    // Optional trim: keep pending/active tasks plus the newest N finished ones.
    const finished = queue.tasks.filter((t) => t.status === "done" || t.status === "failed");
    const drop = new Set(finished.slice(0, Math.max(0, finished.length - keepDone)));
    queue.tasks = queue.tasks.filter((t) => !drop.has(t));
  }

  if (dryRun) return { ...summary, dry_run: true, pending: queue.tasks.filter((t) => t.status === "pending").length };

  if (summary.added > 0 || Number.isFinite(keepDone)) {
    queue.updated_at = new Date(now()).toISOString();
    await writeJsonAtomic(queueFile, queue); // 1. save queue
  }
  for (const file of toArchive) await moveInto(processedDir, file); // 2. then archive
  for (const { file, error } of rejected) {
    const dest = await moveInto(rejectedDir, file);
    await writeFile(`${dest}.error.json`, `${JSON.stringify({ rejected_at: new Date(now()).toISOString(), error }, null, 2)}\n`);
  }
  return { ...summary, pending: queue.tasks.filter((t) => t.status === "pending").length };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.inbox || !args.queue) {
    console.log("usage: inbox_consumer.mjs --inbox <dir> --queue <file.json> [--transform <module.mjs>] [--max-age-minutes N] [--keep-done N] [--dry-run]");
    process.exit(args.help ? 0 : 2);
  }
  let transform;
  if (args.transform) {
    const mod = await import(pathToFileURL(path.resolve(args.transform)).href);
    transform = mod.transform ?? mod.default;
    if (typeof transform !== "function") throw new Error(`${args.transform} must export transform(envelope)`);
  }
  const result = await consume({ ...args, transform });
  // One summary line per run keeps logs small even when many messages are skipped.
  console.log(JSON.stringify({ at: new Date().toISOString(), step: "inbox_consumer", ...result }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error?.stack ?? String(error));
    process.exit(1);
  });
}
