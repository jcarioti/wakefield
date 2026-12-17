# Discord Codex Connector

Standalone connector for routing Discord messages into a live Codex task in the ChatGPT desktop app and giving that task tools to send Discord messages back.

It does not patch or modify ChatGPT application files. It routes through the
ChatGPT app-owned thread follower, so messages stay in the visible task and do
not create a competing writer.

## Pieces

- `src/discord-bot.mjs`: Discord Gateway bot. It receives allowed Discord messages and routes them into Codex.
- `src/codex-router.mjs`: Routes connector delivery through ChatGPT's thread-follower start/steer APIs.
- `src/codex-rollout-watch.mjs`: Watches the target Codex rollout for turn completion so Discord typing indicators stay active while the agent is generating.
- `src/discord-presence.mjs`: Watches target Codex rollouts and sets the Discord bot status to idle while Codex is compacting context.
- `src/mcp-server.mjs`: MCP server exposing `discord_bridge_status`, `discord_read_messages`, `discord_read_recent_batch`, `discord_send_message`, and `discord_send_dm`.
- `src/codex-send.mjs`: Manual probe for sending text to a configured Codex thread.

## Install

Dependencies are installed from the repo root as part of the pnpm workspace:

```bash
cd wakefield
pnpm install
cp packages/discord-codex/config.example.json packages/discord-codex/config.local.json
```

Keep the Discord bot credential in the environment or in a local token file:

```bash
export DISCORD_BOT_TOKEN=...
```

By default, `config.example.json` points at a local token file:

```bash
~/.codex/packages/discord-codex/bot-token
```

The Discord bot needs the Message Content intent and access to the target guild/channels.

## Configure

Edit `config.local.json`:

- `bot.tokenFile`: local file containing the Discord bot token. Prefer this or `DISCORD_BOT_TOKEN`; do not put the token literal in JSON.
- `targets[].threadId`: Codex conversation id for the persistent agent personality.
- `targets[].cwd`: workspace used when starting the Codex turn. Point this at the agent workspace whose `AGENTS.md` should be active.
- `codex.deepLinkWake`: opens the selected ChatGPT task if its follower needs to be re-registered after an app restart.
- `allowedChannelIds`, `allowedUserIds`, and `requiredRoleIds`: inbound authorization.
- `discord.allowedOutboundChannelIds` and `discord.allowedDmUserIds`: outbound MCP safety allowlists.

## Run

Inbound Discord to Codex:

```bash
pnpm bot -- --config config.local.json
```

Persistent launchd service on this Mac:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.wakefield.discord-codex-connector.plist
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.wakefield.discord-codex-connector.plist
tail -f ~/.codex/packages/discord-codex/logs/launchd.out.log
```

Manual Codex IPC probe:

```bash
pnpm send -- --config config.local.json --target rick --text "Discord Codex connector probe"
```

Attended follower registration probe:

```bash
pnpm probe:follower -- --config config.local.json --target rick
```

This sends the follower steer method. A stale or missing rollout status can let its diagnostic text reach an active task, so use it only against a disposable or confirmed-idle target.

Codex MCP command:

```bash
node packages/discord-codex/src/mcp-server.mjs --config packages/discord-codex/config.local.json
```

## Runtime Rules

- The connector routes delivery through `follower-auto`; legacy daemon modes are migrated to that route when configuration loads.
- Follower routing steers the active turn or starts a turn when the persistent task is idle. A short local file lock protects that decision across connectors and scheduled work.
- `pnpm probe:follower` checks follower registration without starting a turn. When Rick is idle, `follower-present-idle` is the healthy result; `no-client-found` means the visible app has not registered an owner for the pinned thread.
- Discord typing indicators are sent immediately and refreshed while the matching Codex turn is in progress, then stopped when the rollout records `task_complete` or the configured timeout is reached. Outbound Discord MCP sends also emit a typing pulse before sending so scheduled or multi-reply sessions have a visible activity hint.
- Discord prompts put the new message first, then routing fields. Use `discord_read_recent_batch` for ambiguous follow-ups that need the last logical time chunk of channel or DM context.
- The persistent bot polls target rollout files for manual compact turns and `context_compacted`. If any target is actively compacting or compacted within the configured hold window, the Discord bot status is set to `idle` with a visible `Watching Codex compact` activity and periodically refreshed; it returns to `online` and clears the activity after the compacted turn completes, aborts, or rolls back and the hold window expires.
