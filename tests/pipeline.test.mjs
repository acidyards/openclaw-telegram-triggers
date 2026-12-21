// End-to-end check without Telegram: plugin handler -> inbox -> consumer -> queue -> outbox -> flush.
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHandler, resolveConfig } from "../plugin/src/core.js";
import { consume } from "../skills/telegram-signal-pipeline/scripts/inbox_consumer.mjs";
import { enqueue, flush } from "../skills/telegram-signal-pipeline/scripts/notify.mjs";

const CHAT = "-1001111111111";
const event = (text, messageId, timestamp = Date.now()) => [
  { content: text, channel: "telegram", sessionKey: `agent:main:telegram:group:${CHAT}`, senderId: CHAT, timestamp, messageId },
  { channelId: "telegram", conversationId: `telegram:${CHAT}` },
];

test("signal flows from hook to a single sent report", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pipe-"));
  const inbox = path.join(ws, "inbox");
  const queueFile = path.join(ws, "queue.json");
  const outbox = path.join(ws, "outbox");
  const handler = createHandler(resolveConfig({ inboxes: [{ id: "s", chatIds: [CHAT], match: "#signal", dir: inbox }] }, { workspaceDir: ws }));

  assert.deepEqual(await handler(...event("#signal BUY X", "1")), { handled: true });
  assert.deepEqual(await handler(...event("#signal BUY X", "1")), { handled: true }); // Telegram redelivery
  assert.deepEqual(await handler(...event("#signal SELL Y", "2")), { handled: true });
  assert.deepEqual(await handler(...event("#signal old", "3", Date.now() - 60 * 60_000)), { handled: true });
  assert.equal(await handler(...event("chat noise", "4")), undefined);

  const parse = (env) => {
    const m = env.message.text.match(/#signal (BUY|SELL) (\w+)/);
    if (!m) throw new Error("unparseable");
    return { side: m[1], symbol: m[2] };
  };
  const r1 = await consume({ inbox, queue: queueFile, transform: parse, maxAgeMinutes: 5 });
  assert.equal(r1.added, 2);
  assert.equal(r1.stale, 1);
  assert.equal((await readdir(path.join(inbox, "processed"))).length, 3);

  // A crash before archiving leaves a file behind: the next run must not queue it again.
  const leftover = (await readdir(path.join(inbox, "processed")))[0];
  await writeFile(path.join(inbox, leftover), await readFile(path.join(inbox, "processed", leftover)));
  const r2 = await consume({ inbox, queue: queueFile, transform: parse, maxAgeMinutes: 5 });
  assert.equal(r2.added, 0);

  const queue = JSON.parse(await readFile(queueFile, "utf8"));
  assert.deepEqual(queue.tasks.map((t) => `${t.side} ${t.symbol}`).sort(), ["BUY X", "SELL Y"]);

  const sent = [];
  for (const task of queue.tasks) {
    await enqueue(outbox, { key: `report-${task.id}`, target: "-1002222222222", text: `done ${task.symbol}` });
    await enqueue(outbox, { key: `report-${task.id}`, target: "-1002222222222", text: `done ${task.symbol}` }); // duplicate
  }
  let fail = true;
  const send = (item) => {
    if (fail) {
      fail = false;
      throw new Error("network down");
    }
    sent.push(item.text);
    return String(sent.length);
  };
  const f1 = await flush(outbox, { send });
  assert.equal(f1.failed, 1);
  assert.equal(f1.sent, 1);
  const f2 = await flush(outbox, { send });
  assert.equal(f2.sent, 1, "failed one is retried");
  const f3 = await flush(outbox, { send });
  assert.equal(f3.pending, 0);
  assert.equal(sent.length, 2, "each report sent exactly once");
  assert.equal((await readdir(path.join(outbox, "sent"))).filter((n) => n.endsWith(".receipt.json")).length, 2);
});

test("unparseable message is rejected with an error file", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pipe-"));
  const inbox = path.join(ws, "inbox");
  const handler = createHandler(resolveConfig({ inboxes: [{ id: "s", chatIds: [CHAT], dir: inbox }] }, { workspaceDir: ws }));
  await handler(...event("garbage", "9"));
  const r = await consume({ inbox, queue: path.join(ws, "q.json"), transform: () => { throw new Error("bad format"); } });
  assert.equal(r.rejected, 1);
  const files = await readdir(path.join(inbox, "rejected"));
  assert.equal(files.filter((f) => f.endsWith(".error.json")).length, 1);
});
