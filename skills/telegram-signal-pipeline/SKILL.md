---
name: telegram-signal-pipeline
description: Set up a zero-token automation that reacts to posts in a Telegram channel or group, such as signal bots, alerts or orders. The telegram-triggers plugin claims each message before the model, a durable queue hands it to your scripts, and results go back to Telegram exactly once. It also covers slash commands that run local scripts. Use it when a user wants OpenClaw to "trigger on messages in a Telegram channel and run something" without paying for an LLM call per message.
version: 0.1.0
metadata:
  openclaw:
    emoji: "📡"
    os: ["darwin", "linux"]
    requires:
      bins: ["node", "openclaw"]
    envVars:
      - name: OPENCLAW_BIN
        required: false
        description: Path to the openclaw CLI used by notify.mjs. Default is `openclaw` on PATH.
      - name: NOTIFY_DRY_RUN
        required: false
        description: Set to 1 to print messages instead of sending them.
      - name: PIPELINE_DIR
        required: false
        description: Base folder of the pipeline for tick.sh. Default is the parent of the scripts folder.
      - name: NODE
        required: false
        description: Absolute path to node for tick.sh. Launchd has a minimal PATH, so set it there.
    homepage: https://github.com/acidyards/openclaw-telegram-triggers
---

# Telegram signal pipeline (no LLM per message)

Use this skill when the user wants an automation that starts from Telegram messages, such as a signal channel, an alert bot or an order feed, and the work itself is deterministic code. Without this skill, every message goes through the agent and costs a model call, even when the agent only copies it to a file.

The pipeline has four parts. Set them up in this order and verify each one before you move on.

```text
Telegram chat
  → telegram-triggers plugin (before_dispatch hook, priority 1000)
      claims the message, so the model is never called
      writes <inbox>/<chat>--<hash>.json atomically, one file per message, no duplicates
  → scripts/inbox_consumer.mjs (every tick)
      inbox → state/queue.json (saves the queue first, then archives the files)
  → your worker script(s) (every tick)
      pending tasks → work → results → notify.mjs enqueue
  → scripts/notify.mjs flush (every tick)
      outbox → `openclaw message send` → a receipt per message, never sent twice
```

All scripts are plain Node 22+ with no dependencies. `tick.sh` runs them every 60 s from launchd (macOS) or a systemd timer (Linux).

## 1. Install the plugin

```bash
openclaw plugins install clawhub:openclaw-telegram-triggers   # or from a checkout: openclaw plugins install --link ./plugin
openclaw plugins inspect telegram-triggers --runtime --json   # expect status "loaded", typedHooks before_dispatch
```

Requires OpenClaw 2026.6.1 or later. It was tested on 2026.6.1 and 2026.12.17.

Use `before_dispatch`, not `inbound_claim`. In current OpenClaw, `inbound_claim` only fires for the plugin that owns a conversation binding, so a plugin that listens to an ordinary Telegram group never sees it. `before_dispatch` runs for every inbound message before model dispatch, and `{ handled: true }` ends the turn with no model call.

## 2. Configure Telegram access and the plugin

Merge `templates/openclaw.config.example.json5` into `~/.openclaw/openclaw.json` and replace the ids. Ask the user for:

- **Source chat id.** It is negative, for example `-100…`. To find it, forward a post to @userinfobot, or read `openclaw logs` while a post arrives.
- **Match regex.** This decides which messages are claimed, for example a link domain or a tag like `#signal`. If you omit it, every message from that chat is claimed.
- **Control chat and Telegram user ids**, if they want slash commands.

Access rules that silently break this setup:

1. The chat must be listed under `channels.telegram.groups`. Otherwise OpenClaw drops its messages before any plugin hook runs.
2. `requireMention: false` only works if the bot's privacy mode is off. In BotFather, run `/setprivacy`, choose Disable, then remove the bot from the group and add it again. In a Telegram **channel**, the bot must be an admin.
3. Channel posts have no user id. The sender is the channel itself, so `allowFrom` can never match. For a source channel, use `groupPolicy: "open"` on that chat only. For commands posted in a channel, set `allowChannelPosts: true` (only channel admins can post).
4. In an `open` chat, every message the plugin does not claim reaches the agent. Claim everything from that chat by omitting `match`, or make sure only trusted bots post there.
5. Never run a second bot process on the same token, because two `getUpdates` pollers fight over updates. The plugin runs inside the existing gateway instead.

Plugin config reference (`plugins.entries.telegram-triggers.config`):

