// WhatsApp addresses one person by phone JID or by LID, so people, chats and
// names live under one canonical JID: the LID when the pair is known. Times are
// Unix seconds.
import type { MediaInfo, MessageKind } from "../whatsapp/message"
import { migrate } from "./migrations"
import {
  type Identity,
  isNameSource,
  type NameRecord,
  type NameSource,
  resolveIdentity,
} from "./names"
import type { SqlDatabase } from "./sql"

const MIGRATIONS = [
  `CREATE TABLE phone_lids (
    pn TEXT PRIMARY KEY,
    lid TEXT NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX phone_lids_by_lid ON phone_lids (lid)`,
  `CREATE TABLE names (
    jid TEXT NOT NULL,
    source TEXT NOT NULL,
    name TEXT NOT NULL,
    seen_at INTEGER NOT NULL,
    UNIQUE (jid, source, name)
  )`,
  `CREATE VIRTUAL TABLE names_fts USING fts5 (
    name, content = 'names', content_rowid = 'rowid',
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER names_fts_insert AFTER INSERT ON names BEGIN
    INSERT INTO names_fts (rowid, name) VALUES (new.rowid, new.name);
  END`,
  `CREATE TRIGGER names_fts_delete AFTER DELETE ON names BEGIN
    INSERT INTO names_fts (names_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
  END`,
  `CREATE TABLE chats (
    jid TEXT PRIMARY KEY,
    unread_count INTEGER NOT NULL DEFAULT 0,
    last_message_at INTEGER,
    archived INTEGER NOT NULL DEFAULT 0,
    pinned INTEGER NOT NULL DEFAULT 0,
    muted_until INTEGER
  )`,
  `CREATE INDEX chats_by_activity ON chats (last_message_at DESC)`,
  `CREATE TABLE messages (
    chat_jid TEXT NOT NULL,
    id TEXT NOT NULL,
    from_me INTEGER NOT NULL,
    sender_jid TEXT,
    sent_at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    quoted_id TEXT,
    mentions TEXT,
    forwarded INTEGER NOT NULL DEFAULT 0,
    media TEXT,
    edited INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    raw BLOB, -- the original protobuf: its key and media keys
    UNIQUE (chat_jid, id)
  )`,
  `CREATE INDEX messages_by_chat ON messages (chat_jid, sent_at DESC)`,
  `CREATE INDEX messages_by_sender ON messages (sender_jid, sent_at DESC)`,
  `CREATE VIRTUAL TABLE messages_fts USING fts5 (
    text, content = 'messages', content_rowid = 'rowid',
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.rowid, new.text);
  END`,
  `CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END`,
  `CREATE TRIGGER messages_fts_update AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO messages_fts (rowid, text) VALUES (new.rowid, new.text);
  END`,
  `CREATE TABLE reactions (
    chat_jid TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sender_jid TEXT NOT NULL,
    emoji TEXT NOT NULL,
    reacted_at INTEGER NOT NULL,
    PRIMARY KEY (chat_jid, message_id, sender_jid)
  ) WITHOUT ROWID`,
  `CREATE INDEX reactions_by_sender ON reactions (sender_jid)`,
  `CREATE TABLE sent (
    request_key TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  // What a voice or audio message says, once a read asked for it. "" is no speech.
  `ALTER TABLE messages ADD COLUMN transcript TEXT`,
  `DROP TRIGGER messages_fts_insert`,
  `DROP TRIGGER messages_fts_delete`,
  `DROP TRIGGER messages_fts_update`,
  `DROP TABLE messages_fts`,
  `CREATE VIRTUAL TABLE messages_fts USING fts5 (
    text, transcript, content = 'messages', content_rowid = 'rowid',
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text, transcript) VALUES (new.rowid, new.text, new.transcript);
  END`,
  `CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text, transcript)
    VALUES ('delete', old.rowid, old.text, old.transcript);
  END`,
  `CREATE TRIGGER messages_fts_update AFTER UPDATE OF text, transcript ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text, transcript)
    VALUES ('delete', old.rowid, old.text, old.transcript);
    INSERT INTO messages_fts (rowid, text, transcript) VALUES (new.rowid, new.text, new.transcript);
  END`,
  `INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')`,
  // What an image shows and the text in it, once view_media opened it.
  `ALTER TABLE messages ADD COLUMN description TEXT`,
  `DROP TRIGGER messages_fts_insert`,
  `DROP TRIGGER messages_fts_delete`,
  `DROP TRIGGER messages_fts_update`,
  `DROP TABLE messages_fts`,
  `CREATE VIRTUAL TABLE messages_fts USING fts5 (
    text, transcript, description, content = 'messages', content_rowid = 'rowid',
    tokenize = 'unicode61 remove_diacritics 2'
  )`,
  `CREATE TRIGGER messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text, transcript, description)
    VALUES (new.rowid, new.text, new.transcript, new.description);
  END`,
  `CREATE TRIGGER messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text, transcript, description)
    VALUES ('delete', old.rowid, old.text, old.transcript, old.description);
  END`,
  `CREATE TRIGGER messages_fts_update AFTER UPDATE OF text, transcript, description ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text, transcript, description)
    VALUES ('delete', old.rowid, old.text, old.transcript, old.description);
    INSERT INTO messages_fts (rowid, text, transcript, description)
    VALUES (new.rowid, new.text, new.transcript, new.description);
  END`,
  `INSERT INTO messages_fts (messages_fts) VALUES ('rebuild')`,
  // Who wrote the message a reply quotes, so a reply to this account is known as one.
  `ALTER TABLE messages ADD COLUMN quoted_sender TEXT`,
]

