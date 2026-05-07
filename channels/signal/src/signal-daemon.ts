#!/usr/bin/env node
/**
 * Signal daemon for Claude Code.
 *
 * Long-running process that holds the signal-cli java subprocess + TCP
 * connection and exposes a Unix-socket RPC API for one or many MCP shim
 * clients (channels/signal/src/signal.ts). Frame protocol lives in ./ipc.ts.
 *
 * State (access.json, .env, attachments) lives in $SIGNAL_STATE_DIR
 * (default: ~/.claude/channels/signal). The daemon also writes its PID to
 * $STATE_DIR/signal-daemon.pid and binds its socket at
 * $STATE_DIR/daemon.sock.
 *
 * NOTE on naming: this file is `signal-daemon.ts` (the long-running parent
 * process). The pre-existing `daemon.ts` in this directory manages the
 * signal-cli java *subprocess* — we use that here as `DaemonManager`. Don't
 * conflate the two.
 *
 * Edit this file → `./scripts/signal-daemon.sh restart`. Claude sessions
 * stay alive — the shim reconnects on its own.
 */

import {
  createServer,
  type Server as NetServer,
  type Socket as NetSocket,
} from "node:net";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  appendFileSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";

import { loadConfig, STATE_DIR } from "./config.js";
import { AccessManager } from "./access.js";
import { SignalTcpClient, type SignalMessage } from "./tcp-client.js";
import { DaemonManager } from "./daemon.js";
import {
  SOCK_PATH,
  METHODS,
  NOTIFICATIONS,
  encodeFrame,
  makeFrameDecoder,
  type Frame,
  type RequestFrame,
  type InboundMessageNotification,
} from "./ipc.js";
import { routeInboundMessage } from "./signal.js";

// ── Directories & PID file ───────────────────────────────────────────
// NB: the pre-existing DaemonManager (java signal-cli child) writes its PID to
// `$STATE_DIR/daemon.pid`. We use a distinct file here so the two don't fight.

const PID_FILE = join(STATE_DIR, "signal-daemon.pid");

mkdirSync(STATE_DIR, { recursive: true });

// ── Conversation logging (inbound; outbound logged in shim) ──────────

const CONV_LOGS_DIR =
  process.env.SIGNAL_LOGS_DIR ??
  join(process.cwd(), "logs", "channels", "signal");
mkdirSync(CONV_LOGS_DIR, { recursive: true });

interface ConvLogEntry {
  ts: string;
  direction: "in" | "out";
  sender: string;
  text: string;
  messageId: string;
  attachmentKind?: string;
}

function logConversation(chatId: string, entry: ConvLogEntry): void {
  try {
    const safeName = chatId.replace(/[/\\]/g, "_");
    const logFile = join(CONV_LOGS_DIR, `${safeName}.jsonl`);
    appendFileSync(logFile, JSON.stringify(entry) + "\n");
  } catch (err) {
    console.error(`[signal-daemon] failed to log conversation: ${err}`);
  }
}

// ── Error handlers ───────────────────────────────────────────────────

process.on("unhandledRejection", (err) => {
  console.error(`[signal-daemon] unhandled rejection: ${err}`);
});
process.on("uncaughtException", (err) => {
  console.error(`[signal-daemon] uncaught exception: ${err}`);
});

// ── Single-instance enforcement & PID file ───────────────────────────

function checkSingleInstance(): void {
  if (!existsSync(PID_FILE)) return;
  let pidStr: string;
  try {
    pidStr = readFileSync(PID_FILE, "utf8").trim();
  } catch {
    return;
  }
  const pid = Number(pidStr);
  if (!pid || pid === process.pid) return;
  let alive = false;
  try {
    process.kill(pid, 0);
    alive = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") alive = true;
  }
  if (alive) {
    console.error(
      `[signal-daemon] another instance is running (pid ${pid}) — refusing to start`,
    );
    process.exit(1);
  }
  try {
    unlinkSync(PID_FILE);
  } catch {}
}

function writePidFile(): void {
  writeFileSync(PID_FILE, String(process.pid) + "\n", { mode: 0o600 });
  console.error(`[signal-daemon] PID written to ${PID_FILE}`);
}

// ── IPC server state ─────────────────────────────────────────────────

interface ClientCtx {
  sock: NetSocket;
  decoder: ReturnType<typeof makeFrameDecoder>;
}

const clients = new Set<ClientCtx>();
const subscribers = new Set<ClientCtx>();
let ipcServer: NetServer | null = null;

function safeWrite(ctx: ClientCtx, data: string): void {
  try {
    ctx.sock.write(data);
  } catch (err) {
    console.error(`[signal-daemon] client write failed: ${err}`);
  }
}

