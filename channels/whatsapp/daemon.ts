#!/usr/bin/env bun
/**
 * WhatsApp daemon for Claude Code.
 *
 * Long-running process that holds the Baileys WhatsApp Web connection and
 * exposes a Unix-socket RPC API for one or many MCP shim clients
 * (channels/whatsapp/server.ts). Frame protocol lives in ./ipc.ts.
 *
 * State (auth, access.json, inbox, qr.txt, pairing-code.txt) lives in
 * $WHATSAPP_STATE_DIR (default: ~/.claude/channels/whatsapp). The daemon
 * also writes its PID to $STATE_DIR/daemon.pid and binds its socket at
 * $STATE_DIR/daemon.sock.
 *
 * Edit this file → `./scripts/whatsapp-daemon.sh restart`. Claude sessions
 * stay alive — the shim reconnects to the new daemon on its own.
 *
 * This is the minimal-viable daemon shipped with the starter. It supports
 * `reply`, `download_attachment`, `list_groups`, and `get_status`. Add
 * `react` / `edit_message` / `delete_message` / quiet-period buffering /
 * voice transcription / etc. when you need them — there's a place in the
 * dispatch switch and a corresponding tool entry in server.ts.
 */

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  downloadMediaMessage,
  type WASocket,
  type WAMessage,
  type proto,
} from '@whiskeysockets/baileys'
import { randomBytes } from 'crypto'
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  renameSync,
  realpathSync,
  unlinkSync,
  existsSync,
  chmodSync,
} from 'fs'
import { homedir } from 'os'
import { join, extname, sep } from 'path'
import { Boom } from '@hapi/boom'
import {
  createServer,
  type Server as NetServer,
  type Socket,
} from 'net'
import {
  SOCK_PATH,
  METHODS,
  NOTIFICATIONS,
  encodeFrame,
  makeFrameDecoder,
  type Frame,
  type RequestFrame,
  type InboundMessageNotification,
} from './ipc.ts'

// ── Directories & constants ──────────────────────────────────────────

const STATE_DIR =
  process.env.WHATSAPP_STATE_DIR ??
  join(homedir(), '.claude', 'channels', 'whatsapp')
const ACCESS_FILE = join(STATE_DIR, 'access.json')
const APPROVED_DIR = join(STATE_DIR, 'approved')
const AUTH_DIR = join(STATE_DIR, 'auth')
const INBOX_DIR = join(STATE_DIR, 'inbox')
const PID_FILE = join(STATE_DIR, 'daemon.pid')

mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 })
mkdirSync(INBOX_DIR, { recursive: true, mode: 0o700 })

// ── Conversation logging ─────────────────────────────────────────────

const CONV_LOGS_DIR =
  process.env.WHATSAPP_LOGS_DIR ??
  join(process.cwd(), 'logs', 'channels', 'whatsapp')
mkdirSync(CONV_LOGS_DIR, { recursive: true })

interface ConvLogEntry {
  ts: string
  direction: 'in' | 'out'
  sender: string
  text: string
  messageId: string
  attachmentKind?: string
}

function logConversation(chatJid: string, entry: ConvLogEntry): void {
  try {
    const safeName = chatJid.replace(/[/\\]/g, '_')
    const logFile = join(CONV_LOGS_DIR, `${safeName}.jsonl`)
    appendFileSync(logFile, JSON.stringify(entry) + '\n')
  } catch (err) {
    process.stderr.write(`whatsapp daemon: failed to log conversation: ${err}\n`)
  }
}

const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
const PHOTO_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp'])

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.rar': 'application/x-rar-compressed',
  '.7z': 'application/x-7z-compressed',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.mp4': 'video/mp4',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
}

// ── Error handlers ───────────────────────────────────────────────────

process.on('unhandledRejection', (err) => {
  process.stderr.write(`whatsapp daemon: unhandled rejection: ${err}\n`)
})
process.on('uncaughtException', (err) => {
  process.stderr.write(`whatsapp daemon: uncaught exception: ${err}\n`)
})

// ── Access control types & helpers ───────────────────────────────────

type PendingEntry = {
  senderId: string
  chatId: string
  createdAt: number
  expiresAt: number
  replies: number
}

type GroupPolicy = {
  requireMention: boolean
  allowFrom: string[]
}

type Access = {
  dmPolicy: 'open' | 'pairing' | 'allowlist' | 'disabled'
  /**
   * The single sender authorized to approve / deny tool-permission prompts
   * and receive routed permission requests. Set on first pairing or via
   * the access skill (`owner set <senderId>`). Without it, only allowFrom
   * gating is in effect — which means *any* whitelisted sender could
   * approve, and that's the gap this field closes.
   */
  ownerId?: string
  allowFrom: string[]
  groups: Record<string, GroupPolicy>
  pending: Record<string, PendingEntry>
  ackReaction?: string
  textChunkLimit?: number
  chunkMode?: 'length' | 'newline'
  replyToMode?: 'off' | 'first' | 'all'
}

function defaultAccess(): Access {
  return {
    dmPolicy: 'pairing',
    allowFrom: [],
    groups: {},
    pending: {},
  }
}

