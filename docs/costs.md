# Costs

One personal account costs $5 per month, the price of Workers Paid. The usage included in that plan covers everything one account does:

|                | One account, per month                                          | Workers Paid includes |
| -------------- | --------------------------------------------------------------- | --------------------- |
| Time in memory | 11,000 to 22,000 GB-s, plus about 15 GB-s per assistant session | 400,000 GB-s          |
| Requests       | 9,000, plus your assistant's calls                              | 1 million             |
| Written rows   | 260,000 once to link, then new messages and session keys        | 50 million            |

Cloudflare bills the object for every second the socket to WhatsApp keeps it in memory, as if it used the full 128 MB, however quiet the account is. So the socket opens only when something needs it ([ADR 0006](adr/0006-socket-open-only-while-something-needs-it.md)). Every 5 minutes the account connects, takes the messages WhatsApp held and closes, 288 visits a day. The time in memory above assumes 10 to 20 seconds per visit. That range is an estimate until it is measured. An assistant keeps the socket open for 2 minutes after its last request. Linking saves the whole history at once: an account with about 30,000 messages wrote 258,000 rows in its first hour.

An account with an active webhook stays connected all day, and so does every account with `VISIT_MINUTES=0`. Such an account uses about 332,000 GB-s a month, and a 30-second alarm adds 90,000 requests and rows. Two of them go past the included time. Cloudflare bills extra time in blocks of 1 million GB-s at $12.50, so 33,000 GB-s over the allowance costs the same $12.50 as 999,000.

Workers AI bills transcription per audio minute: $0.0005 with Whisper and $0.0052 with Nova-3. A thousand 30-second voice messages cost about $0.26 with Whisper, and the 10,000 free neurons a day cover about 200 minutes of it. An image description costs about $0.0004 with Mistral Small 3.1.

Webhooks add almost nothing beyond keeping the account connected. Outgoing requests are free, and each event writes about three rows per webhook: 10,000 messages a month with two webhooks write 60,000.

Workers Free isn't enough, even for one account. It allows 100,000 written rows a day, fewer than the first sync writes. When an account crosses that limit, Cloudflare blocks every write until 00:00 UTC, so the server can't save messages or set its alarm.

For current prices, see [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/), [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) and [limits](https://developers.cloudflare.com/durable-objects/platform/limits/).
