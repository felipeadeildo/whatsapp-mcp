// WhatsApp rejects stale WA Web builds ("Client outdated"). Baileys reads the
// current build from WA Web's service worker, but that helper is not in /host.
type WaVersion = [number, number, number]

const SERVICE_WORKER_URL = "https://web.whatsapp.com/sw.js"
const CLIENT_REVISION = /\\?"client_revision\\?":\s*(\d+)/

const CACHED = "wa_version"
// Each visit to WhatsApp opens a socket, and fetching the build for each one would
// fetch it hundreds of times a day.
const CACHE_MS = 6 * 60 * 60 * 1000

/** The current WA Web build, fetched at most every 6 hours. `undefined` keeps the library default. */
export async function waWebVersion(
  kv: SyncKvStorage,
  now: number = Date.now(),
): Promise<WaVersion | undefined> {
  const cached = kv.get<{ version: WaVersion; at: number }>(CACHED)
  if (cached && now - cached.at < CACHE_MS) return cached.version
  const version = await fetchWaWebVersion().catch(() => undefined)
  if (version) kv.put(CACHED, { version, at: now })
  return version ?? cached?.version
}

async function fetchWaWebVersion(): Promise<WaVersion | undefined> {
  const response = await fetch(SERVICE_WORKER_URL, {
    headers: {
      "sec-fetch-site": "none",
      "user-agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
  })
  if (!response.ok) return undefined
  const revision = CLIENT_REVISION.exec(await response.text())?.[1]
  return revision ? [2, 3000, Number(revision)] : undefined
}
