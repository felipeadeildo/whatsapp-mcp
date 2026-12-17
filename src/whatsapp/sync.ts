// Identities are learned before anything is stored, so chats and messages land
// under their canonical JIDs.
import type { Chat } from "@oxidezap/baileyrs/lib/Types/Chat.js"
import type { Contact } from "@oxidezap/baileyrs/lib/Types/Contact.js"
import type { WAMessage, WAMessageKey } from "@oxidezap/baileyrs/lib/Types/Message.js"
import { jidNormalizedUser } from "@oxidezap/baileyrs/lib/WABinary/jid-utils.js"
import { proto } from "@oxidezap/baileyrs/lib/WAProto/runtime.js"

import {
  type Archive,
  type ChatInput,
  isRedactedPhone,
  type MessageInput,
  type NameInput,
} from "../store/archive"
import type { NameSource } from "../store/names"
import {
  attachedReactions,
  interpret,
  interpretUpdate,
  type MessageEvent,
  reactionEvent,
  type StoredMessage,
  toNumber,
} from "./message"
import { encodeRaw } from "./raw"
import type { Socket } from "./socket"

const PERSON_SERVERS = ["@s.whatsapp.net", "@lid", "@hosted", "@hosted.lid", "@bot"]

function isPerson(jid: string): boolean {
  return PERSON_SERVERS.some((server) => jid.endsWith(server))
}

// `null` for the status feed, which is not archived.
function normalized(jid: string | null | undefined): string | null {
  if (!jid || jid === "status@broadcast") return null
  return jidNormalizedUser(jid)
}

class Ingest {
  constructor(private readonly archive: Archive) {}

  canonical(jid: string | null | undefined): string | null {
    const id = normalized(jid)
    return id ? this.archive.canonical(id) : null
  }

  pair(jid: string | null | undefined, alt: string | null | undefined): void {
    const a = normalized(jid)
    const b = normalized(alt)
    if (!a || !b || a === b) return
    const lid = [a, b].find((value) => value.endsWith("@lid"))
    const pn = [a, b].find((value) => value.endsWith("@s.whatsapp.net"))
    if (lid && pn) this.archive.learnPair(pn, lid)
  }

  // Live events carry the address book name in `name`. History fills it with
  // `displayName || name || username`, which can be a masked phone or the username.
  contact(contact: Partial<Contact>, origin: "live" | "history"): void {
    const jid = normalized(contact.id)
    if (!jid) return
    if (!isPerson(jid)) {
      if (contact.name) this.archive.learnNames(jid, [{ source: "subject", name: contact.name }])
      return
    }
    this.pair(jid, contact.lid)
    this.pair(jid, contact.phoneNumber)
    const names: NameInput[] = []
    const { name, username } = contact
    if (name && name !== username) {
      let source: NameSource = origin === "live" ? "contact" : "history"
      if (isRedactedPhone(name)) source = "redacted"
      names.push({ source, name })
    }
    if (username) names.push({ source: "username", name: username })
    if (contact.notify) names.push({ source: "push", name: contact.notify })
    if (contact.verifiedName) names.push({ source: "business", name: contact.verifiedName })
    this.archive.learnNames(jid, names)
  }

  chat(chat: Partial<Chat>): ChatInput | null {
    const jid = this.canonical(chat.id)
    if (!jid) return null
    if (chat.name && !isPerson(jid))
      this.archive.learnNames(jid, [{ source: "subject", name: chat.name }])
    return {
      jid,
      unreadCount: chat.unreadCount ?? null,
      lastMessageAt: toNumber(chat.conversationTimestamp) ?? chat.lastMessageRecvTimestamp ?? null,
      archived: chat.archived ?? null,
      pinned: chat.pinned === undefined || chat.pinned === null ? null : chat.pinned > 0,
      mutedUntil: toNumber(chat.muteEndTime),
    }
  }