function readAccessFile(): Access {
  try {
    const raw = readFileSync(ACCESS_FILE, 'utf8')
    const parsed = JSON.parse(raw) as Partial<Access>
    return {
      dmPolicy: parsed.dmPolicy ?? 'pairing',
      ownerId: parsed.ownerId,
      allowFrom: parsed.allowFrom ?? [],
      groups: parsed.groups ?? {},
      pending: parsed.pending ?? {},
      ackReaction: parsed.ackReaction,
      textChunkLimit: parsed.textChunkLimit,
      chunkMode: parsed.chunkMode,
      replyToMode: parsed.replyToMode,
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return defaultAccess()
    try {
      renameSync(ACCESS_FILE, `${ACCESS_FILE}.corrupt-${Date.now()}`)
    } catch {}
    process.stderr.write(
      'whatsapp daemon: access.json is corrupt, moved aside. Starting fresh.\n',
    )
    return defaultAccess()
  }
}

function loadAccess(): Access {
  return readAccessFile()
}

function saveAccess(a: Access): void {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 })
  const tmp = ACCESS_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(a, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, ACCESS_FILE)
}

function pruneExpired(a: Access): boolean {
  const now = Date.now()
  let changed = false
  for (const [code, p] of Object.entries(a.pending)) {
    if (p.expiresAt < now) {
      delete a.pending[code]
      changed = true
    }
  }
  return changed
}

/**
 * Resolve the effective owner sender-id given an access policy.
 *
 * Preferred: explicit `ownerId` field (set via the access skill or auto-set
 * on first pairing).
 *
 * Fallback for legacy access.json with no ownerId set: if exactly one
 * sender is in allowFrom, treat that one as the implicit owner. Logs a
 * warning so the operator notices and migrates explicitly. If allowFrom
 * has 0 or >1 entries, returns null — permission flow is then closed
 * until the operator sets ownerId.
 */
function effectiveOwnerId(access: Access): string | null {
  if (access.ownerId) return access.ownerId
  if (access.allowFrom.length === 1) {
    process.stderr.write(
      `whatsapp daemon: WARNING — access.json has no ownerId; falling back to single allowFrom entry "${access.allowFrom[0]}". Set explicitly via /whatsapp:access owner set <senderId> to silence this.\n`,
    )
    return access.allowFrom[0]!
  }
  return null
}

/**
 * Check whether a given (sender, chat) pair is authorized to approve / deny
 * permission prompts. The two-part rule: sender must be the resolved owner,
 * AND the chat must be the owner's DM (not a group). Group approvals are
 * never accepted because group membership is a wider trust boundary than
 * the owner-only invariant requires.
 */
function isPermissionApprovalAuthorized(
  senderId: string,
  chatJid: string,
  access: Access,
): boolean {
  const owner = effectiveOwnerId(access)
  if (!owner) return false
  if (senderId !== owner) return false
  if (isGroup(chatJid)) return false
  // Chat must be the owner's own DM thread (not a different DM that owner
  // somehow types into — e.g. if owner is allowlisted under multiple JIDs).
  const chatSenderId = jidToSenderId(chatJid)
  return chatSenderId === owner
}

function assertAllowedChat(chat_id: string): void {
  if (isGroup(chat_id)) return
  const access = loadAccess()
  const senderId = jidToSenderId(chat_id)
  if (access.allowFrom.includes(senderId)) return
  if (access.allowFrom.includes(chat_id)) return
  if (chat_id in access.groups) return
  throw new Error(
    `chat ${chat_id} is not allowlisted — add via /whatsapp:access`,
  )
}

// ── WhatsApp JID helpers ─────────────────────────────────────────────

// WhatsApp JIDs:
//   user@s.whatsapp.net (DM, legacy)
//   user@lid (DM, Linked ID — newer WhatsApp format)
//   group-id@g.us (group)
function isDM(jid: string): boolean {
  return jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')
}

function isGroup(jid: string): boolean {
  return jid.endsWith('@g.us')
}

function stripDevice(jid: string): string {
  return jid.replace(/:\d+@/, '@')
}

function jidToSenderId(jid: string): string {
  return jid
    .replace(/:\d+@/, '@')
    .replace(/@s\.whatsapp\.net$/, '')
    .replace(/@g\.us$/, '')
    .replace(/@lid$/, '')
}

function toJid(phoneOrJid: string): string {
  if (phoneOrJid.includes('@')) return phoneOrJid
  const num = phoneOrJid.replace(/^\+/, '')
  return `${num}@s.whatsapp.net`
}

function assertSendable(f: string): void {
  let real: string, stateReal: string
  try {
    real = realpathSync(f)
    stateReal = realpathSync(STATE_DIR)
  } catch {
    return
  }
  const inbox = join(stateReal, 'inbox')
  if (real.startsWith(stateReal + sep) && !real.startsWith(inbox + sep)) {
    throw new Error(`refusing to send channel state: ${f}`)
  }
}

// ── Gate: decide deliver / drop / pair ───────────────────────────────

type GateResult =
  | { action: 'deliver'; access: Access }
  | { action: 'drop' }
  | { action: 'pair'; code: string; isResend: boolean }

