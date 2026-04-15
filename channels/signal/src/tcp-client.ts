import { Socket } from "node:net";
import { EventEmitter } from "node:events";

export interface SignalMessage {
  type: "message";
  sender: string;
  senderName: string;
  text: string;
  timestamp: number;
  groupId?: string;
  groupName?: string;
  attachments?: string[];
  /** If this message is a reply to another message, the original author's sender id (phone or UUID) */
  quoteAuthor?: string;
  /** If this message is a reply to another message, the original text being quoted */
  quoteText?: string;
}

let requestId = 0;

export function parseJsonRpcMessage(raw: string): SignalMessage | null {
  try {
    const msg = JSON.parse(raw);
    if (msg.method !== "receive") return null;

    const envelope = msg.params?.result?.envelope;
    if (!envelope) return null;

    // Regular incoming message
    const dataMessage = envelope.dataMessage;
    if (dataMessage) {
      if (!dataMessage.message && !dataMessage.attachments?.length) return null;
      const group = dataMessage.groupInfo;
      const ATTACH_DIR = process.env.SIGNAL_ATTACH_DIR ?? `${process.env.HOME}/.local/share/signal-cli/attachments`;
      const attachmentPaths = (dataMessage.attachments ?? [])
        .map((a: Record<string, unknown>) => {
          // signal-cli may provide 'file' (absolute path) or 'id' (just the identifier)
          if (a.file) return a.file as string;
          if (a.id) {
            // Resolve from the attachments directory
            const ext = ((a.contentType as string) ?? "").split("/")[1] ?? "bin";
            const extMap: Record<string, string> = { jpeg: "jpg", png: "png", gif: "gif", webp: "webp" };
            return `${ATTACH_DIR}/${a.id}.${extMap[ext] ?? ext}`;
          }
          return null;
        })
        .filter(Boolean) as string[];
      // Extract quote/reply context if this message is a reply
      const quote = dataMessage.quote;
      const quoteAuthor = quote?.author as string | undefined;
      const quoteText = quote?.text as string | undefined;
      return {
        type: "message" as const,
        sender: envelope.source,
        senderName: envelope.sourceName ?? envelope.source,
        text: dataMessage.message ?? "",
        timestamp: envelope.timestamp ?? Date.now(),
        ...(group ? { groupId: group.groupId, groupName: group.groupName } : {}),
        ...(attachmentPaths.length ? { attachments: attachmentPaths } : {}),
        ...(quoteAuthor ? { quoteAuthor } : {}),
        ...(quoteText ? { quoteText } : {}),
      };
    }

    // Sync message (Note to Self / sent from another linked device)
    const sentMessage = envelope.syncMessage?.sentMessage;
    if (sentMessage) {
      if (!sentMessage.message && !sentMessage.attachments?.length) return null;
      const group = sentMessage.groupInfo;
      const ATTACH_DIR_SYNC = process.env.SIGNAL_ATTACH_DIR ?? `${process.env.HOME}/.local/share/signal-cli/attachments`;
      const attachmentPaths = (sentMessage.attachments ?? [])
        .map((a: Record<string, unknown>) => {
          if (a.file) return a.file as string;
          if (a.id) {
            const ext = ((a.contentType as string) ?? "").split("/")[1] ?? "bin";
            const extMap: Record<string, string> = { jpeg: "jpg", png: "png", gif: "gif", webp: "webp" };
            return `${ATTACH_DIR_SYNC}/${a.id}.${extMap[ext] ?? ext}`;
          }
          return null;
        })
        .filter(Boolean) as string[];
      const syncQuote = sentMessage.quote;
      const syncQuoteAuthor = syncQuote?.author as string | undefined;
      const syncQuoteText = syncQuote?.text as string | undefined;
      return {
        type: "message" as const,
        sender: envelope.source,
        senderName: envelope.sourceName ?? envelope.source,
        text: sentMessage.message ?? "",
        timestamp: envelope.timestamp ?? Date.now(),
        ...(group ? { groupId: group.groupId, groupName: group.groupName } : {}),
        ...(attachmentPaths.length ? { attachments: attachmentPaths } : {}),
        ...(syncQuoteAuthor ? { quoteAuthor: syncQuoteAuthor } : {}),
        ...(syncQuoteText ? { quoteText: syncQuoteText } : {}),
      };
    }

    return null;
  } catch {
    return null;
  }
}