| Key | Meaning |
|---|---|
| `inboxes[].chatIds` | Chats to watch (required). |
| `inboxes[].match` / `matchFlags` | JS regex. Only matching messages are claimed. Others continue to the agent. |
| `inboxes[].dir` | Inbox folder. Relative paths are resolved from the agent workspace. Default: `state/telegram-triggers/inbox/<id>`. |
| `inboxes[].onWriteError` | `drop` (default: log it, no model call) or `passthrough` (let the agent see it). |
| `commands[].name` | `/name` or `/name@bot`, exact. Commands with arguments are refused on purpose. |
| `commands[].allowSenders` | Telegram user ids allowed to run it. Others are swallowed and logged as `COMMAND_DENIED`. |
| `commands[].allowChannelPosts` | Accept the command when it is posted by the channel itself. |
| `commands[].argv` | Fixed executable and arguments. `$NODE` is the gateway's Node binary. Message text is never passed. |
| `commands[].senderArg` | Appends `<senderArg> <user id or "channel">`, for example `--by`. |
| `commands[].debounceMs` | Repeats within this window are ignored (default 10000). |
| `commands[].reply` / `deniedReply` | Optional fixed text the bot sends back. |
| `auditLog` | JSONL of accepted, denied and debounced commands and inbox write errors. Default: `state/telegram-triggers/events.jsonl`. |

After editing the config, run `openclaw gateway restart`. Then post a test message and check:

```bash
ls <workspace>/state/telegram-triggers/inbox/signals/     # one .json per message
ls -t ~/.openclaw/agents/main/sessions/ | head -3         # no new session for that message = zero tokens
```

## 3. Copy and wire the scripts

Copy `scripts/` into a folder in the workspace, for example `<workspace>/pipeline/scripts/`. Then:

- **`inbox_consumer.mjs --inbox <dir> --queue state/queue.json [--transform parse.mjs] [--max-age-minutes 5]`**
  - `--transform` points to the user's parser. It exports `transform(envelope)`, which returns extra task fields, `null` to ignore the message, or throws to reject it to `rejected/` with an `.error.json` file.
  - `--max-age-minutes` drops messages that are too old to act on after downtime. One summary line is logged per run, not one per message, so logs stay small.
- **Worker (the user's code).** It reads `queue.json`, takes tasks with `status: "pending"`, does the work and sets `status` to `done` or `failed`. Write the queue atomically: write a temp file, then rename it. Run it as one process per tick or as a detached worker with a lock file. Never let it run unbounded inside the gateway.
- **`notify.mjs enqueue --outbox state/outbox --key <unique> --target <chat id> --text-file report.txt`** queues a report. **`notify.mjs flush --outbox state/outbox --max 5`** sends it. Make the key deterministic, for example `report-<task id>`, so that a retried worker cannot send the same report twice. Set `NOTIFY_DRY_RUN=1` while testing.
- **`tick.sh`.** Edit the STEPS block. Each step runs even if an earlier step failed. Logs rotate at 50 MB and are gzipped inline, because launchd kills background children when the job exits.

## 4. Schedule it

- **macOS:** fill in `templates/launchd.plist`. Use absolute paths for `NODE` and `OPENCLAW_BIN`, because launchd does not load nvm. Load it with `launchctl bootstrap gui/$(id -u) <plist>`. On a headless Mac, also run `sudo pmset -a sleep 0 autorestart 1`, or the pipeline stops while the Mac sleeps.
- **Linux:** use `templates/telegram-pipeline.service` and `.timer` with `systemctl --user enable --now telegram-pipeline.timer`.

Do not use OpenClaw cron agent jobs for this. Each cron run is an agent turn and costs tokens every minute.

## 5. Slash commands (optional)

Use them to control the pipeline from Telegram without the model, for example `/status`, `/pause` or `/restart`. Point `argv` at a script that does one fixed thing and reports back with `notify.mjs send`. Keep commands read-only where you can. For commands that change state, use `allowSenders`, a debounce window and a script-side cooldown, and log who ran them with `senderArg`.

## Checks before you call it done

- A real post creates exactly one inbox file and **no** new agent session.
- Posting the same message twice does not create a second task. Unrelated messages in other chats still reach the agent.
- `node scripts/notify.mjs flush` with `NOTIFY_DRY_RUN=1` prints the report, and a real run writes `outbox/sent/<key>.receipt.json`.
- `launchctl print gui/$(id -u)/<label>` (or `systemctl --user list-timers`) shows the job running every 60 s, and `logs/tick.log` grows by a few lines per tick, not megabytes.
- `state/telegram-triggers/events.jsonl` shows `COMMAND_DENIED` for a user who is not on the list.

## Safety

- The plugin never passes message text to a process. Commands are exact names mapped to fixed argv.
- Inbox, receipt and audit files are created with mode 0600 and folders with 0700. Do not commit `state/` to git, because it holds message content.
- Bot tokens stay in OpenClaw's config. The scripts only call `openclaw message send` and never read the token.