function gate(senderJid: string, chatJid: string): GateResult {
  const access = loadAccess()
  const pruned = pruneExpired(access)
  if (pruned) saveAccess(access)

  if (access.dmPolicy === 'disabled') return { action: 'drop' }

  const senderId = jidToSenderId(senderJid)

  if (isDM(chatJid)) {
    if (access.allowFrom.includes(senderId)) return { action: 'deliver', access }
    if (access.dmPolicy === 'open') return { action: 'deliver', access }
    if (access.dmPolicy === 'allowlist') return { action: 'drop' }

    for (const [code, p] of Object.entries(access.pending)) {
      if (p.senderId === senderId) {
        if ((p.replies ?? 1) >= 2) return { action: 'drop' }
        p.replies = (p.replies ?? 1) + 1
        saveAccess(access)
        return { action: 'pair', code, isResend: true }
      }
    }
    if (Object.keys(access.pending).length >= 3) return { action: 'drop' }

    const code = randomBytes(3).toString('hex')
    const now = Date.now()
    access.pending[code] = {
      senderId,
      chatId: chatJid,
      createdAt: now,
      expiresAt: now + 60 * 60 * 1000,
      replies: 1,
    }
    saveAccess(access)
    return { action: 'pair', code, isResend: false }
  }

  if (isGroup(chatJid)) {
    const policy = access.groups[chatJid]
    if (!policy) return { action: 'deliver', access }
    const groupAllowFrom = policy.allowFrom ?? []
    if (groupAllowFrom.length > 0 && !groupAllowFrom.includes(senderId)) {
      return { action: 'drop' }
    }
    return { action: 'deliver', access }
  }

  return { action: 'drop' }
}

// ── Text chunking ────────────────────────────────────────────────────

const MAX_CHUNK_LIMIT = 4096

function chunk(
  text: string,
  limit: number,
  mode: 'length' | 'newline',
): string[] {
  if (text.length <= limit) return [text]
  if (mode === 'newline') {
    const chunks: string[] = []
    let buf = ''
    for (const line of text.split('\n')) {
      if (buf.length + line.length + 1 > limit && buf.length > 0) {
        chunks.push(buf)
        buf = ''
      }
      buf += (buf ? '\n' : '') + line
    }
    if (buf) chunks.push(buf)
    if (chunks.every((c) => c.length <= limit)) return chunks
  }
  const chunks: string[] = []
  for (let i = 0; i < text.length; i += limit) {
    chunks.push(text.slice(i, i + limit))
  }
  return chunks
}

// ── Baileys socket ───────────────────────────────────────────────────

let sock: WASocket | null = null
let myJid = ''
let connected = false
let latestPairingCode: string | null = null

async function connectWhatsApp(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
  const { version } = await fetchLatestBaileysVersion()

  const silentLogger = {
    level: 'error',
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (...args: unknown[]) =>
      process.stderr.write(
        `whatsapp daemon [baileys]: ${args.join(' ')}\n`,
      ),
    fatal: (...args: unknown[]) =>
      process.stderr.write(
        `whatsapp daemon [baileys]: FATAL ${args.join(' ')}\n`,
      ),
    child: () =>
      ({
        level: 'error',
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        fatal: () => {},
        child: () => ({}) as any,
      }) as any,
  }

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, silentLogger as any),
    },
    printQRInTerminal: false,
    logger: silentLogger as any,
  })

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      const qrFile = join(STATE_DIR, 'qr.txt')
      writeFileSync(qrFile, qr, { mode: 0o600 })
      process.stderr.write(
        `whatsapp daemon: QR code saved to ${qrFile}\n` +
          `whatsapp daemon: scan it with WhatsApp > Linked Devices > Link a Device\n` +
          `whatsapp daemon: to render: npx qrcode-terminal < ${qrFile}\n` +
          `whatsapp daemon: or set WHATSAPP_PHONE=+1234567890 for an 8-digit pairing code\n`,
      )

      const phone = process.env.WHATSAPP_PHONE
      if (phone && sock) {
        try {
          const code = await sock.requestPairingCode(phone.replace(/^\+/, ''))
          latestPairingCode = code
          process.stderr.write(
            `whatsapp daemon: pairing code for ${phone}: ${code}\n`,
          )
          const codeFile = join(STATE_DIR, 'pairing-code.txt')
          writeFileSync(codeFile, `Pairing code: ${code}\nPhone: ${phone}\n`, {
            mode: 0o600,
          })
        } catch (err) {
          process.stderr.write(
            `whatsapp daemon: pairing code request failed: ${err}\n`,
          )
        }
      }
    }

    if (connection === 'close') {
      connected = false
      const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode
      const shouldReconnect =
        statusCode !== DisconnectReason.loggedOut && statusCode !== 440

      process.stderr.write(
        `whatsapp daemon: connection closed (code: ${statusCode}). ${
          statusCode === 440
            ? 'Session replaced — exiting.'
            : shouldReconnect
              ? 'Reconnecting...'
              : 'Logged out — delete auth/ to re-pair.'
        }\n`,
      )

      if (statusCode === 440) {
        process.exit(1)
      } else if (shouldReconnect) {
        setTimeout(() => connectWhatsApp(), 3000)
      }
    }

    if (connection === 'open') {
      myJid = sock?.user?.id ?? ''
      connected = true
      process.stderr.write(`whatsapp daemon: connected as ${myJid}\n`)
    }
  })

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      if (!msg.message) continue
      if (msg.key.fromMe) continue
      if (msg.key.remoteJid === 'status@broadcast') continue
      await handleInbound(msg)
    }
  })
}

