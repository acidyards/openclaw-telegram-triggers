# openclaw-telegram-triggers

[Русская версия](README.ru.md)

**Trigger automations from Telegram messages in OpenClaw without spending a single LLM token per message.**

By default, every Telegram message that reaches OpenClaw starts an agent turn. That is fine for chatting. It is wasteful when a channel posts machine-readable signals, alerts or orders and all you want is to run a script for each one. At a few hundred posts a day, the "just forward it to the agent" approach costs real money, adds seconds of latency and sometimes misreads the message.

This repository contains two things built for that case. They are a cleaned-up, configurable version of code that has run in production on a Mac mini since mid-2026:

| | What | Where |
|---|---|---|
| 🔌 **Plugin** `telegram-triggers` | Claims matching Telegram messages in the `before_dispatch` hook, before the model is called. It writes them to a crash-safe file inbox and also runs allowlisted slash commands as local scripts. | [`plugin/`](plugin/) |
| 📡 **Skill** `telegram-signal-pipeline` | Teaches your agent to build the rest: inbox → durable queue → your worker → exactly-once Telegram reports, run by launchd or systemd every minute. It ships with the scripts. | [`skills/telegram-signal-pipeline/`](skills/telegram-signal-pipeline/) |

```text
Telegram channel ──► telegram-triggers (before_dispatch, no LLM)
                        │ handled: true → no agent turn, 0 tokens
                        ▼
                     inbox/*.json  (atomic, deduplicated, mode 0600)
                        ▼  every 60 s (launchd / systemd)
                     inbox_consumer.mjs ──► queue.json ──► your worker
                                                             ▼
                     Telegram ◄── openclaw message send ◄── notify.mjs (outbox + receipts)
```

## Why not just …

- **…let the agent handle it?** Each message then costs a model call, and the agent has to parse free text correctly every time. Here, parsing is your code and is tested.
- **…`inbound_claim`?** In current OpenClaw it only fires for the plugin that *owns* a conversation binding, so a plugin listening to an ordinary group never receives it. We lost a day to this. `before_dispatch` is the hook that claims ordinary inbound messages before model dispatch.
- **…a second bot on the same token?** Two `getUpdates` pollers fight over updates, and you lose messages. The plugin lives inside the gateway that already polls.
- **…OpenClaw cron?** Cron jobs are agent turns, so polling every minute costs tokens even when nothing happens.
- **…[chat-interceptor](https://openclawdir.com/plugins/chat-interceptor-atem2r)?** It is a good fit when you want a synchronous script whose stdout is the reply. `telegram-triggers` is built for feeds instead. The message is persisted first, with deduplication and a durable queue, so a slow or crashed worker never loses a signal. Commands are fire-and-forget with per-user allowlists, Telegram *channel* posts are supported, and no `allowConversationAccess` grant is needed.

## Quick start

```bash
# 1. Plugin
openclaw plugins install clawhub:openclaw-telegram-triggers
#    or from this checkout:  openclaw plugins install --link ./plugin

# 2. Config: merge skills/telegram-signal-pipeline/templates/openclaw.config.example.json5
#    into ~/.openclaw/openclaw.json, replace the chat ids, then
openclaw gateway restart
openclaw plugins inspect telegram-triggers --runtime --json   # status: loaded, hook before_dispatch

# 3. Skill: let your agent do the rest
openclaw skills install @acidyards/telegram-signal-pipeline    # or copy skills/telegram-signal-pipeline into <workspace>/skills/
# then ask your agent: "set up a telegram signal pipeline for chat -100… that runs my_worker.mjs"
```

Minimal plugin config:

```json5
"telegram-triggers": {
  enabled: true,
  config: {
    inboxes: [{ id: "signals", chatIds: ["-1001234567890"], match: "#signal" }],
    commands: [{ name: "status", chatIds: ["-1009876543210"], allowSenders: ["123456789"],
                 argv: ["$NODE", "pipeline/scripts/status.mjs"] }]
  }
}
```

The full option reference, the Telegram access rules that silently drop messages (privacy mode, channel posts without user ids, `groups` allowlist) and the scheduling templates are in the [skill](skills/telegram-signal-pipeline/SKILL.md) and the [plugin README](plugin/README.md).

## Guarantees

- **Zero tokens** for claimed messages. The hook returns `{ handled: true }` and OpenClaw records the turn as `before_dispatch_handled` without calling a model.
- **At-least-once into the inbox, exactly-once into the queue.** Envelopes are created with `link()` (`EEXIST` = duplicate). The consumer saves the queue before it archives files, so a crash between the two steps cannot lose a message or queue it twice.
- **Exactly-once reports.** `notify.mjs` writes a receipt only after OpenClaw returns a Telegram `messageId`. Failed sends stay in the outbox and are retried on the next tick.
- **No message text in processes.** Commands are exact names mapped to fixed argv. `/cmd anything` is not a command.
- **Fail closed.** If the inbox cannot be written, the error is logged and the message is not sent to the model (configurable).

## Compatibility

OpenClaw **2026.6.1 or later**. The plugin is tested loading on 2026.6.1 (Node 22) and 2026.12.17 (Node 24). The scripts need Node 22+ and no npm dependencies. They run on macOS and Linux. Telegram is the tested channel. The plugin has a `channel` option, but other channels are untested.

```bash
node --test plugin/test/*.test.js tests/*.test.mjs   # 13 tests, no network
```

## Background

This was extracted from a private paper-trading agent. A bot posts live football signals to a Telegram channel, and the agent tracks each one on a bookmaker page and reports the result back to Telegram. The first version routed every signal through the agent. Moving ingestion and reports to deterministic code removed the per-signal model calls entirely, and the agent now only handles the ambiguous cases. Everything specific to that project, such as the bookmaker, the strategy and the ids, is left out.

## More OpenClaw tools

- [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers): run scripts on Telegram channel messages and slash commands with zero LLM tokens
- [openclaw-browser-maintenance](https://github.com/acidyards/openclaw-browser-maintenance): scheduled, job-safe restart and cleanup of the OpenClaw browser
- [openclaw-risk-governor](https://github.com/acidyards/openclaw-risk-governor): daily and weekly loss limits and a kill switch for trading and betting agents
- [openclaw-token-audit](https://github.com/acidyards/openclaw-token-audit): find what makes an idle agent spend tokens
- [openclaw-mac-mini-server](https://github.com/acidyards/openclaw-mac-mini-server): health check for a Mac that runs OpenClaw 24/7

## License

[MIT-0](LICENSE): use it however you like, no attribution required. This is also the license ClawHub uses for skills.
