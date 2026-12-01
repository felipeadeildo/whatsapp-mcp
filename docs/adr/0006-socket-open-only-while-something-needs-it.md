# 0006. The socket is open only while something needs it

## Context

The Durable Object held its socket to WhatsApp open all day, and a 30-second alarm rebuilt it after drops and deploys. Cloudflare bills a Durable Object for every second an outbound socket keeps it in memory, at a fixed 128 MB. One account used about 332,000 GB-s a month of the 400,000 that Workers Paid includes. A second object pushed the owner's November 2026 bill to 433,720 GB-s, and Cloudflare bills any excess in blocks of 1 million GB-s, so the 33,720 GB-s over the allowance cost $12.50.

The second object was most likely an abandoned pairing. A QR code that nobody scans expires after about 160 seconds. The socket then closed, and the heartbeat opened a new one with a new QR code, every 30 seconds, forever.

The Hibernation API does not help. It lets an object sleep with WebSockets that clients opened to it, and this object is the client.

WhatsApp keeps what a linked device misses while it is offline and hands it over on the next connection, the way WhatsApp Web catches up when a laptop opens. whatsapp-rust reports the end of that handover, and baileyrs passes it on as `receivedPendingNotifications`.

## Decision

The socket is open only while a lease holds it. `src/tide.ts` decides when, as a pure function of the leases, the clock and two facts about the account: whether a device is linked, and whether a webhook is active. The Durable Object opens and closes the socket as `tick()` says, and `tick()` alone sets the alarm.

The leases:

- `visit`: every `VISIT_MINUTES` (5 by default), a linked account connects, takes what WhatsApp held and closes. The visit ends at `receivedPendingNotifications`, or after 60 seconds.
- `use`: an MCP request, a REST request or anything that needs the socket keeps it open for 2 minutes after the last one, and waits up to 15 seconds for the handover first. Reads see the messages that arrived while the socket was closed.
- `pairing`: a QR code keeps the socket open for 3 minutes. After that the account stops wanting a connection, and the pairing page offers to link again.
- `history`: the phone sends history after a link. The first link holds the socket for 3 minutes, and each history batch extends it by 45 seconds.

An account with an active webhook stays open all day, because a receiver expects events as they happen. `VISIT_MINUTES=0` keeps every linked account open all day.

Between visits the account's state is `asleep`. The pairing page shows it as linked.

The WA Web build that the socket announces is fetched at most every 6 hours, since a visit opens a socket every few minutes.

## Alternatives we rejected

We didn't move the socket to Cloudflare Containers. Memory costs less per GiB-second there, but the socket would still be open all day, and the deploy would gain a container image and a second runtime.

We didn't only cap pairing. That stops the abandoned QR code, but one linked account still uses 83% of the allowance, and a second account still costs $12.50.

We didn't make reads skip the visit. The archive answers without a socket, but it would answer with messages up to `VISIT_MINUTES` old, and an assistant asked "what did she say?" would miss the answer.

## Consequences

The cost is an estimate until it is measured. At 10 to 20 seconds per visit, 288 visits a day use 11,000 to 22,000 GB-s a month, against about 332,000 before. Assistant use adds 2 minutes of socket per session, about 15 GB-s each.

The first request after a quiet spell waits for the socket to open and catch up, usually a few seconds and at most 15.

Webhooks and live presence work only on accounts that stay open. An account with no active webhook learns about new messages at the next visit or request.

Every visit is a new connection to WhatsApp, 288 a day. We have not measured whether WhatsApp treats a device that reconnects this often differently. A longer `VISIT_MINUTES` makes fewer.

If the handover is interrupted, WhatsApp keeps the rest and hands it over on the next connection.

Anything new that needs the alarm goes through `tick()`.
