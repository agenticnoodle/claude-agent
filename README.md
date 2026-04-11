# Claude Agent

A minimal always-on AI agent built on [Claude Code](https://claude.ai/code). WhatsApp messaging + autonomous work heartbeats.

## What you get

- **WhatsApp channel** — talk to your agent from your phone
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
- A phone with WhatsApp

## Structure

```
claude-agent/
├── AGENTS.md          # Agent instructions — edit this to configure your agent
├── CLAUDE.md          # Claude Code entry point
├── channels/
│   └── whatsapp/      # WhatsApp bridge (Baileys)
├── scripts/
│   ├── heartbeat.sh      # 15-minute work timer
│   └── elapsed.sh     # Time tracking helper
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

## Customization

Edit `AGENTS.md` to change:
- Agent name and personality
- What it should work on during heartbeats
- Communication style
- Hard rules and boundaries

## License

MIT