// ── Extract message content ──────────────────────────────────────────

function getMessageText(msg: WAMessage): string {
  const m = msg.message
  if (!m) return ''
  if (m.conversation) return m.conversation
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text
  if (m.imageMessage?.caption) return m.imageMessage.caption
  if (m.videoMessage?.caption) return m.videoMessage.caption
  if (m.documentMessage?.caption) return m.documentMessage.caption
  return ''
}

type AttachmentInfo = {
  kind: 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker'
  mime: string
  size?: number
  name?: string
  message: proto.IMessage
}

function getAttachmentInfo(msg: WAMessage): AttachmentInfo | null {
  const m = msg.message
  if (!m) return null
  if (m.imageMessage) {
    return {
      kind: 'image',
      mime: m.imageMessage.mimetype ?? 'image/jpeg',
      size: m.imageMessage.fileLength
        ? Number(m.imageMessage.fileLength)
        : undefined,
      message: m,
    }
  }
  if (m.videoMessage) {
    return {
      kind: 'video',
      mime: m.videoMessage.mimetype ?? 'video/mp4',
      size: m.videoMessage.fileLength
        ? Number(m.videoMessage.fileLength)
        : undefined,
      message: m,
    }
  }
  if (m.audioMessage) {
    const isVoice = m.audioMessage.ptt === true
    return {
      kind: isVoice ? 'voice' : 'audio',
      mime: m.audioMessage.mimetype ?? 'audio/ogg',
      size: m.audioMessage.fileLength
        ? Number(m.audioMessage.fileLength)
        : undefined,
      message: m,
    }
  }
  if (m.documentMessage) {
    return {
      kind: 'document',
      mime: m.documentMessage.mimetype ?? 'application/octet-stream',
      size: m.documentMessage.fileLength
        ? Number(m.documentMessage.fileLength)
        : undefined,
      name: m.documentMessage.fileName ?? undefined,
      message: m,
    }
  }
  if (m.stickerMessage) {
    return {
      kind: 'sticker',
      mime: m.stickerMessage.mimetype ?? 'image/webp',
      size: m.stickerMessage.fileLength
        ? Number(m.stickerMessage.fileLength)
        : undefined,
      message: m,
    }
  }
  return null
}

async function downloadMedia(
  msg: WAMessage,
  attachment: AttachmentInfo,
): Promise<string | undefined> {
  if (!sock) return undefined
  try {
    const buffer = await downloadMediaMessage(msg, 'buffer', {})
    const ext = mimeToExt(attachment.mime)
    const filename = `${Date.now()}-${msg.key.id ?? 'unknown'}${ext}`
    const filepath = join(INBOX_DIR, filename)
    writeFileSync(filepath, buffer as Buffer)
    return filepath
  } catch (err) {
    process.stderr.write(`whatsapp daemon: media download failed: ${err}\n`)
    return undefined
  }
}

function mimeToExt(mime: string): string {
  const map: Record<string, string> = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'audio/ogg': '.ogg',
    'audio/ogg; codecs=opus': '.ogg',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'application/pdf': '.pdf',
  }
  return map[mime] ?? '.bin'
}

// In-memory caches keyed by message_id (no persistence — restart = forget).
const sentMessages = new Map<string, proto.IMessageKey>()
const receivedMessages = new Map<string, WAMessage>()
const lastKnownJids = new Map<string, string>()
let latestPermissionRequestId: string | null = null
const pendingPermissions = new Map<
  string,
  { tool_name: string; description: string; input_preview: string }
>()

// ── Handle inbound message ──────────────────────────────────────────

const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