const OWN_REACTION_SENDER = "me"

const PN_SUFFIX = "@s.whatsapp.net"
const LID_SUFFIX = "@lid"
// SQLite binds at most 100 parameters per query.
const IN_CHUNK = 90

export interface NameInput {
  readonly source: NameSource
  readonly name: string
  readonly seenAt?: number | undefined
}

// Absent fields keep their stored value.
export interface ChatInput {
  readonly jid: string
  readonly unreadCount?: number | null
  readonly lastMessageAt?: number | null
  readonly archived?: boolean | null
  readonly pinned?: boolean | null
  readonly mutedUntil?: number | null
}

// Chat and sender must already be canonical.
export interface MessageInput {
  readonly chatJid: string
  readonly id: string
  readonly fromMe: boolean
  readonly senderJid: string | null
  readonly sentAt: number
  readonly kind: MessageKind
  readonly text: string | null
  readonly quotedId: string | null
  readonly quotedSenderJid?: string | null | undefined
  readonly mentions: readonly string[]
  readonly forwarded: boolean
  readonly media: MediaInfo | null
  readonly raw: Uint8Array | null
}

export type ChatType = "direct" | "group" | "channel" | "broadcast"

export function chatTypeOf(jid: string): ChatType {
  if (jid.endsWith("@g.us")) return "group"
  if (jid.endsWith("@newsletter")) return "channel"
  if (jid.endsWith("@broadcast")) return "broadcast"
  return "direct"
}

export interface ChatSummary {
  readonly jid: string
  readonly name: string | null
  readonly phone: string | null
  readonly type: ChatType
  readonly unreadCount: number
  readonly lastMessageAt: number | null
  readonly archived: boolean
  readonly pinned: boolean
}

// `matched` is the name that matched, when it is not the display name.
export type Match<T> = T & { readonly matched: string | null }

export interface Mention {
  // As written in the text after `@`.
  readonly user: string
  readonly jid: string
  readonly name: string | null
  readonly phone: string | null
}

export interface ArchivedMessage {
  readonly chatJid: string
  readonly chatName: string | null
  readonly id: string
  readonly fromMe: boolean
  readonly senderJid: string | null
  readonly senderName: string | null
  readonly sentAt: number
  readonly kind: MessageKind
  readonly text: string | null
  readonly quotedId: string | null
  // The quoted message's author, when the reply named one; null for this account's own.
  readonly quotedSenderJid: string | null
  // Whether the quoted message is this account's, when the archive has it.
  readonly quotedFromMe: boolean | null
  readonly mentions: readonly Mention[]
  readonly forwarded: boolean
  readonly media: MediaInfo | null
  // Null until transcribed; "" when nothing was said.
  readonly transcript: string | null
  // Null until view_media described the image.
  readonly description: string | null
  readonly edited: boolean
  readonly deleted: boolean
  readonly reactions: readonly { readonly emoji: string; readonly senderJid: string }[]
}

export interface SearchHit extends ArchivedMessage {
  // Hits are wrapped in `[` and `]`.
  readonly snippet: string
}

export interface ArchiveStats {
  readonly people: number
  readonly chats: number
  readonly messages: number
  readonly oldestMessageAt: number | null
  readonly newestMessageAt: number | null
}

export interface MessageQuery {
  readonly chatJid: string
  readonly limit: number
  readonly before?: number | undefined
  readonly after?: number | undefined
  readonly senderJid?: string | undefined
}

export interface SearchQuery {
  readonly query: string
  readonly limit: number
  readonly chatJid?: string | undefined
  readonly senderJid?: string | undefined
  readonly before?: number | undefined
  readonly after?: number | undefined
}

export interface ChatListQuery {
  readonly limit: number
  readonly offset: number
  readonly unreadOnly: boolean
  readonly type: "all" | "groups" | "direct"
  readonly includeArchived: boolean
}