  learnFromKey(
    key: WAMessageKey,
    pushName: string | null | undefined,
    participant: string | null | undefined = key.participant,
    seenAt?: number,
  ): void {
    this.pair(key.remoteJid, key.remoteJidAlt)
    this.pair(participant, key.participantAlt)
    const sender = key.fromMe ? null : normalized(participant ?? key.remoteJid)
    if (sender && pushName && isPerson(sender)) {
      this.archive.learnNames(sender, [{ source: "push", name: pushName, seenAt }])
    }
  }

  // `created` are the messages the archive did not have; `changes` the edits,
  // deletions and reactions that changed something.
  messages(messages: readonly WAMessage[]): {
    saved: MessageInput[]
    created: MessageInput[]
    changes: ArchiveChange[]
  } {
    const inputs: MessageInput[] = []
    const changes: MessageEvent[] = []
    for (const raw of messages) {
      // History puts a group message's author on the message, not on its key. The
      // message's time dates the name, so an old message cannot outrank today's name.
      this.learnFromKey(
        raw.key,
        raw.pushName,
        raw.key.participant ?? raw.participant,
        toNumber(raw.messageTimestamp) ?? undefined,
      )
      const event = interpret(raw)
      if (event.type === "message") {
        const input = this.toInput(event.message, raw)
        if (input) inputs.push(input)
      } else {
        changes.push(event)
      }
      changes.push(...attachedReactions(raw))
    }
    const created = this.archive.saveMessages(inputs)
    return { saved: inputs, created, changes: this.applyChanges(changes) }
  }

  private toInput(message: StoredMessage, raw: WAMessage): MessageInput | null {
    const chatJid = this.canonical(message.remoteJid)
    if (!chatJid) return null
    return {
      chatJid,
      id: message.id,
      fromMe: message.fromMe,
      senderJid: message.fromMe ? null : this.canonical(message.participant ?? message.remoteJid),
      sentAt: message.sentAt,
      kind: message.kind,
      text: message.text,
      quotedId: message.quotedId,
      quotedSenderJid: this.canonical(message.quotedSender),
      mentions: message.mentions,
      forwarded: message.forwarded,
      media: message.media,
      raw: encodeRaw(raw),
    }
  }

  applyChanges(events: readonly MessageEvent[]): ArchiveChange[] {
    const applied: ArchiveChange[] = []
    for (const event of events) {
      if (event.type === "message" || event.type === "ignored") continue
      const chatJid = this.canonical(event.remoteJid)
      if (!chatJid) continue
      const { id } = event
      if (
        event.type === "edit" &&
        this.archive.applyEdit(chatJid, id, event.text, event.mentions)
      ) {
        applied.push({ type: "edit", chatJid, id })
      }
      if (event.type === "revoke" && this.archive.applyRevoke(chatJid, id)) {
        applied.push({ type: "revoke", chatJid, id })
      }
      if (event.type === "reaction") {
        const senderJid = event.senderJid === null ? null : this.canonical(event.senderJid)
        if (this.archive.saveReaction(chatJid, id, senderJid, event.emoji, event.atMs)) {
          applied.push({ type: "reaction", chatJid, id, senderJid, emoji: event.emoji })
        }
      }
    }
    return applied
  }
}

/** Something new in the archive that came from WhatsApp live, not from history. */
export type ArchiveChange =
  | { readonly type: "message"; readonly chatJid: string; readonly id: string }
  | { readonly type: "edit"; readonly chatJid: string; readonly id: string }
  | { readonly type: "revoke"; readonly chatJid: string; readonly id: string }
  | {
      readonly type: "reaction"
      readonly chatJid: string
      readonly id: string
      // `null` when the reaction is ours.
      readonly senderJid: string | null
      // Empty when the reaction was removed.
      readonly emoji: string
    }

export interface SyncHooks {
  readonly onMessages?: (messages: readonly MessageInput[], source: "live" | "history") => void
  /** Live changes, each once: a message WhatsApp sends again or an echo of our own edit is not news. */
  readonly onChanges?: (changes: readonly ArchiveChange[]) => void
  /** A batch of the initial history arrived. `progress` runs from 0 to 100, or is null when the phone does not say. */
  readonly onHistoryBatch?: (progress: number | null) => void
  /** False drops events, as for a number that does not own the archive. */
  readonly accepts?: () => boolean
}

