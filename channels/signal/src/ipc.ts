/**
 * IPC protocol shared between the Signal daemon (channels/signal/src/signal-daemon.ts)
 * and the MCP shim (channels/signal/src/signal.ts).
 *
 * Transport: Unix domain socket at $SIGNAL_STATE_DIR/daemon.sock.
 * Framing: newline-delimited JSON. One JSON object per `\n`-terminated line.
 *
 * Topology: one daemon, many shim clients. Clients send `subscribe` once on
 * connect, then issue `request`s; the daemon responds with `response`s and
 * may push `notification`s to all subscribers.
 *
 * The starter ships with `reply` and `send` only. Add more (delete, react,
 * etc.) as you grow the channel; restart the daemon (no Claude restart
 * needed).
 */
import { homedir } from "node:os";
import { join } from "node:path";

export const SOCK_PATH =
  process.env.SIGNAL_DAEMON_SOCK ??
  join(
    process.env.SIGNAL_STATE_DIR ??
      join(homedir(), ".claude", "channels", "signal"),
    "daemon.sock",
  );

// ── Method names ─────────────────────────────────────────────────────

export const METHODS = {
  reply: "reply",
  send: "send",
} as const;

export const NOTIFICATIONS = {
  inboundMessage: "inbound_message",
} as const;

// ── Frame types ──────────────────────────────────────────────────────

export interface SubscribeFrame {
  type: "subscribe";
}

export interface RequestFrame {
  type: "request";
  id: string;
  method: string;
  params?: unknown;
}

export interface ResponseFrame {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

export interface NotificationFrame {
  type: "notification";
  method: string;
  params?: unknown;
}

export type Frame =
  | SubscribeFrame
  | RequestFrame
  | ResponseFrame
  | NotificationFrame;

// ── Method param/result shapes ───────────────────────────────────────

export interface ReplyParams {
  /** Phone or UUID. Required for DMs, optional/ignored when group_id is set. */
  recipient?: string;
  text: string;
  group_id?: string;
  files?: string[];
}
export interface ReplyResult {
  ok: true;
}

export interface SendParams {
  text: string;
  files?: string[];
}
export interface SendResult {
  ok: true;
}

// ── Notification payload shapes ──────────────────────────────────────

export interface InboundMessageNotification {
  /** Verbatim text (after prefix-strip if configured). */
  content: string;
  meta: {
    sender: string;
    sender_name: string;
    group_id?: string;
    group_name?: string;
    attachments?: string;
    quote_author?: string;
    quote_text?: string;
  };
}

// ── Frame helpers ────────────────────────────────────────────────────

export function encodeFrame(frame: Frame): string {
  return JSON.stringify(frame) + "\n";
}

/**
 * Stateful line splitter. Feed it raw chunks from a socket; it yields
 * complete JSON frames as they arrive.
 */
export function makeFrameDecoder(): {
  push: (chunk: string) => Frame[];
} {
  let buffer = "";
  return {
    push(chunk: string): Frame[] {
      buffer += chunk;
      const frames: Frame[] = [];
      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          frames.push(JSON.parse(line) as Frame);
        } catch {
          // ignore malformed line
        }
      }
      return frames;
    },
  };
}

let _idCounter = 0;
export function newRequestId(): string {
  _idCounter = (_idCounter + 1) & 0xffffff;
  return `${Date.now().toString(36)}-${_idCounter.toString(36)}`;
}