function broadcastNotification(method: string, params: unknown): void {
  const data = encodeFrame({ type: "notification", method, params });
  for (const ctx of subscribers) {
    try {
      ctx.sock.write(data);
    } catch (err) {
      console.error(`[signal-daemon] notification write failed: ${err}`);
    }
  }
}

function sendResponse(
  ctx: ClientCtx,
  id: string,
  ok: boolean,
  result?: unknown,
  error?: string,
): void {
  const frame: Frame = ok
    ? { type: "response", id, ok: true, result }
    : { type: "response", id, ok: false, error: error ?? "unknown error" };
  safeWrite(ctx, encodeFrame(frame));
}

// ── Wired runtime (assigned in main) ─────────────────────────────────

let tcp: SignalTcpClient | null = null;
let access: AccessManager | null = null;
let signalCliManager: DaemonManager | null = null;
let ownAccount = "";

// ── IPC method dispatch ──────────────────────────────────────────────

async function handleRequest(
  ctx: ClientCtx,
  frame: RequestFrame,
): Promise<void> {
  const { id, method, params } = frame;
  try {
    const p = (params ?? {}) as Record<string, any>;

    switch (method) {
      case METHODS.reply: {
        if (!tcp) throw new Error("Signal TCP client not connected");
        const recipient = p.recipient as string | undefined;
        const text = p.text as string;
        const group_id = p.group_id as string | undefined;
        const files = p.files as string[] | undefined;

        if (!text) throw new Error("text is required");
        if (!group_id && !recipient) {
          throw new Error("recipient or group_id is required");
        }

        // Allowlist gate for DMs (group sends are bounded by group membership)
        if (!group_id && access) {
          const allowed =
            access.isAllowed(recipient!) ||
            (ownAccount && recipient === ownAccount);
          if (!allowed) {
            throw new Error(`${recipient} is not in the sender allowlist`);
          }
        }

        await tcp.send(recipient ?? "", text, ownAccount, group_id, files);
        sendResponse(ctx, id, true, { ok: true });
        return;
      }

      case METHODS.send: {
        if (!tcp) throw new Error("Signal TCP client not connected");
        const text = p.text as string;
        const files = p.files as string[] | undefined;
        if (!text) throw new Error("text is required");
        const owner = process.env.SIGNAL_OWNER ?? ownAccount;
        await tcp.send(owner, text, ownAccount, undefined, files);
        sendResponse(ctx, id, true, { ok: true });
        return;
      }

      default:
        sendResponse(ctx, id, false, undefined, `unknown method: ${method}`);
        return;
    }
  } catch (err) {
    sendResponse(
      ctx,
      id,
      false,
      undefined,
      String((err as Error)?.message ?? err),
    );
  }
}

// ── Inbound routing — gate, log, broadcast ───────────────────────────

async function onInboundMessage(msg: SignalMessage): Promise<void> {
  if (!access) return;

  await routeInboundMessage(
    access,
    msg,
    async (m) => {
      // Deliver: log + broadcast notification to all subscribers
      const chatId = m.groupId ?? m.sender;
      logConversation(chatId, {
        ts: new Date().toISOString(),
        direction: "in",
        sender: m.sender,
        text: m.text,
        messageId: "",
      });

      const payload: InboundMessageNotification = {
        content: m.text,
        meta: {
          sender: m.sender,
          sender_name: m.senderName,
          ...(m.groupId ? { group_id: m.groupId } : {}),
          ...(m.groupName ? { group_name: m.groupName } : {}),
          ...(m.attachments?.length
            ? { attachments: m.attachments.join(",") }
            : {}),
          ...(m.quoteAuthor ? { quote_author: m.quoteAuthor } : {}),
          ...(m.quoteText ? { quote_text: m.quoteText } : {}),
        },
      };

      broadcastNotification(NOTIFICATIONS.inboundMessage, payload);
    },
    async (recipient, text) => {
      // Pairing reply — daemon sends directly via TCP
      if (tcp) await tcp.send(recipient, text, ownAccount);
    },
    loadConfig().prefix,
    ownAccount,
  );
}

// ── Socket bind & lifecycle ──────────────────────────────────────────

function startIpcServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (existsSync(SOCK_PATH)) {
      try {
        unlinkSync(SOCK_PATH);
      } catch (err) {
        console.error(
          `[signal-daemon] could not remove existing socket at ${SOCK_PATH}: ${err}`,
        );
      }
    }

    ipcServer = createServer((sock) => {
      const ctx: ClientCtx = { sock, decoder: makeFrameDecoder() };
      clients.add(ctx);

      sock.setEncoding("utf8");

      sock.on("data", (chunk: string) => {
        let frames: Frame[];
        try {
          frames = ctx.decoder.push(chunk);
        } catch (err) {
          console.error(`[signal-daemon] frame decode error: ${err}`);
          return;
        }
        for (const frame of frames) {
          if (!frame || typeof (frame as any).type !== "string") continue;
          if (frame.type === "subscribe") {
            subscribers.add(ctx);
            continue;
          }
          if (frame.type === "request") {
            void handleRequest(ctx, frame).catch((err) => {
              console.error(`[signal-daemon] dispatch error: ${err}`);
              try {
                sendResponse(
                  ctx,
                  frame.id,
                  false,
                  undefined,
                  String((err as Error)?.message ?? err),
                );
              } catch {}
            });
            continue;
          }
        }
      });

      const cleanup = () => {
        clients.delete(ctx);
        subscribers.delete(ctx);
      };
      sock.on("close", cleanup);
      sock.on("end", cleanup);
      sock.on("error", (err) => {
        console.error(`[signal-daemon] client socket error: ${err}`);
        cleanup();
      });
    });

    ipcServer.on("error", (err) => {
      console.error(`[signal-daemon] IPC server error: ${err}`);
      reject(err);
    });

    ipcServer.listen(SOCK_PATH, () => {
      try {
        chmodSync(SOCK_PATH, 0o600);
      } catch (err) {
        console.error(
          `[signal-daemon] chmod 0o600 on socket failed: ${err}`,
        );
      }
      console.error(`[signal-daemon] listening on ${SOCK_PATH}`);
      resolve();
    });
  });
}

function gracefulShutdown(signal: string): void {
  console.error(`[signal-daemon] received ${signal}, shutting down`);
  try {
    if (ipcServer) ipcServer.close();
  } catch {}
  for (const ctx of clients) {
    try {
      ctx.sock.destroy();
    } catch {}
  }
  const stopPromise = signalCliManager
    ? signalCliManager.stop().catch(() => {})
    : Promise.resolve();
  void stopPromise.finally(() => {
    try {
      tcp?.disconnect();
    } catch {}
    try {
      if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);
    } catch {}
    try {
      if (existsSync(PID_FILE)) unlinkSync(PID_FILE);
    } catch {}
    process.exit(0);
  });
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// ── Start ────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  checkSingleInstance();
  writePidFile();

  const config = loadConfig();
  ownAccount = config.signalAccount;

  access = new AccessManager(STATE_DIR);
  signalCliManager = new DaemonManager({
    signalCliPath: config.signalCliPath,
    account: config.signalAccount,
    port: config.daemonPort,
  });
  tcp = new SignalTcpClient(
    "localhost",
    config.daemonPort,
    config.signalAccount,
  );

  // Bind IPC socket BEFORE connecting to signal-cli so shims can attach
  // during the handshake window.
  await startIpcServer();

  signalCliManager.on("log", (msg: string) =>
    console.error(`[signal-daemon][signal-cli] ${msg}`),
  );
  signalCliManager.on("error", (err: Error) =>
    console.error(`[signal-daemon][signal-cli] ERROR: ${err.message}`),
  );
  tcp.on("error", (err: Error) =>
    console.error(`[signal-daemon][tcp] ERROR: ${err.message}`),
  );
  tcp.on("log", (msg: string) =>
    console.error(`[signal-daemon][tcp] ${msg}`),
  );
  tcp.on("message", (msg: SignalMessage) => {
    void onInboundMessage(msg).catch((err) => {
      console.error(`[signal-daemon] inbound route error: ${err}`);
    });
  });

  if (!config.signalAccount) {
    console.error(
      "[signal-daemon] no SIGNAL_ACCOUNT configured — IPC server up but no Signal connection. Run /signal:setup.",
    );
    return;
  }

  try {
    await signalCliManager.start();
    await new Promise((r) => setTimeout(r, 2000));
    await tcp.connect();
    console.error(
      "[signal-daemon] ready — listening for messages and IPC clients",
    );
  } catch (err) {
    console.error(`[signal-daemon] failed to start signal-cli/TCP: ${err}`);
    console.error(
      "[signal-daemon] daemon stays up — IPC server live, retry via restart after configuring",
    );
  }
}

main().catch((err) => {
  console.error(`[signal-daemon] fatal: ${err}`);
  try {
    if (existsSync(PID_FILE)) unlinkSync(PID_FILE);
  } catch {}
  try {
    if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH);
  } catch {}
  process.exit(1);
});