export function syncArchive(socket: Socket, archive: Archive, hooks: SyncHooks = {}): void {
  const ev = guardedEvents(socket.ev, hooks.accepts ?? (() => true))
  const ingest = new Ingest(archive)
  const chats = (list: readonly Partial<Chat>[]) =>
    archive.saveChats(list.map((chat) => ingest.chat(chat)).filter((chat) => chat !== null))

  ev.on("messaging-history.set", (batch) => {
    for (const { lid, pn } of batch.lidPnMappings ?? []) ingest.pair(lid, pn)
    for (const contact of batch.contacts) ingest.contact(contact, "history")
    chats(batch.chats)
    // Saved first: an optional call would skip evaluating its argument.
    const { saved } = ingest.messages(batch.messages)
    hooks.onMessages?.(saved, "history")
    if (batch.syncType !== proto.HistorySync.HistorySyncType.ON_DEMAND) {
      hooks.onHistoryBatch?.(batch.progress ?? null)
    }
  })

  const changed = (changes: readonly ArchiveChange[]) => {
    if (changes.length > 0) hooks.onChanges?.(changes)
  }

  ev.on("messages.upsert", ({ messages }) => {
    const { saved, created, changes } = ingest.messages(messages)
    hooks.onMessages?.(saved, "live")
    changed([
      ...created.map(({ chatJid, id }): ArchiveChange => ({ type: "message", chatJid, id })),
      ...changes,
    ])
  })

  ev.on("messages.update", (updates) => {
    for (const update of updates) ingest.learnFromKey(update.key, null)
    changed(ingest.applyChanges(updates.map(interpretUpdate)))
  })

  ev.on("messages.reaction", (reactions) => {
    changed(
      ingest.applyChanges(
        reactions.map(({ key, reaction }) => reactionEvent(key, reaction, Date.now())),
      ),
    )
  })

  ev.on("chats.upsert", chats)
  ev.on("chats.update", chats)
  ev.on("chats.delete", (jids) =>
    archive.deleteChats(jids.map((jid) => ingest.canonical(jid)).filter((jid) => jid !== null)),
  )
  ev.on("contacts.upsert", (contacts) =>
    contacts.forEach((contact) => ingest.contact(contact, "live")),
  )
  ev.on("contacts.update", (contacts) =>
    contacts.forEach((contact) => ingest.contact(contact, "live")),
  )
  ev.on("lid-mapping.update", ({ lid, pn }) => ingest.pair(lid, pn))

  const groups = (list: readonly { id?: string | null; subject?: string | null }[]) =>
    chats(list.map((group) => ({ id: group.id ?? undefined, name: group.subject ?? undefined })))
  ev.on("groups.upsert", (list) => {
    for (const group of list)
      group.participants.forEach((participant) => ingest.contact(participant, "live"))
    groups(list)
  })
  ev.on("groups.update", groups)

  ev.on("connection.update", ({ connection }) => {
    const me = socket.user
    if (connection !== "open" || !me) return
    const jid = jidNormalizedUser(me.id)
    ingest.pair(jid, me.lid)
    if (me.name) archive.learnNames(jid, [{ source: "push", name: me.name }])
  })
}

function guardedEvents(ev: Socket["ev"], accepts: () => boolean): Pick<Socket["ev"], "on"> {
  return {
    on: (event, listener) =>
      ev.on(event, (arg) => {
        if (accepts()) listener(arg)
      }),
  }
}

// History carries no group subjects. The bridge lists all groups in one request,
// while Baileys' `groupFetchAllParticipating` asks per group and hits rate limits.
export async function refreshGroupNames(socket: Socket, archive: Archive): Promise<number> {
  const client = socket.waClient
  if (!client) return 0
  const groups = Object.values(await client.groupFetchAllParticipating())
  for (const group of groups) {
    const jid = jidNormalizedUser(group.id)
    archive.saveChats([{ jid }])
    if (group.subject) archive.learnNames(jid, [{ source: "subject", name: group.subject }])
  }
  return groups.length
}