type ChatRow = {
  jid: string
  unread_count: number
  last_message_at: number | null
  archived: number
  pinned: number
}

type MessageRow = {
  chat_jid: string
  id: string
  from_me: number
  sender_jid: string | null
  sent_at: number
  kind: string
  text: string | null
  quoted_id: string | null
  quoted_sender: string | null
  quoted_from_me: number | null
  mentions: string | null
  forwarded: number
  media: string | null
  transcript: string | null
  description: string | null
  edited: number
  deleted: number
}

const MESSAGE_COLUMNS = `m.chat_jid, m.id, m.from_me, m.sender_jid, m.sent_at, m.kind, m.text, m.quoted_id,
  m.quoted_sender, (SELECT q.from_me FROM messages q WHERE q.chat_jid = m.chat_jid AND q.id = m.quoted_id)
  AS quoted_from_me, m.mentions, m.forwarded, m.media, m.transcript, m.description, m.edited, m.deleted`

const CHAT_COLUMNS = "c.jid, c.unread_count, c.last_message_at, c.archived, c.pinned"

const MESSAGE_KINDS: ReadonlySet<string> = new Set<MessageKind>([
  "text",
  "image",
  "video",
  "video_note",
  "audio",
  "voice",
  "document",
  "sticker",
  "album",
  "location",
  "live_location",
  "contact",
  "poll",
  "event",
  "group_invite",
  "pin",
  "unavailable",
  "other",
])

function isMessageKind(kind: string): kind is MessageKind {
  return MESSAGE_KINDS.has(kind)
}

function parseMedia(json: string | null): MediaInfo | null {
  if (!json) return null
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `saveMessages` from a MediaInfo, never by anyone else
  return JSON.parse(json) as MediaInfo
}

function parseMentions(json: string | null): string[] {
  if (!json) return []
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `saveMessages` from a string[], never by anyone else
  return JSON.parse(json) as string[]
}

function userOf(jid: string): string {
  return jid.slice(0, jid.indexOf("@")).split(":")[0] ?? jid
}

// `+<digits>` for a phone JID.
export function phoneOf(pn: string | null): string | null {
  return pn?.endsWith(PN_SUFFIX) ? `+${userOf(pn)}` : null
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size))
  return out
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ")
}

// Quoting every word as a prefix term keeps user input from being FTS5 syntax.
export function toFtsQuery(query: string): string | null {
  const terms = query
    .split(/\s+/)
    .map((term) => term.replaceAll('"', ""))
    .filter((term) => term.length > 0)
  if (terms.length === 0) return null
  return terms.map((term) => `"${term}"*`).join(" ")
}

// History names unknown people with a masked phone such as "+55∙∙∙∙∙∙∙∙08".
export function isRedactedPhone(name: string): boolean {
  return name.includes("∙")
}

export class Archive {
  constructor(private readonly storage: SqlDatabase) {
    migrate(storage, "archive", MIGRATIONS)
  }

  private get sql(): SqlDatabase["sql"] {
    return this.storage.sql
  }

  // A phone JID becomes the person's LID once the pair is known.
  canonical(jid: string): string {
    if (!jid.endsWith(PN_SUFFIX)) return jid
    const row = this.sql
      .exec<{ lid: string }>("SELECT lid FROM phone_lids WHERE pn = ?", jid)
      .next()
    return row.done ? jid : row.value.lid
  }

  // `null` while only the LID is known.
  phoneJidOf(jid: string): string | null {
    if (jid.endsWith(PN_SUFFIX)) return jid
    if (!jid.endsWith(LID_SUFFIX)) return null
    const row = this.sql
      .exec<{ pn: string }>("SELECT pn FROM phone_lids WHERE lid = ? LIMIT 1", jid)
      .next()
    return row.done ? null : row.value.pn
  }

