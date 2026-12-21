import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createHandler, findChat, parseCommand, resolveConfig, resolveSender } from "../src/core.js";

const SIGNALS = "-1001111111111";
const REPORTS = "-1002222222222";
const ADMIN = "111111111";

async function setup(overrides = {}, deps = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tgt-"));
  const warnings = [];
  const config = resolveConfig(
    {
      inboxes: [{ id: "signals", chatIds: [SIGNALS], match: "https?://example\\.com/\\S+", matchFlags: "i" }],
      commands: [
        { name: "status", chatIds: [REPORTS], allowSenders: [ADMIN], argv: ["$NODE", "scripts/status.mjs", "--send"] },
        { name: "restart", chatIds: [REPORTS], allowSenders: [ADMIN], allowChannelPosts: true, argv: ["/bin/echo"], senderArg: "--by", reply: "ok" },
      ],
      ...overrides,
    },
    { workspaceDir: dir, warn: (m) => warnings.push(m) },
  );
  const spawned = [];
  let clock = 1_000_000;
  const handler = createHandler(config, {
    spawnCommand: (exe, args, cwd) => spawned.push({ exe, args, cwd }),
    now: () => clock,
    ...deps,
  });
  return { dir, config, handler, spawned, warnings, tick: (ms) => (clock += ms) };
}

const msg = (chat, text, extra = {}) => [
  { content: text, channel: "telegram", sessionKey: `agent:main:telegram:group:${chat}`, senderId: ADMIN, timestamp: 1700000000000, ...extra },
  { channelId: "telegram", conversationId: `telegram:${chat}`, accountId: "default" },
];

const readInbox = async (dir) => {
  const inbox = path.join(dir, "state", "telegram-triggers", "inbox", "signals");
  const files = (await readdir(inbox).catch(() => [])).filter((f) => f.endsWith(".json"));
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(path.join(inbox, f), "utf8"))));
};

test("helpers", () => {
  assert.equal(parseCommand("/status"), "status");
  assert.equal(parseCommand("/status@my_bot "), "status");
  assert.equal(parseCommand("/status now"), null, "arguments are refused");
  assert.equal(parseCommand("hello"), null);
  assert.equal(findChat({ sessionKey: `agent:main:telegram:group:${SIGNALS}` }, {}, [SIGNALS]), SIGNALS);
  assert.equal(findChat({ sessionKey: `agent:main:telegram:group:${SIGNALS}0` }, {}, [SIGNALS]), null, "no partial match");
  assert.deepEqual(resolveSender({ senderId: `telegram:${ADMIN}` }, {}, REPORTS), { senderId: ADMIN, isChannelPost: false });
  assert.deepEqual(resolveSender({ senderId: REPORTS }, {}, REPORTS), { senderId: REPORTS, isChannelPost: true });
});

test("matching signal is claimed and written once", async () => {
  const { dir, handler } = await setup();
  const [event, ctx] = msg(SIGNALS, "Goal soon! https://example.com/match/42");
  assert.deepEqual(await handler(event, ctx), { handled: true });
  assert.deepEqual(await handler(event, ctx), { handled: true }, "duplicate is still claimed");
  const envelopes = await readInbox(dir);
  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0].chat_id, SIGNALS);
  assert.equal(envelopes[0].match, "https://example.com/match/42");
  assert.equal(envelopes[0].message.text, "Goal soon! https://example.com/match/42");
});

test("messageId is used for dedupe when present", async () => {
  const { dir, handler } = await setup();
  const [e1, ctx] = msg(SIGNALS, "a https://example.com/1", { messageId: "7555" });
  const [e2] = msg(SIGNALS, "a https://example.com/1", { messageId: "7556" });
  await handler(e1, ctx);
  await handler(e2, ctx);
  assert.equal((await readInbox(dir)).length, 2);
});

test("non-matching text, other chats and other channels pass through", async () => {
  const { dir, handler } = await setup();
  assert.equal(await handler(...msg(SIGNALS, "no link here")), undefined);
  assert.equal(await handler(...msg("-1009999999999", "https://example.com/x")), undefined);
  const [event, ctx] = msg(SIGNALS, "https://example.com/x", { channel: "discord" });
  assert.equal(await handler(event, { ...ctx, channelId: "discord" }), undefined);
  assert.equal((await readInbox(dir)).length, 0);
});

test("allowed command runs fixed argv; text never reaches argv", async () => {
  const { handler, spawned } = await setup();
  assert.deepEqual(await handler(...msg(REPORTS, "/status")), { handled: true });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].exe, process.execPath);
  assert.deepEqual(spawned[0].args, ["scripts/status.mjs", "--send"]);
});

test("denied sender is swallowed and audited, nothing spawned", async () => {
  const { handler, spawned, config } = await setup();
  assert.deepEqual(await handler(...msg(REPORTS, "/status", { senderId: "222" })), { handled: true });
  assert.equal(spawned.length, 0);
  const audit = await readFile(config.auditLog, "utf8");
  assert.match(audit, /COMMAND_DENIED/);
});

test("channel posts: only when allowChannelPosts, sender passed as 'channel'", async () => {
  const { handler, spawned } = await setup();
  await handler(...msg(REPORTS, "/status", { senderId: REPORTS }));
  assert.equal(spawned.length, 0, "status does not allow channel posts");
  assert.deepEqual(await handler(...msg(REPORTS, "/restart", { senderId: REPORTS })), { handled: true, text: "ok" });
  assert.deepEqual(spawned[0].args, ["--by", "channel"]);
});

test("debounce", async () => {
  const { handler, spawned, tick } = await setup();
  await handler(...msg(REPORTS, "/status"));
  tick(5_000);
  await handler(...msg(REPORTS, "/status"));
  assert.equal(spawned.length, 1);
  tick(6_000);
  await handler(...msg(REPORTS, "/status"));
  assert.equal(spawned.length, 2);
});

test("unknown command or command in another chat passes through", async () => {
  const { handler, spawned } = await setup();
  assert.equal(await handler(...msg(REPORTS, "/help")), undefined);
  assert.equal(await handler(...msg(SIGNALS, "/status")), undefined);
  assert.equal(spawned.length, 0);
});

test("write failure: drop by default, passthrough when configured", async () => {
  for (const [mode, expected] of [["drop", { handled: true }], ["passthrough", undefined]]) {
    // A regular file where the inbox folder should be makes every write fail (also as root).
    const base = await mkdtemp(path.join(os.tmpdir(), "tgt-bad-"));
    await writeFile(path.join(base, "not-a-dir"), "");
    const { handler, config } = await setup({
      inboxes: [{ id: "signals", chatIds: [SIGNALS], dir: path.join(base, "not-a-dir", "inbox"), onWriteError: mode }],
    });
    assert.deepEqual(await handler(...msg(SIGNALS, "anything")), expected, mode);
    assert.match(await readFile(config.auditLog, "utf8"), /INBOX_WRITE_FAILED/);
  }
});

test("invalid rules are skipped with a warning", async () => {
  const { config, warnings } = await setup({
    inboxes: [{ id: "bad", chatIds: [SIGNALS], match: "([" }, { id: "empty", chatIds: [] }],
    commands: [{ name: "Bad Name", chatIds: [REPORTS], argv: ["x"] }, { name: "ok", chatIds: [REPORTS], argv: [] }],
  });
  assert.equal(config.inboxes.length, 0);
  assert.equal(config.commands.length, 0);
  assert.equal(warnings.length, 4);
});
