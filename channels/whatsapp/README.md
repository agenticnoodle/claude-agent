# Claude Code WhatsApp Channel

Connect WhatsApp to your Claude Code session via the MCP channel protocol. Send a message on WhatsApp, get a response from Claude — with full filesystem, tool, and context access.

Built on [Baileys](https://github.com/WhiskeySockets/Baileys) (WhatsApp Web API) and the same MCP channel architecture as the official [Telegram plugin](https://github.com/anthropics/claude-plugins-official/tree/main/external_plugins/telegram).

## Architecture

Split-process model:

- **`daemon.ts`** — long-running process. Holds the Baileys WhatsApp Web connection. Listens on a Unix domain socket and exposes an RPC API. Detached from any Claude session.
- **`server.ts`** — thin MCP shim. Spawned by Claude as a stdio MCP child. Forwards tool calls and inbound notifications between Claude and the daemon. Auto-starts the daemon if it isn't already running.
- **`ipc.ts`** — frame protocol shared by daemon and shim.

Edit `daemon.ts` → run `./scripts/whatsapp-daemon.sh restart`. The shim reconnects on its own; Claude does NOT need to reboot.

## How it works

1. The daemon connects to WhatsApp as a linked device (QR code pairing).
2. It listens for incoming messages via the Baileys WebSocket.
3. The MCP shim forwards them into your Claude Code session as `notifications/claude/channel`.
4. Claude calls `reply` / `download_attachment` / `list_groups` tools on the shim, which forwards them to the daemon, which executes against WhatsApp.

## Prerequisites

- [Bun](https://bun.sh) — `curl -fsSL https://bun.sh/install | bash`
- Claude Code v2.1.80+

## Setup

The starter's `init.sh` runs `bun install` for you. Manually:

```sh
cd channels/whatsapp && bun install
```

The starter's `.mcp.json.example` already wires the shim into your session via `--dangerously-load-development-channels server:whatsapp`.

## Pair with WhatsApp

On first launch, a QR code is saved to `~/.claude/channels/whatsapp/qr.txt`. Generate a scannable image:

```sh
npx qrcode-terminal < ~/.claude/channels/whatsapp/qr.txt
```

Scan it with WhatsApp > Linked Devices > Link a Device.

**Alternative: Pairing code** — set `WHATSAPP_PHONE=+1234567890` in the env to get an 8-digit code instead of QR.

## Pair a sender

Have someone message you on WhatsApp. The bot replies with a 6-character pairing code. Approve it via the `/whatsapp:access` skill (run by your human in their Claude Code session). Future messages from them are delivered to Claude.

## Tools exposed to Claude

| Tool | Purpose |
| --- | --- |
| `reply` | Send text + file attachments to a chat. Images send as photos; other types as documents. |
| `download_attachment` | Download media from a received message to local disk. |
| `list_groups` | Enumerate joined WhatsApp groups. |

The starter intentionally ships a small surface. Add `react`, `edit_message`, `delete_message`, voice transcription, etc. as you need them — slot a new method into `daemon.ts`'s dispatch switch and add the matching entry to `server.ts`'s `TOOLS` array. Restart the daemon (`./scripts/whatsapp-daemon.sh restart`) and the new tool appears without a Claude reboot.

## Access control

State lives in `~/.claude/channels/whatsapp/access.json`:

- `dmPolicy`: `pairing` (default), `allowlist`, `open`, or `disabled`
- `allowFrom`: array of sender IDs (phone numbers or LIDs)
- `groups`: group JID policies with optional mention requirements
- `pending`: auto-managed pairing codes (1hr expiry, max 3)

## Known limitations

- **Unofficial API**: Baileys reverse-engineers WhatsApp Web. Meta could break it at any time.
- **QR expiry**: QR codes expire in ~20 seconds. Use pairing code mode for easier setup.
- **Self-messages**: Messages you send to yourself are marked `fromMe` and skipped. Test with another account.
- **No history**: WhatsApp's protocol exposes no message history or search.

## License

MIT