  // Moves what was stored under the phone JID to the LID.
  learnPair(pn: string, lid: string): void {
    const known = this.sql
      .exec<{ lid: string }>("SELECT lid FROM phone_lids WHERE pn = ?", pn)
      .next()
    if (!known.done && known.value.lid === lid) return
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT OR REPLACE INTO phone_lids (pn, lid) VALUES (?, ?)", pn, lid)
      this.rekey(pn, lid)
    })
  }

  // A name seen again refreshes its date.
  learnNames(jid: string, names: readonly NameInput[]): void {
    const id = this.canonical(jid)
    const now = Math.floor(Date.now() / 1000)
    for (const { source, name, seenAt } of names) {
      const trimmed = name.trim()
      if (!trimmed) continue
      this.sql.exec(
        `INSERT INTO names (jid, source, name, seen_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (jid, source, name) DO UPDATE SET seen_at = MAX(seen_at, excluded.seen_at)`,
        id,
        source,
        trimmed,
        seenAt ?? now,
      )
    }
  }

  forgetNames(jid: string, source: NameSource): void {
    this.sql.exec("DELETE FROM names WHERE jid = ? AND source = ?", this.canonical(jid), source)
  }

  // What already exists under `to` wins.
  private rekey(from: string, to: string): void {
    const exec = (query: string) => this.sql.exec(query, to, from)
    exec("UPDATE OR IGNORE messages SET chat_jid = ? WHERE chat_jid = ?")
    exec("UPDATE messages SET sender_jid = ? WHERE sender_jid = ?")
    exec("UPDATE OR IGNORE reactions SET chat_jid = ? WHERE chat_jid = ?")
    exec("UPDATE OR IGNORE reactions SET sender_jid = ? WHERE sender_jid = ?")
    exec("UPDATE OR IGNORE names SET jid = ? WHERE jid = ?")
    this.sql.exec(
      `INSERT INTO chats (jid, unread_count, last_message_at, archived, pinned, muted_until)
       SELECT ?, unread_count, last_message_at, archived, pinned, muted_until FROM chats WHERE jid = ?
       ON CONFLICT (jid) DO UPDATE SET
         unread_count = MAX(chats.unread_count, excluded.unread_count),
         last_message_at = MAX(COALESCE(chats.last_message_at, 0), COALESCE(excluded.last_message_at, 0)),
         archived = MIN(chats.archived, excluded.archived),
         pinned = MAX(chats.pinned, excluded.pinned),
         muted_until = MAX(COALESCE(chats.muted_until, 0), COALESCE(excluded.muted_until, 0))`,
      to,
      from,
    )
    // What could not move already exists under the new JID.
    this.sql.exec("DELETE FROM messages WHERE chat_jid = ?", from)
    this.sql.exec("DELETE FROM reactions WHERE chat_jid = ? OR sender_jid = ?", from, from)
    this.sql.exec("DELETE FROM names WHERE jid = ?", from)
    this.sql.exec("DELETE FROM chats WHERE jid = ?", from)
  }

  private identities(jids: Iterable<string>): Map<string, Identity> {
    const unique = [...new Set(jids)]
    const names = new Map<string, NameRecord[]>()
    const phones = new Map<string, string>()
    for (const chunk of chunks(unique, IN_CHUNK)) {
      const marks = placeholders(chunk.length)
      const nameRows = this.sql.exec<{
        jid: string
        source: string
        name: string
        seen_at: number
      }>(`SELECT jid, source, name, seen_at FROM names WHERE jid IN (${marks})`, ...chunk)
      for (const row of nameRows) {
        if (!isNameSource(row.source)) continue
        const list = names.get(row.jid) ?? []
        list.push({ source: row.source, name: row.name, seenAt: row.seen_at })
        names.set(row.jid, list)
      }
      const phoneRows = this.sql.exec<{ lid: string; pn: string }>(
        `SELECT lid, pn FROM phone_lids WHERE lid IN (${marks})`,
        ...chunk,
      )
      for (const row of phoneRows) phones.set(row.lid, row.pn)
    }
    return new Map(
      unique.map((jid) => [
        jid,
        resolveIdentity(jid, names.get(jid) ?? [], phoneOf(phones.get(jid) ?? jid)),
      ]),
    )
  }

  /** The newest name of each source, for callers that tell them apart. */
  namesBySource(jid: string): Partial<Record<NameSource, string>> {
    const rows = this.sql.exec<{ source: string; name: string }>(
      "SELECT source, name FROM names WHERE jid = ? ORDER BY seen_at",
      this.canonical(jid),
    )
    const out: Partial<Record<NameSource, string>> = {}
    for (const row of rows) if (isNameSource(row.source)) out[row.source] = row.name
    return out
  }

  getPerson(jid: string): Identity {
    const id = this.canonical(jid)
    const identity = this.identities([id]).get(id)
    return identity ?? { jid: id, name: null, phone: phoneOf(id), aliases: [] }
  }

  // `scope` is SQL that narrows the candidates.
  private matchNames(text: string, scope: string, limit: number): Map<string, string | null> {
    const fts = toFtsQuery(text)
    const digits = text.replace(/\D/g, "")
    const phone = digits.length >= 3 ? `%${digits}%` : null
    const rows = this.sql.exec<{ jid: string; matched: string | null }>(
      `WITH hits AS (
         SELECT n.jid, n.name AS matched FROM names_fts JOIN names n ON n.rowid = names_fts.rowid
         WHERE ?1 IS NOT NULL AND names_fts MATCH ?1
         UNION ALL SELECT lid, NULL FROM phone_lids WHERE ?2 IS NOT NULL AND pn LIKE ?2
         UNION ALL SELECT jid, NULL FROM chats WHERE ?2 IS NOT NULL AND jid LIKE ?2
       )
       SELECT h.jid, max(h.matched) AS matched FROM hits h ${scope}
       GROUP BY h.jid LIMIT ?3`,
      fts,
      phone,
      limit,
    )
    return new Map(Array.from(rows, (row) => [row.jid, row.matched]))
  }

  findPeople(text: string, limit: number): Match<Identity>[] {
    const hits = this.matchNames(
      text,
      `WHERE h.jid LIKE '%${LID_SUFFIX}' OR h.jid LIKE '%${PN_SUFFIX}'`,
      limit,
    )
    const identities = this.identities(hits.keys())
    return [...hits].flatMap(([jid, matched]) => {
      const identity = identities.get(jid)
      return identity ? [{ ...identity, matched: matched === identity.name ? null : matched }] : []
    })
  }

  // Returns the messages the archive did not have, so a message WhatsApp sends again
  // is news only once.
  saveMessages(messages: readonly MessageInput[]): MessageInput[] {
    if (messages.length === 0) return []
    return this.storage.transactionSync(() => {
      const created: MessageInput[] = []
      const lastByChat = new Map<string, number>()
      for (const message of messages) {
        const known = !this.sql
          .exec("SELECT 1 FROM messages WHERE chat_jid = ? AND id = ?", message.chatJid, message.id)
          .next().done
        if (!known && !created.some((m) => m.chatJid === message.chatJid && m.id === message.id)) {
          created.push(message)
        }
        this.sql.exec(
          `INSERT INTO messages (chat_jid, id, from_me, sender_jid, sent_at, kind, text, quoted_id,
             quoted_sender, mentions, forwarded, media, raw)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (chat_jid, id) DO UPDATE SET
             sender_jid = excluded.sender_jid,
             kind = excluded.kind,
             text = CASE WHEN edited OR deleted THEN text ELSE excluded.text END,
             quoted_id = excluded.quoted_id,
             quoted_sender = excluded.quoted_sender,
             mentions = excluded.mentions,
             forwarded = excluded.forwarded,
             media = CASE WHEN deleted THEN COALESCE(excluded.media, media) ELSE excluded.media END,
             raw = COALESCE(excluded.raw, raw)`,
          message.chatJid,
          message.id,
          message.fromMe ? 1 : 0,
          message.senderJid,
          message.sentAt,
          message.kind,
          message.text,
          message.quotedId,
          message.quotedSenderJid ?? null,
          message.mentions.length > 0 ? JSON.stringify(message.mentions) : null,
          message.forwarded ? 1 : 0,
          message.media ? JSON.stringify(message.media) : null,
          message.raw ? message.raw.slice().buffer : null,
        )
        const last = lastByChat.get(message.chatJid) ?? 0
        if (message.sentAt > last) lastByChat.set(message.chatJid, message.sentAt)
      }
      for (const [jid, sentAt] of lastByChat) {
        this.sql.exec(
          `INSERT INTO chats (jid, last_message_at) VALUES (?, ?)
           ON CONFLICT (jid) DO UPDATE SET
             last_message_at = MAX(COALESCE(last_message_at, 0), excluded.last_message_at)`,
          jid,
          sentAt,
        )
      }
      return created
    })
  }

  // True when the text or the mentions changed, so the echo of an edit already applied
  // is not news. An edit replaces the mentions too, since `@<user>` becomes a name only
  // when the message mentions the JID.
  applyEdit(chatJid: string, id: string, text: string, mentions: readonly string[]): boolean {
    const mentioned = mentions.length > 0 ? JSON.stringify(mentions) : null
    return (
      this.sql.exec(
        `UPDATE messages SET text = ?, mentions = ?, edited = 1
         WHERE chat_jid = ? AND id = ?
           AND (edited = 0 OR text IS NOT ? OR mentions IS NOT ?)`,
        text,
        mentioned,
        chatJid,
        id,
        text,
        mentioned,
      ).rowsWritten > 0
    )
  }

  saveTranscript(chatJid: string, id: string, transcript: string): void {
    this.sql.exec(
      "UPDATE messages SET transcript = ? WHERE chat_jid = ? AND id = ?",
      transcript,
      chatJid,
      id,
    )
  }

  saveRaw(chatJid: string, id: string, raw: Uint8Array): void {
    this.sql.exec(
      "UPDATE messages SET raw = ? WHERE chat_jid = ? AND id = ?",
      raw.slice().buffer,
      chatJid,
      id,
    )
  }

  saveDescription(chatJid: string, id: string, description: string): void {
    this.sql.exec(
      "UPDATE messages SET description = ? WHERE chat_jid = ? AND id = ?",
      description,
      chatJid,
      id,
    )
  }

  // True when the message was not deleted yet.
  applyRevoke(chatJid: string, id: string): boolean {
    return (
      this.sql.exec(
        "UPDATE messages SET deleted = 1 WHERE chat_jid = ? AND id = ? AND deleted = 0",
        chatJid,
        id,
      ).rowsWritten > 0
    )
  }

  saveReaction(
    chatJid: string,
    messageId: string,
    senderJid: string | null,
    emoji: string,
    atMs: number,
  ): boolean {
    const sender = senderJid ?? OWN_REACTION_SENDER
    if (emoji === "") {
      return (
        this.sql.exec(
          "DELETE FROM reactions WHERE chat_jid = ? AND message_id = ? AND sender_jid = ?",
          chatJid,
          messageId,
          sender,
        ).rowsWritten > 0
      )
    }
    // True when the emoji changed: a newer copy of the same reaction is not news.
    const before = this.sql
      .exec<{ emoji: string }>(
        "SELECT emoji FROM reactions WHERE chat_jid = ? AND message_id = ? AND sender_jid = ?",
        chatJid,
        messageId,
        sender,
      )
      .next()
    const written = this.sql.exec(
      `INSERT INTO reactions (chat_jid, message_id, sender_jid, emoji, reacted_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (chat_jid, message_id, sender_jid) DO UPDATE SET emoji = excluded.emoji, reacted_at = excluded.reacted_at
       WHERE excluded.reacted_at >= reactions.reacted_at`,
      chatJid,
      messageId,
      sender,
      emoji,
      Math.floor(atMs / 1000),
    ).rowsWritten
    return written > 0 && (before.done || before.value.emoji !== emoji)
  }

  saveChats(chats: readonly ChatInput[]): void {
    if (chats.length === 0) return
    this.storage.transactionSync(() => {
      for (const chat of chats) {
        this.sql.exec(
          `INSERT INTO chats (jid, unread_count, last_message_at, archived, pinned, muted_until)
           VALUES (?1, COALESCE(?2, 0), ?3, COALESCE(?4, 0), COALESCE(?5, 0), ?6)
           ON CONFLICT (jid) DO UPDATE SET
             unread_count = COALESCE(?2, unread_count),
             last_message_at = MAX(COALESCE(last_message_at, 0), COALESCE(?3, 0)),
             archived = COALESCE(?4, archived),
             pinned = COALESCE(?5, pinned),
             muted_until = COALESCE(?6, muted_until)`,
          chat.jid,
          chat.unreadCount ?? null,
          chat.lastMessageAt ?? null,
          chat.archived === null || chat.archived === undefined ? null : Number(chat.archived),
          chat.pinned === null || chat.pinned === undefined ? null : Number(chat.pinned),
          chat.mutedUntil ?? null,
        )
      }
    })
  }

  deleteChats(jids: readonly string[]): void {
    this.storage.transactionSync(() => {
      for (const jid of jids) {
        this.sql.exec("DELETE FROM messages WHERE chat_jid = ?", jid)
        this.sql.exec("DELETE FROM reactions WHERE chat_jid = ?", jid)
        this.sql.exec("DELETE FROM chats WHERE jid = ?", jid)
      }
    })
  }

  // Lets a retried send return the first message instead of sending again.
  rememberSend(requestKey: string, messageId: string): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO sent (request_key, message_id, sent_at) VALUES (?, ?, ?)",
      requestKey,
      messageId,
      Math.floor(Date.now() / 1000),
    )
  }

  findSend(requestKey: string, withinSeconds: number): string | null {
    const first = this.sql
      .exec<{ message_id: string }>(
        "SELECT message_id FROM sent WHERE request_key = ? AND sent_at >= ?",
        requestKey,
        Math.floor(Date.now() / 1000) - withinSeconds,
      )
      .next()
    return first.done ? null : first.value.message_id
  }

  listChats(query: ChatListQuery): ChatSummary[] {
    const filters = ["1 = 1"]
    if (query.unreadOnly) filters.push("c.unread_count > 0")
    if (query.type === "groups") filters.push("c.jid LIKE '%@g.us'")
    if (query.type === "direct") {
      filters.push(`(c.jid LIKE '%${LID_SUFFIX}' OR c.jid LIKE '%${PN_SUFFIX}')`)
    }
    if (!query.includeArchived) filters.push("c.archived = 0")
    return this.chatSummaries(
      this.sql
        .exec<ChatRow>(
          `SELECT ${CHAT_COLUMNS} FROM chats c WHERE ${filters.join(" AND ")}
           ORDER BY c.pinned DESC, c.last_message_at DESC NULLS LAST LIMIT ? OFFSET ?`,
          query.limit,
          query.offset,
        )
        .toArray(),
    )
  }

  findChats(text: string, limit: number): Match<ChatSummary>[] {
    const hits = this.matchNames(text, "JOIN chats c ON c.jid = h.jid", 500)
    if (hits.size === 0) return []
    const jids = [...hits.keys()]
    const rows = chunks(jids, IN_CHUNK)
      .flatMap((chunk) =>
        this.sql
          .exec<ChatRow>(
            `SELECT ${CHAT_COLUMNS} FROM chats c WHERE c.jid IN (${placeholders(chunk.length)})`,
            ...chunk,
          )
          .toArray(),
      )
      .toSorted((a, b) => (b.last_message_at ?? 0) - (a.last_message_at ?? 0))
      .slice(0, limit)
    return this.chatSummaries(rows).map((chat) => {
      const matched = hits.get(chat.jid) ?? null
      return { ...chat, matched: matched === chat.name ? null : matched }
    })
  }

  getChat(jid: string): ChatSummary | null {
    const rows = this.sql
      .exec<ChatRow>(`SELECT ${CHAT_COLUMNS} FROM chats c WHERE c.jid = ?`, jid)
      .toArray()
    return this.chatSummaries(rows)[0] ?? null
  }

  private chatSummaries(rows: readonly ChatRow[]): ChatSummary[] {
    const identities = this.identities(rows.map((row) => row.jid))
    return rows.map((row) => {
      const identity = identities.get(row.jid)
      return {
        jid: row.jid,
        name: identity?.name ?? null,
        phone: identity?.phone ?? null,
        type: chatTypeOf(row.jid),
        unreadCount: row.unread_count,
        lastMessageAt: row.last_message_at,
        archived: row.archived === 1,
        pinned: row.pinned === 1,
      }
    })
  }

  // The newest `limit` messages, oldest first.
  getMessages(query: MessageQuery): ArchivedMessage[] {
    const filters = ["m.chat_jid = ?"]
    const params: SqlStorageValue[] = [query.chatJid]
    if (query.before !== undefined) {
      filters.push("m.sent_at < ?")
      params.push(query.before)
    }
    if (query.after !== undefined) {
      filters.push("m.sent_at > ?")
      params.push(query.after)
    }
    if (query.senderJid !== undefined) {
      filters.push("m.sender_jid = ?")
      params.push(query.senderJid)
    }
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE ${filters.join(" AND ")}
         ORDER BY m.sent_at DESC LIMIT ?`,
        ...params,
        query.limit,
      )
      .toArray()
    return this.toMessages(rows.toReversed())
  }

  getMessageContext(chatJid: string, id: string, around: number): ArchivedMessage[] {
    const anchor = this.sql
      .exec<{ sent_at: number }>(
        "SELECT sent_at FROM messages WHERE chat_jid = ? AND id = ?",
        chatJid,
        id,
      )
      .next()
    if (anchor.done) return []
    const at = anchor.value.sent_at
    const select = (where: string, order: "ASC" | "DESC") =>
      this.sql
        .exec<MessageRow>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.chat_jid = ? AND ${where}
           ORDER BY m.sent_at ${order} LIMIT ?`,
          chatJid,
          at,
          id,
          around,
        )
        .toArray()
    const before = select("m.sent_at <= ? AND m.id != ?", "DESC").toReversed()
    const after = select("m.sent_at >= ? AND m.id != ?", "ASC")
    const self = this.sql
      .exec<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.chat_jid = ? AND m.id = ?`,
        chatJid,
        id,
      )
      .toArray()
    return this.toMessages([...before, ...self, ...after])
  }

  getMessage(chatJid: string, id: string): ArchivedMessage | null {
    const rows = this.sql
      .exec<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM messages m WHERE m.chat_jid = ? AND m.id = ?`,
        chatJid,
        id,
      )
      .toArray()
    return this.toMessages(rows)[0] ?? null
  }

  getRaw(chatJid: string, id: string): Uint8Array | null {
    const row = this.sql
      .exec<{ raw: ArrayBuffer | null }>(
        "SELECT raw FROM messages WHERE chat_jid = ? AND id = ?",
        chatJid,
        id,
      )
      .next()
    return row.done || !row.value.raw ? null : new Uint8Array(row.value.raw)
  }

  searchMessages(query: SearchQuery): SearchHit[] {
    const match = toFtsQuery(query.query)
    if (!match) return []
    const filters = ["messages_fts MATCH ?"]
    const params: SqlStorageValue[] = [match]
    if (query.chatJid !== undefined) {
      filters.push("m.chat_jid = ?")
      params.push(query.chatJid)
    }
    if (query.senderJid !== undefined) {
      filters.push("m.sender_jid = ?")
      params.push(query.senderJid)
    }
    if (query.before !== undefined) {
      filters.push("m.sent_at < ?")
      params.push(query.before)
    }
    if (query.after !== undefined) {
      filters.push("m.sent_at > ?")
      params.push(query.after)
    }
    const rows = this.sql
      .exec<MessageRow & { snippet: string }>(
        `SELECT ${MESSAGE_COLUMNS}, snippet(messages_fts, -1, '[', ']', '…', 16) AS snippet
         FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
         WHERE ${filters.join(" AND ")} ORDER BY rank LIMIT ?`,
        ...params,
        query.limit,
      )
      .toArray()
    return this.toMessages(rows).map((message, index) => ({
      ...message,
      snippet: rows[index]?.snippet ?? "",
    }))
  }

  stats(): ArchiveStats {
    const count = (query: string): number => this.sql.exec<{ n: number }>(query).one().n
    const range = this.sql
      .exec<{ oldest: number | null; newest: number | null }>(
        "SELECT min(sent_at) AS oldest, max(sent_at) AS newest FROM messages",
      )
      .one()
    return {
      people: count(
        `SELECT count(*) AS n FROM (
           SELECT jid FROM names WHERE jid LIKE '%${LID_SUFFIX}' OR jid LIKE '%${PN_SUFFIX}'
           UNION SELECT lid FROM phone_lids)`,
      ),
      chats: count("SELECT count(*) AS n FROM chats"),
      messages: count("SELECT count(*) AS n FROM messages"),
      oldestMessageAt: range.oldest,
      newestMessageAt: range.newest,
    }
  }

  oldestMessage(chatJid: string): { id: string; sentAt: number } | null {
    const first = this.sql
      .exec<{ id: string; sent_at: number }>(
        "SELECT id, sent_at FROM messages WHERE chat_jid = ? ORDER BY sent_at ASC LIMIT 1",
        chatJid,
      )
      .next()
    return first.done ? null : { id: first.value.id, sentAt: first.value.sent_at }
  }

  latestIncoming(chatJid: string, limit: number): { id: string }[] {
    return this.sql
      .exec<{ id: string }>(
        "SELECT id FROM messages WHERE chat_jid = ? AND from_me = 0 ORDER BY sent_at DESC LIMIT ?",
        chatJid,
        limit,
      )
      .toArray()
  }

  clear(): void {
    this.storage.transactionSync(() => {
      for (const table of ["messages", "reactions", "chats", "names", "phone_lids", "sent"]) {
        this.sql.exec(`DELETE FROM ${table}`)
      }
    })
  }

  private toMessages(rows: readonly MessageRow[]): ArchivedMessage[] {
    const mentions = rows.map((row) => parseMentions(row.mentions))
    const identities = this.identities([
      ...rows.flatMap((row) => [row.chat_jid, ...(row.sender_jid ? [row.sender_jid] : [])]),
      ...mentions.flat().map((jid) => this.canonical(jid)),
    ])
    const nameOf = (jid: string | null) => (jid ? (identities.get(jid)?.name ?? null) : null)
    return rows.map((row, index) => ({
      chatJid: row.chat_jid,
      chatName: nameOf(row.chat_jid),
      id: row.id,
      fromMe: row.from_me === 1,
      senderJid: row.sender_jid,
      senderName: nameOf(row.sender_jid),
      sentAt: row.sent_at,
      kind: isMessageKind(row.kind) ? row.kind : "other",
      text: row.text,
      quotedId: row.quoted_id,
      quotedSenderJid: row.quoted_sender ? this.canonical(row.quoted_sender) : null,
      quotedFromMe: row.quoted_from_me === null ? null : row.quoted_from_me === 1,
      mentions: (mentions[index] ?? []).map((jid) => {
        const canonical = this.canonical(jid)
        const identity = identities.get(canonical)
        return {
          user: userOf(jid),
          jid: canonical,
          name: identity?.name ?? null,
          phone: identity?.phone ?? phoneOf(canonical),
        }
      }),
      forwarded: row.forwarded === 1,
      media: parseMedia(row.media),
      transcript: row.transcript,
      description: row.description,
      edited: row.edited === 1,
      deleted: row.deleted === 1,
      reactions: this.reactionsOf(row.chat_jid, row.id),
    }))
  }

  private reactionsOf(chatJid: string, messageId: string): ArchivedMessage["reactions"] {
    const rows = this.sql.exec<{ emoji: string; sender_jid: string }>(
      "SELECT emoji, sender_jid FROM reactions WHERE chat_jid = ? AND message_id = ? ORDER BY reacted_at",
      chatJid,
      messageId,
    )
    return Array.from(rows, (row) => ({ emoji: row.emoji, senderJid: row.sender_jid }))
  }
}