async function handleInbound(msg: WAMessage): Promise<void> {
  const chatJid = msg.key.remoteJid
  if (!chatJid) return

  if (msg.key.id) {
    receivedMessages.set(msg.key.id, msg)
    if (receivedMessages.size > 500) {
      const oldest = receivedMessages.keys().next().value
      if (oldest) receivedMessages.delete(oldest)
    }
  }

  const senderJid =
    isGroup(chatJid) ? (msg.key.participant ?? chatJid) : chatJid
  const result = gate(senderJid, chatJid)

  if (result.action === 'drop') return

  if (result.action === 'deliver' && isGroup(chatJid)) {
    const groupPolicy = result.access.groups?.[chatJid]
    if (groupPolicy?.requireMention && myJid) {
      const text = getMessageText(msg)
      const mentionedIds =
        msg.message?.extendedTextMessage?.contextInfo?.mentionedJid ?? []
      const myIds = new Set<string>([
        myJid,
        stripDevice(myJid),
        jidToSenderId(myJid),
      ])
      const myLid = sock?.user?.lid
      if (myLid) {
        myIds.add(myLid)
        myIds.add(stripDevice(myLid))
        myIds.add(jidToSenderId(myLid))
      }
      const myPhone = (sock?.user as any)?.phoneNumber
      if (myPhone) {
        myIds.add(myPhone)
        myIds.add(stripDevice(myPhone))
        myIds.add(jidToSenderId(myPhone))
      }
      const hasMention =
        mentionedIds.some(
          (id) =>
            myIds.has(id) ||
            myIds.has(stripDevice(id)) ||
            myIds.has(jidToSenderId(id)),
        ) ||
        [...myIds].some((id) => text.includes(id) || text.includes('@' + id))
      if (!hasMention) return
    }
  }

  if (result.action === 'pair') {
    if (!sock) return
    const pairMsg = result.isResend
      ? `Your pairing code is still: ${result.code}\n\nAsk the device owner to run in their Claude Code session:\n/whatsapp:access pair ${result.code}`
      : `Hi! This bot is connected to Claude Code.\n\nYour pairing code: ${result.code}\n\nAsk the device owner to run in their Claude Code session:\n/whatsapp:access pair ${result.code}\n\nThis code expires in 1 hour.`
    await sock.sendMessage(chatJid, { text: pairMsg }).catch((err) => {
      process.stderr.write(
        `whatsapp daemon: failed to send pairing code: ${err}\n`,
      )
    })
    return
  }

  // action === 'deliver'
  const { access } = result
  const text = getMessageText(msg)
  const attachment = getAttachmentInfo(msg)
  const senderId = jidToSenderId(senderJid)
  const msgId = msg.key.id ?? ''

  lastKnownJids.set(senderId, chatJid)

  // Permission-reply intercept — gated on owner-only authorization to
  // close the gap where any whitelisted sender (in any chat where the
  // prompt was visible) could approve tool calls.
  const trimmed = text.trim().toLowerCase()
  let permBehavior: 'allow' | 'deny' | null = null
  let permRequestId: string | null = null

  const permMatch = PERMISSION_REPLY_RE.exec(text)
  if (permMatch) {
    permRequestId = permMatch[2]!.toLowerCase()
    permBehavior = permMatch[1]!.toLowerCase().startsWith('y') ? 'allow' : 'deny'
  } else if (
    latestPermissionRequestId &&
    ['1', 'allow', 'yes', 'y'].includes(trimmed)
  ) {
    permRequestId = latestPermissionRequestId
    permBehavior = 'allow'
  } else if (
    latestPermissionRequestId &&
    ['2', 'deny', 'no', 'n'].includes(trimmed)
  ) {
    permRequestId = latestPermissionRequestId
    permBehavior = 'deny'
  }

  if (permBehavior && permRequestId) {
    if (!isPermissionApprovalAuthorized(senderId, chatJid, access)) {
      // Reaction-only feedback so the unauthorized approver sees the
      // attempt was noticed but didn't land. No state change.
      process.stderr.write(
        `whatsapp daemon: rejected permission ${permBehavior} from non-owner senderId=${senderId} chat=${chatJid}\n`,
      )
      if (sock && msgId) {
        void sock
          .sendMessage(chatJid, { react: { text: '🔒', key: msg.key } })
          .catch(() => {})
      }
      return
    }
    broadcastNotification(NOTIFICATIONS.permissionResolution, {
      request_id: permRequestId,
      approved: permBehavior === 'allow',
    })
    latestPermissionRequestId = null
    pendingPermissions.delete(permRequestId)
    if (sock && msgId) {
      const emoji = permBehavior === 'allow' ? '✅' : '❌'
      void sock
        .sendMessage(chatJid, { react: { text: emoji, key: msg.key } })
        .catch(() => {})
    }
    return
  }

  if (sock) {
    void sock.sendPresenceUpdate('composing', chatJid).catch(() => {})
  }

  if (access.ackReaction && msgId && sock) {
    void sock
      .sendMessage(chatJid, {
        react: { text: access.ackReaction, key: msg.key },
      })
      .catch(() => {})
  }

  // Eagerly download media (WhatsApp media keys expire)
  let imagePath: string | undefined
  let mediaPath: string | undefined
  if (attachment?.kind === 'image') {
    imagePath = await downloadMedia(msg, attachment)
  } else if (
    attachment?.kind === 'video' ||
    attachment?.kind === 'audio' ||
    attachment?.kind === 'voice'
  ) {
    mediaPath = await downloadMedia(msg, attachment)
  }

  const meta: Record<string, string> = {
    chat_id: chatJid,
    message_id: msgId,
    user: senderId,
    user_id: senderId,
    ts: new Date((msg.messageTimestamp as number) * 1000).toISOString(),
  }

  if (imagePath) meta.image_path = imagePath

  if (
    mediaPath &&
    (attachment?.kind === 'video' ||
      attachment?.kind === 'audio' ||
      attachment?.kind === 'voice')
  ) {
    if (attachment.kind === 'video') {
      meta.image_path = mediaPath
    } else if (attachment.kind === 'voice') {
      meta.voice_path = mediaPath
      meta.attachment_kind = 'voice'
    } else {
      meta.attachment_message_id = msgId
      meta.attachment_kind = attachment.kind
    }
    if (attachment.size != null) meta.attachment_size = String(attachment.size)
    if (attachment.mime) meta.attachment_mime = attachment.mime
    if (attachment.name) meta.attachment_name = attachment.name
  } else if (attachment && attachment.kind !== 'image') {
    meta.attachment_kind = attachment.kind
    meta.attachment_message_id = msgId
    if (attachment.size != null) meta.attachment_size = String(attachment.size)
    if (attachment.mime) meta.attachment_mime = attachment.mime
    if (attachment.name) meta.attachment_name = attachment.name
  }

  logConversation(chatJid, {
    ts: meta.ts,
    direction: 'in',
    sender: senderId,
    text: text || (attachment ? `(${attachment.kind} message)` : ''),
    messageId: msgId,
    ...(attachment?.kind ? { attachmentKind: attachment.kind } : {}),
  })

  const payload: InboundMessageNotification = {
    meta,
    text: text || (attachment ? `(${attachment.kind} message)` : ''),
    attachmentKind: attachment?.kind,
  }
  broadcastNotification(NOTIFICATIONS.inboundMessage, payload)
}

