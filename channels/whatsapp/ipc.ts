/**
 * IPC protocol shared between the WhatsApp daemon (channels/whatsapp/daemon.ts)
 * and the MCP shim (channels/whatsapp/server.ts).
 *
 * Transport: Unix domain socket at $WHATSAPP_STATE_DIR/daemon.sock.
 * Framing: newline-delimited JSON. One JSON object per `\n`-terminated line.
 *
 * Topology: one daemon, many shim clients. Clients send `subscribe` once on
 * connect, then issue `request`s; the daemon responds with `response`s and
 * may push `notification`s to all subscribers.
 *
 * The starter ships a deliberately minimal method set — `reply`,
 * `download_attachment`, `list_groups`, `get_status`. Add new methods as
 * you grow the channel; restart the daemon (no Claude restart needed).
 */
import { homedir } from 'os'
import { join } from 'path'

export const SOCK_PATH =
  process.env.WHATSAPP_DAEMON_SOCK ??
  join(
    process.env.WHATSAPP_STATE_DIR ??
      join(homedir(), '.claude', 'channels', 'whatsapp'),
    'daemon.sock',
  )

// ── Method names ─────────────────────────────────────────────────────

export const METHODS = {
  reply: 'reply',
  downloadAttachment: 'download_attachment',
  listGroups: 'list_groups',
  getStatus: 'get_status',
  relayPermissionRequest: 'relay_permission_request',
} as const

export const NOTIFICATIONS = {
  inboundMessage: 'inbound_message',
  permissionResolution: 'permission_resolution',
} as const

// ── Frame types ──────────────────────────────────────────────────────

export interface SubscribeFrame {
  type: 'subscribe'
}

export interface RequestFrame {
  type: 'request'
  id: string
  method: string
  params?: unknown
}

export interface ResponseFrame {
  type: 'response'
  id: string
  ok: boolean
  result?: unknown
  error?: string
}

export interface NotificationFrame {
  type: 'notification'
  method: string
  params?: unknown
}

export type Frame =
  | SubscribeFrame
  | RequestFrame
  | ResponseFrame
  | NotificationFrame

// ── Method param/result shapes ───────────────────────────────────────

export interface ReplyParams {
  chat_id: string
  text: string
  reply_to?: string
  mentions?: string[]
  files?: string[]
}
export interface ReplyResult {
  message_id?: string
}

export interface DownloadAttachmentParams {
  chat_id: string
  message_id: string
}
export interface DownloadAttachmentResult {
  path: string
}

export interface ListGroupsParams {}
export interface ListGroupsResult {
  groups: Array<{ jid: string; name: string }>
}

export interface GetStatusParams {}
export interface GetStatusResult {
  connected: boolean
  jid?: string
  pairingCode?: string
  qrAvailable: boolean
}

// ── Notification payload shapes ──────────────────────────────────────

export interface InboundMessageNotification {
  meta: Record<string, string>
  text: string
  attachmentKind?: string
}

export interface PermissionResolutionNotification {
  request_id: string
  approved: boolean
}

// ── Frame helpers ────────────────────────────────────────────────────

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame) + '\n'
}

/**
 * Stateful line splitter. Feed it raw chunks from a socket; it yields
 * complete JSON frames as they arrive.
 */
export function makeFrameDecoder(): {
  push: (chunk: string) => Frame[]
} {
  let buffer = ''
  return {
    push(chunk: string): Frame[] {
      buffer += chunk
      const frames: Frame[] = []
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        try {
          frames.push(JSON.parse(line) as Frame)
        } catch {
          // ignore malformed line
        }
      }
      return frames
    },
  }
}

let _idCounter = 0
export function newRequestId(): string {
  _idCounter = (_idCounter + 1) & 0xffffff
  return `${Date.now().toString(36)}-${_idCounter.toString(36)}`
}
