# Claude Agent

A minimal always-on AI agent built on [Claude Code](https://claude.ai/code). Connectivity channels (WhatsApp, Signal, webhook) + autonomous work heartbeats. Designed to grow with you — start with the bare connectivity layer, build everything else organically.

## What you get

- **WhatsApp / Signal / webhook channels** — talk to your agent from your phone or any HTTP poke
- **Daemon-shim split** — restart channel code without restarting Claude
- **Heartbeat system** — agent wakes up every 15 minutes to think and work
- **Persistent memory** — AGENTS.md configures who the agent is and how it operates
- **Journal** — agent keeps a running log of what it does and learns

## Quick start

```bash
git clone https://github.com/agenticnoodle/claude-agent.git my-agent
cd my-agent
./init.sh
./start.sh
```

Scan the QR code that appears to connect WhatsApp. Then message your agent.

## Requirements

- [Claude Code](https://claude.ai/code) (CLI)
- [Bun](https://bun.sh) — for the WhatsApp channel
- A phone with WhatsApp (and/or signal-cli for the Signal channel)

## Structure

```
claude-agent/
├── AGENTS.md          # Agent instructions — edit this to configure your agent
├── CLAUDE.md          # Claude Code entry point
├── channels/
│   ├── whatsapp/      # WhatsApp bridge (Baileys) — daemon + shim
│   ├── signal/        # Signal bridge (signal-cli) — daemon + shim
│   └── webhook/       # HTTP-to-channel bridge
├── scripts/
│   ├── heartbeat.sh         # 15-minute work timer
│   ├── whatsapp-daemon.sh   # Start/stop/restart the WhatsApp daemon
│   └── signal-daemon.sh     # Start/stop/restart the Signal daemon
├── journal/           # Agent's daily notes
├── init.sh            # Setup wizard
├── start.sh           # Launch script
└── .mcp.json.example  # Channel config template
```

## How it works

1. `start.sh` launches Claude Code with the WhatsApp channel
2. Every 15 minutes, `heartbeat.sh` pokes the session via a webhook
3. The agent reads AGENTS.md for instructions, works on tasks, and reports via WhatsApp
4. Messages you send on WhatsApp arrive in the session as channel messages

## Channel architecture: daemon + shim

Each channel is split into two processes:

- **Daemon** (`channels/<name>/daemon.ts` or `channels/signal/src/signal-daemon.ts`) — long-running, holds the WhatsApp/Signal connection. Survives Claude session reboots.
- **Shim** (`channels/<name>/server.ts` or `channels/signal/src/signal.ts`) — thin MCP process that Claude spawns. Forwards tool calls to the daemon over a Unix socket.

This means **you can edit the daemon code and restart it without restarting your Claude session**:

```bash
./scripts/whatsapp-daemon.sh restart
./scripts/signal-daemon.sh   restart
```

The shim auto-reconnects, in-flight tool calls fail cleanly with a useful error, and the next message lands on the freshly-restarted daemon.

## Growing the channels

The starter ships **minimum-viable** tool surfaces on purpose:

- WhatsApp: `reply`, `download_attachment`, `list_groups`
- Signal: `reply`, `send`

Add what you need (`react`, `edit_message`, `delete_message`, voice transcription, quiet-period buffering, etc.) when you reach for them. Each channel's daemon has a switch dispatch and the shim has a `TOOLS` array — restart the daemon, the new tool appears.

The tools list is hard-coded on the shim side in this starter. If you want dynamic tool registration (where the daemon owns the tool list and the shim just forwards), that's a later evolution; the IPC protocol leaves room for it.

## Customization

Edit `AGENTS.md` to change:
- Agent name and personality
- What it should work on during heartbeats
- Communication style
- Hard rules and boundaries

## License

MIT