// ── Approval polling ─────────────────────────────────────────────────

function checkApprovals(): void {
  let files: string[]
  try {
    files = readdirSync(APPROVED_DIR)
  } catch {
    return
  }
  if (files.length === 0) return
  for (const senderId of files) {
    const file = join(APPROVED_DIR, senderId)
    let chatJid: string
    try {
      chatJid = readFileSync(file, 'utf8').trim()
      if (!chatJid.includes('@')) chatJid = toJid(chatJid)
    } catch {
      chatJid = toJid(senderId)
    }
    if (sock) {
      void sock
        .sendMessage(chatJid, { text: 'Paired! Say hi to Claude.' })
        .then(
          () => rmSync(file, { force: true }),
          (err) => {
            process.stderr.write(
              `whatsapp daemon: failed to send approval confirm: ${err}\n`,
            )
            rmSync(file, { force: true })
          },
        )
    }
  }
}
setInterval(checkApprovals, 5000).unref()

// ── Inbox cleanup ────────────────────────────────────────────────────

function cleanupInbox(): void {
  const MAX_AGE_MS = 48 * 60 * 60 * 1000
  const now = Date.now()
  let deleted = 0
  try {
    const files = readdirSync(INBOX_DIR)
    for (const file of files) {
      const filePath = join(INBOX_DIR, file)
      const stat = statSync(filePath)
      if (now - stat.mtimeMs > MAX_AGE_MS) {
        rmSync(filePath, { force: true })
        deleted++
      }
    }
    if (deleted > 0) {
      process.stderr.write(
        `whatsapp daemon: cleaned up ${deleted} inbox files older than 48h\n`,
      )
    }
  } catch (err) {
    process.stderr.write(`whatsapp daemon: inbox cleanup error: ${err}\n`)
  }
}
cleanupInbox()
setInterval(cleanupInbox, 24 * 60 * 60 * 1000).unref()

// ── IPC server ───────────────────────────────────────────────────────

interface ClientCtx {
  sock: Socket
  decoder: ReturnType<typeof makeFrameDecoder>
}

const clients = new Set<ClientCtx>()
const subscribers = new Set<ClientCtx>()

function safeWrite(ctx: ClientCtx, data: string): void {
  try {
    ctx.sock.write(data)
  } catch (err) {
    process.stderr.write(`whatsapp daemon: client write failed: ${err}\n`)
  }
}

