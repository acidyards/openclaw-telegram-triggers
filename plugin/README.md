# telegram-triggers (OpenClaw plugin)

Claims Telegram messages **before the model is called**. It does two jobs:

1. **Inboxes.** Messages from chosen chats that match a regex are written as JSON envelopes to a folder, atomically and once per message. The agent never sees them, so they cost zero tokens. Your scripts pick them up from the folder.
2. **Commands.** Exact slash commands such as `/status` from allowlisted Telegram users, or from a channel's own posts, start a fixed local process. Message text is never passed to that process.

Everything else continues to the agent as usual.

## Install

```bash
openclaw plugins install clawhub:openclaw-telegram-triggers
# or from a checkout
openclaw plugins install --link ./plugin
```

Then add config (below), run `openclaw gateway restart`, and verify:

```bash
openclaw plugins inspect telegram-triggers --runtime --json
# "status": "loaded", typedHooks: [{ "name": "before_dispatch", "priority": 1000 }]
```

Requires OpenClaw 2026.6.1 or later. It is tested on 2026.6.1 and 2026.12.17. It is a hook-only plugin, which OpenClaw reports as an `info` compatibility note. That is supported and expected.

## Config

`plugins.entries.telegram-triggers.config`:

```json5
{
  // stateDir: "state/telegram-triggers",   // relative to the agent workspace; "~/" allowed
  // auditLog: "<stateDir>/events.jsonl",
  inboxes: [
    {
      id: "signals",
      chatIds: ["-1001234567890"],
      match: "https?://example\\.com/\\S+",  // optional; omit to claim every message from these chats
      matchFlags: "i",
      // dir: "<stateDir>/inbox/signals",
      // onWriteError: "drop" | "passthrough"   (default drop: log it, still no model call)
    },
  ],
  commands: [
    {
      name: "status",                         // matches "/status" and "/status@yourbot", nothing else
      chatIds: ["-1009876543210"],
      allowSenders: ["123456789"],            // Telegram user ids
      allowChannelPosts: false,               // true: accept when posted by the channel itself (admins only)
      argv: ["$NODE", "scripts/status.mjs", "--send"],   // $NODE = the gateway's node binary
      // cwd: "<workspace>", env: { KEY: "value" },
      // senderArg: "--by",                   // appends: --by <user id | "channel">
      // debounceMs: 10000,
      // reply: "Accepted",  deniedReply: "Not allowed",
    },
  ],
}
```

Remember that the chat must also be listed under `channels.telegram.groups`, or Telegram drops the message before the hook runs. See the skill's [Telegram access rules](../skills/telegram-signal-pipeline/SKILL.md#2-configure-telegram-access-and-the-plugin).

## Inbox envelope

`<dir>/<chat id>--<first 32 hex of dedupe key>.json`, mode 0600:

```json
{
  "schema_version": 1,
  "plugin": "telegram-triggers",
  "inbox": "signals",
  "received_at": "2026-12-21T14:00:00.000Z",
  "chat_id": "-1001234567890",
  "message_id": "7555",
  "sender_id": "-1001234567890",
  "account_id": "default",
  "routing": { "channel": "telegram", "conversation_id": "…", "session_key": "…", "is_group": true },
  "message": { "text": "…", "timestamp": 1766325600000 },
  "match": "https://example.com/match/42",
  "dedupe_key": "sha256 hex"
}
```

The dedupe key is `sha256(chat id, message id)` when OpenClaw provides `messageId` (newer versions). Otherwise it is `sha256(chat id, timestamp, text)`. A redelivered message hits the same file name and is reported as `INBOX_DUPLICATE` in the audit log.

## Audit log

One JSON line per event in `auditLog`: `COMMAND_ACCEPTED`, `COMMAND_DENIED`, `COMMAND_DEBOUNCED`, `COMMAND_SPAWN_FAILED`, `INBOX_DUPLICATE` and `INBOX_WRITE_FAILED`. Successful inbox writes are not logged here, because the inbox file is the record.

## Design notes

- **Hook:** `before_dispatch`, priority 1000, timeout 5 s. `inbound_claim` is not used, because it only fires for the plugin that owns a conversation binding.
- **Commands run detached** (`spawn` with `detached: true, stdio: "ignore"`, then `unref`). The hook never waits for them. Have the script report back itself, for example with `notify.mjs` from the skill.
- **Denied commands are swallowed.** They never reach the agent either, so a stranger typing `/restart` does not start an LLM turn.
- **Invalid rules are skipped with a warning** in the gateway log, and the rest of the config still loads.

## Tests

```bash
node --test test/*.test.js
```

## License

MIT-0