export function buildJsonRpcRequest(
  method: string,
  params: Record<string, unknown>
): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id: `req-${++requestId}`,
    method,
    params,
  });
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

export class SignalTcpClient extends EventEmitter {
  private socket: Socket | null = null;
  private buffer = "";
  private pending = new Map<string, PendingRequest>();
  private reconnectCount = 0;
  private maxReconnects = 3;
  private stopping = false;
  private account: string;

  constructor(
    private host: string,
    private port: number,
    account?: string
  ) {
    super();
    this.account = account ?? "";
  }

  async connect(): Promise<void> {
    this.stopping = false;
    this.reconnectCount = 0;
    await this.doConnect();
  }

  private async doConnect(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket = new Socket();
      this.socket.connect(this.port, this.host, () => {
        this.reconnectCount = 0;
        this.subscribe();
        resolve();
      });
      this.socket.on("error", (err) => {
        this.emit("error", err);
        reject(err);
      });
      this.socket.on("close", () => {
        this.emit("close");
        if (!this.stopping) this.maybeReconnect();
      });
      this.socket.on("data", (data) => this.onData(data));
    });
  }

  private async maybeReconnect(): Promise<void> {
    if (this.reconnectCount >= this.maxReconnects) {
      this.emit("error", new Error("TCP reconnect failed after max retries"));
      return;
    }
    this.reconnectCount++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectCount), 30_000);
    this.emit("log", `TCP reconnecting in ${delay}ms (attempt ${this.reconnectCount}/${this.maxReconnects})`);
    await new Promise((r) => setTimeout(r, delay));
    if (!this.stopping) {
      try { await this.doConnect(); } catch { /* error emitted via event */ }
    }
  }

  private onData(data: Buffer): void {
    this.buffer += data.toString();
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop()!;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      try {
        const json = JSON.parse(trimmed);

        if (json.id && this.pending.has(json.id)) {
          const p = this.pending.get(json.id)!;
          this.pending.delete(json.id);
          if (json.error) {
            p.reject(new Error(json.error.message ?? "RPC error"));
          } else {
            p.resolve(json.result);
          }
          continue;
        }

        const msg = parseJsonRpcMessage(trimmed);
        if (msg) {
          this.emit("message", msg);
        }
      } catch {
        // Malformed JSON - skip
      }
    }
  }

  private subscribe(): void {
    const params: Record<string, unknown> = {};
    if (this.account) params.account = this.account;
    const req = buildJsonRpcRequest("subscribeReceive", params);
    this.socket?.write(req + "\n");
  }

  async send(recipient: string, message: string, account?: string, groupId?: string, attachmentPaths?: string[]): Promise<unknown> {
    const params: Record<string, unknown> = {
      message,
    };
    if (groupId) {
      params["group-id"] = groupId;
    } else {
      params.recipient = [recipient];
    }
    if (account) params.account = account;
    if (attachmentPaths?.length) params.attachment = attachmentPaths;

    const req = buildJsonRpcRequest("send", params);
    const parsed = JSON.parse(req);
    const id = parsed.id;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket?.write(req + "\n");

      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("Send timeout after 30s"));
        }
      }, 30_000);
    });
  }

  disconnect(): void {
    this.stopping = true;
    this.socket?.destroy();
    this.socket = null;
    for (const [, p] of this.pending) {
      p.reject(new Error("Disconnected"));
    }
    this.pending.clear();
  }
}