function broadcastNotification(method: string, params: unknown): void {
  const data = encodeFrame({ type: 'notification', method, params })
  for (const ctx of subscribers) {
    try {
      ctx.sock.write(data)
    } catch (err) {
      process.stderr.write(`whatsapp daemon: notification write failed: ${err}\n`)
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
    ? { type: 'response', id, ok: true, result }
    : { type: 'response', id, ok: false, error: error ?? 'unknown error' }
  safeWrite(ctx, encodeFrame(frame))
}

// ── Outbound worker ──────────────────────────────────────────────────

async function doReply(p: Record<string, any>): Promise<{ message_id?: string }> {
  const chat_id = p.chat_id as string
  const text = (p.text as string) ?? ''
  const reply_to = p.reply_to as string | undefined
  const files = p.files as string[] | undefined
  const mentions = p.mentions as string[] | undefined

  assertAllowedChat(chat_id)
  if (!sock) throw new Error('WhatsApp not connected')

  const access = loadAccess()
  const limit = Math.min(
    access.textChunkLimit ?? MAX_CHUNK_LIMIT,
    MAX_CHUNK_LIMIT,
  )
  const mode = access.chunkMode ?? 'length'
  const chunks = chunk(text, limit, mode)
  const replyToMode = access.replyToMode ?? 'first'

  const sentIds: string[] = []

  for (let i = 0; i < chunks.length; i++) {
    const quoted =
      reply_to && (replyToMode === 'all' || (replyToMode === 'first' && i === 0))
        ? { key: { remoteJid: chat_id, id: reply_to } as proto.IMessageKey }
        : undefined

    const sent = await sock.sendMessage(
      chat_id,
      { text: chunks[i], ...(mentions?.length ? { mentions } : {}) },
      quoted ? { quoted: { key: quoted.key, message: {} } as WAMessage } : undefined,
    )

    if (sent?.key?.id) {
      sentIds.push(sent.key.id)
      sentMessages.set(sent.key.id, sent.key)
    }
  }

  if (files && files.length > 0) {
    for (const f of files) {
      assertSendable(f)
      const stat = statSync(f)
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(
          `file too large: ${f} (${stat.size} bytes, max ${MAX_ATTACHMENT_BYTES})`,
        )
      }
      const ext = extname(f).toLowerCase()
      const buffer = readFileSync(f)

      if (PHOTO_EXTS.has(ext)) {
        const sent = await sock.sendMessage(chat_id, { image: buffer, caption: '' })
        if (sent?.key?.id) sentIds.push(sent.key.id)
      } else if (ext === '.ogg') {
        const sent = await sock.sendMessage(chat_id, {
          audio: buffer,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true,
        })
        if (sent?.key?.id) sentIds.push(sent.key.id)
      } else {
        const mimetype = MIME_TYPES[ext] ?? 'application/octet-stream'
        const sent = await sock.sendMessage(chat_id, {
          document: buffer,
          mimetype,
          fileName: f.split('/').pop() ?? 'file',
        })
        if (sent?.key?.id) sentIds.push(sent.key.id)
      }
    }
  }

  logConversation(chat_id, {
    ts: new Date().toISOString(),
    direction: 'out',
    sender: 'self',
    text: text || (files?.length ? `(${files.length} file(s))` : ''),
    messageId: sentIds[0] ?? '',
    ...(files?.length ? { attachmentKind: 'file' } : {}),
  })

  return { message_id: sentIds[0] }
}

// ── IPC method dispatch ──────────────────────────────────────────────

async function handleRequest(ctx: ClientCtx, frame: RequestFrame): Promise<void> {
  const { id, method, params } = frame
  try {
    const p = (params ?? {}) as Record<string, any>

    switch (method) {
      case METHODS.reply: {
        const result = await doReply(p)
        sendResponse(ctx, id, true, result)
        return
      }

      case METHODS.downloadAttachment: {
        const chat_id = p.chat_id as string
        const message_id = p.message_id as string
        assertAllowedChat(chat_id)
        const cached = receivedMessages.get(message_id)
        if (!cached) {
          throw new Error(
            `message ${message_id} not found in cache — WhatsApp has no history API, only recent messages are available`,
          )
        }
        const attachment = getAttachmentInfo(cached)
        if (!attachment) {
          throw new Error(`message ${message_id} has no downloadable attachment`)
        }
        const filepath = await downloadMedia(cached, attachment)
        if (!filepath) throw new Error('failed to download media')
        sendResponse(ctx, id, true, { path: filepath })
        return
      }

      case METHODS.listGroups: {
        if (!sock) throw new Error('WhatsApp not connected')
        const groups = await sock.groupFetchAllParticipating()
        const list: Array<{ jid: string; name: string }> = []
        for (const [jid, meta] of Object.entries(groups)) {
          list.push({ jid, name: (meta as any).subject ?? '' })
        }
        sendResponse(ctx, id, true, { groups: list })
        return
      }

      case METHODS.getStatus: {
        sendResponse(ctx, id, true, {
          connected,
          jid: myJid || undefined,
          pairingCode: latestPairingCode ?? undefined,
          qrAvailable: existsSync(join(STATE_DIR, 'qr.txt')),
        })
        return
      }

      case METHODS.relayPermissionRequest: {
        const request_id = p.request_id as string
        const tool_name = (p.tool_name as string) ?? ''
        const description = (p.description as string) ?? ''
        const input_preview = (p.input_preview as string) ?? ''
        if (!request_id) {
          sendResponse(ctx, id, false, undefined, 'missing request_id')
          return
        }
        pendingPermissions.set(request_id, {
          tool_name,
          description,
          input_preview,
        })
        latestPermissionRequestId = request_id

        const text = [
          `--- Permission Request ---`,
          `Tool: *${tool_name}*`,
          `${description}`,
          '',
          input_preview.slice(0, 300),
          '',
          `Reply *1* to Allow`,
          `Reply *2* to Deny`,
        ].join('\n')

        const access = loadAccess()
        // Route permission prompts to the owner's DM only — never to the
        // full allowFrom list. Multi-recipient routing leaks the prompt
        // (which reveals tool name + arguments) and lets non-owners
        // attempt approvals (which the resolver now rejects, but emitting
        // the prompt is itself an information leak).
        const owner = effectiveOwnerId(access)
        if (!owner) {
          process.stderr.write(
            `whatsapp daemon: dropping permission_request — no ownerId set and allowFrom is ambiguous. Run /whatsapp:access owner set <senderId>.\n`,
          )
          sendResponse(ctx, id, false, undefined, 'no owner configured')
          return
        }
        if (sock) {
          const jid = lastKnownJids.get(owner) ?? toJid(owner)
          void sock.sendMessage(jid, { text }).catch((e) => {
            process.stderr.write(
              `whatsapp daemon: permission_request send to owner ${owner} failed: ${e}\n`,
            )
          })
        }
        sendResponse(ctx, id, true, { ok: true })
        return
      }

      default:
        sendResponse(ctx, id, false, undefined, `unknown method: ${method}`)
        return
    }
  } catch (err) {
    sendResponse(
      ctx,
      id,
      false,
      undefined,
      String((err as Error)?.message ?? err),
    )
  }
}

// ── Single-instance & PID file ───────────────────────────────────────

function checkSingleInstance(): void {
  if (!existsSync(PID_FILE)) return
  let pidStr: string
  try {
    pidStr = readFileSync(PID_FILE, 'utf8').trim()
  } catch {
    return
  }
  const pid = Number(pidStr)
  if (!pid || pid === process.pid) return
  let alive = false
  try {
    process.kill(pid, 0)
    alive = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') alive = true
  }
  if (alive) {
    process.stderr.write(
      `whatsapp daemon: another instance is running (pid ${pid}) — refusing to start\n`,
    )
    process.exit(1)
  }
  try {
    unlinkSync(PID_FILE)
  } catch {}
}

function writePidFile(): void {
  writeFileSync(PID_FILE, String(process.pid) + '\n', { mode: 0o600 })
  process.stderr.write(`whatsapp daemon: PID written to ${PID_FILE}\n`)
}

// ── Socket bind & lifecycle ──────────────────────────────────────────

let ipcServer: NetServer | null = null

function startIpcServer(): Promise<void> {
  return new Promise((resolve, reject) => {
    if (existsSync(SOCK_PATH)) {
      try {
        unlinkSync(SOCK_PATH)
      } catch (err) {
        process.stderr.write(
          `whatsapp daemon: could not remove existing socket at ${SOCK_PATH}: ${err}\n`,
        )
      }
    }

    ipcServer = createServer((sock) => {
      const ctx: ClientCtx = { sock, decoder: makeFrameDecoder() }
      clients.add(ctx)
      sock.setEncoding('utf8')

      sock.on('data', (chunk: string) => {
        let frames: Frame[]
        try {
          frames = ctx.decoder.push(chunk)
        } catch (err) {
          process.stderr.write(`whatsapp daemon: frame decode error: ${err}\n`)
          return
        }
        for (const frame of frames) {
          if (!frame || typeof (frame as any).type !== 'string') continue
          if (frame.type === 'subscribe') {
            subscribers.add(ctx)
            continue
          }
          if (frame.type === 'request') {
            void handleRequest(ctx, frame).catch((err) => {
              process.stderr.write(`whatsapp daemon: dispatch error: ${err}\n`)
              try {
                sendResponse(
                  ctx,
                  frame.id,
                  false,
                  undefined,
                  String((err as Error)?.message ?? err),
                )
              } catch {}
            })
            continue
          }
        }
      })

      const cleanup = () => {
        clients.delete(ctx)
        subscribers.delete(ctx)
      }
      sock.on('close', cleanup)
      sock.on('end', cleanup)
      sock.on('error', (err) => {
        process.stderr.write(`whatsapp daemon: client socket error: ${err}\n`)
        cleanup()
      })
    })

    ipcServer.on('error', (err) => {
      process.stderr.write(`whatsapp daemon: IPC server error: ${err}\n`)
      reject(err)
    })

    ipcServer.listen(SOCK_PATH, () => {
      try {
        chmodSync(SOCK_PATH, 0o600)
      } catch (err) {
        process.stderr.write(
          `whatsapp daemon: chmod 0o600 on socket failed: ${err}\n`,
        )
      }
      process.stderr.write(`whatsapp daemon: listening on ${SOCK_PATH}\n`)
      resolve()
    })
  })
}

function gracefulShutdown(signal: string): void {
  process.stderr.write(`whatsapp daemon: received ${signal}, shutting down\n`)
  try {
    if (ipcServer) ipcServer.close()
  } catch {}
  for (const ctx of clients) {
    try {
      ctx.sock.destroy()
    } catch {}
  }
  try {
    if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH)
  } catch {}
  try {
    if (existsSync(PID_FILE)) unlinkSync(PID_FILE)
  } catch {}
  process.exit(0)
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown('SIGINT'))

// ── Start ────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  checkSingleInstance()
  writePidFile()

  // Bind IPC socket BEFORE connecting WhatsApp so the shim can attach
  // during the WA handshake window.
  await startIpcServer()
  await connectWhatsApp()
}

main().catch((err) => {
  process.stderr.write(`whatsapp daemon: fatal: ${err}\n`)
  try {
    if (existsSync(PID_FILE)) unlinkSync(PID_FILE)
  } catch {}
  try {
    if (existsSync(SOCK_PATH)) unlinkSync(SOCK_PATH)
  } catch {}
  process.exit(1)
})
