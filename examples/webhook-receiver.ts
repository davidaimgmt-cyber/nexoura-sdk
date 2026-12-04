// Webhook receiver: a plain node:http server that verifies each
// Nexoura delivery with @nexoura/sdk/webhooks on the RAW body, answers 2xx at once, drops duplicates by event id, and
// only then re-reads the event on YOUR OWN RPC before acting on it: the log must come from the manifest's contract (or
// a canonical portfolio) and decode, with the SDK ABI, to the arguments the webhook claims. A webhook is a hint; the
// chain is the truth. test/webhooks.test.ts runs this file in-process.
//
// Event fields are untrusted text even when the signature verifies (a recipe `name` or `symbol` is whatever its creator
// chose): escape them before you put them in HTML, logs or SQL.
//
//   WEBHOOK_SECRETS   your endpoint secret(s), comma-separated during a rotation ("whsec_new,whsec_old"); a secret
//   RPC_URL           YOUR RPC (46630 for the sandbox)
//   PORT              default 8787 (put TLS in front: Nexoura delivers to https://<your host>/ on port 443 only)
//
// In your project the imports are '@nexoura/sdk/webhooks' and '@nexoura/sdk'; in this repository they are the sources.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { pathToFileURL } from 'node:url'
import { createPublicClient, decodeEventLog, http, type Abi, type PublicClient } from 'viem'
import { chainlinkOracleAbi, getManifest, portfolioAbi, portfolioEngineAbi, recipeRegistryAbi, type Manifest } from '../src/index.js'
import { verifyWebhook, WebhookVerificationError, type WebhookChainRef, type WebhookEvent } from '../src/webhooks.js'

export interface ReceiverOptions {
  /** the endpoint secret, or several during a rotation */
  secrets: string[]
  /** your handler: runs after the 2xx; an id counts as processed only once it resolves */
  onEvent: (event: WebhookEvent) => Promise<void>
  /** the ids your handler completed. Use a unique key in your database; this default forgets on restart */
  seen?: { has(id: string): boolean | Promise<boolean>; add(id: string): unknown }
  now?: () => number
}

const MAX_BODY = 256 * 1024

/** the raw request body, as bytes: verify these exact bytes, never a re-serialised JSON */
function readRawBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = []
    let size = 0
    req.on('data', (c: Uint8Array) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      const out = new Uint8Array(size)
      let o = 0
      for (const c of chunks) (out.set(c, o), (o += c.length))
      resolve(out)
    })
    req.on('error', reject)
  })
}

export function createReceiver(o: ReceiverOptions): Server {
  const seen = o.seen ?? new Set<string>()
  const running = new Set<string>()
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST') return void res.writeHead(405).end()
    let event: WebhookEvent
    try {
      const body = await readRawBody(req)
      event = await verifyWebhook({ secret: o.secrets, headers: req.headers, body, now: o.now })
    } catch (e) {
      // 400 for a delivery that does not verify (Nexoura retries it; a forged one never verifies)
      const reason = e instanceof WebhookVerificationError ? e.reason : 'BAD_REQUEST'
      return void res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: reason }))
    }
    // answer fast: Nexoura waits at most 10 s and retries anything that is not a 2xx
    res.writeHead(204).end()
    // at least once: the same id can arrive again (retries, redeliveries); skip it while it runs or once it is done
    if (running.has(event.id) || (await seen.has(event.id))) return
    running.add(event.id)
    o.onEvent(event)
      // mark the id only after your handler succeeded: a failed one is processed again on the next delivery of the id
      .then(() => seen.add(event.id))
      .catch((err) => console.error('webhook handler failed', event.id, err))
      .finally(() => running.delete(event.id))
  })
}

/** which contract emits each event type, the event names, and the log arguments the webhook's `data` repeats */
type Emitter = 'engine' | 'registry' | 'config' | 'portfolio'
const SOURCES: Record<Exclude<WebhookEvent['type'], 'webhook.test'>, { emitter: Emitter; names: string[]; args: string[] }> = {
  'portfolio.created': { emitter: 'engine', names: ['PortfolioCreated'], args: ['portfolio', 'owner', 'recipeId'] },
  'portfolio.minted': { emitter: 'engine', names: ['Minted'], args: ['portfolio', 'owner', 'recipeId', 'stableIn', 'fee'] },
  'portfolio.redeemed': { emitter: 'portfolio', names: ['Redeemed'], args: ['recipeId', 'stableOut', 'fee'] },
  'portfolio.rebalanced': { emitter: 'portfolio', names: ['Rebalanced'], args: ['oldRecipeId', 'newRecipeId'] },
  'portfolio.withdrawn': { emitter: 'portfolio', names: ['Withdrawn'], args: ['token', 'amount'] },
  'portfolio.leg_skipped': { emitter: 'portfolio', names: ['LegSkipped'], args: ['asset', 'reason'] },
  'portfolio.withdraw_skipped': { emitter: 'portfolio', names: ['WithdrawSkipped'], args: ['token', 'reason'] },
  'recipe.created': { emitter: 'registry', names: ['RecipeCreated'], args: ['recipeId', 'seriesId', 'version', 'creator', 'symbol', 'name', 'assets', 'weightsBps', 'isPublic'] },
  'recipe.visibility_changed': { emitter: 'registry', names: ['VisibilitySet'], args: ['seriesId', 'isPublic'] },
  'recipe.delisted': { emitter: 'registry', names: ['DelistedSet'], args: ['recipeId', 'delisted', 'by'] },
  'config.change_proposed': { emitter: 'config', names: ['ChangeProposed'], args: ['key', 'kind', 'data', 'eta'] },
  'config.change_applied': { emitter: 'config', names: ['ChangeApplied'], args: ['key', 'kind', 'data'] },
  'config.change_cancelled': { emitter: 'config', names: ['ChangeCancelled'], args: ['key'] },
  'config.paused': { emitter: 'registry', names: ['SwapsPausedSet', 'CreationAndMintPausedSet'], args: ['paused', 'by'] },
}
/** one comparable text for a log argument and a webhook field (decimal strings, lower-case hex, arrays) */
const norm = (v: unknown): string => (Array.isArray(v) ? `[${v.map(norm).join(',')}]` : typeof v === 'string' && v.startsWith('0x') ? v.toLowerCase() : String(v))

/**
 * Re-read the event on your own RPC before acting on it: the receipt exists, succeeded and is in the block the webhook
 * names; the log at the webhook's index was emitted by the manifest's contract for that type (engine, registry, the
 * engine / registry / oracle timelock named by `source`) or by a canonical portfolio (`isPortfolio` on the engine, the
 * webhook's portfolio, its immutable `owner()`); and it decodes with the SDK ABI to the event and arguments the webhook
 * claims. Then read balances or positions from the chain, not from the webhook. `manifest` is the SDK's manifest for
 * the event's chain (getManifest(chainId)); never one taken from the webhook.
 */
export async function confirmOnChain(client: PublicClient, event: WebhookEvent, manifest?: Manifest): Promise<boolean> {
  if (event.type === 'webhook.test') return true
  let m: Manifest
  try {
    m = manifest ?? getManifest(event.chainId)
  } catch {
    return false // no manifest for this chain: nothing to check against
  }
  if (m.chainId !== event.chainId || (await client.getChainId()) !== event.chainId) return false
  const data = event.data as unknown as Record<string, unknown> & { chain: WebhookChainRef; truncated?: true }
  const ref = data.chain
  const receipt = await client.getTransactionReceipt({ hash: ref.txHash }).catch(() => null)
  if (!receipt || receipt.status !== 'success' || receipt.blockHash !== ref.blockHash || receipt.blockNumber !== BigInt(ref.blockNumber)) return false
  const log = receipt.logs.find((l) => l.logIndex === ref.logIndex)
  if (!log) return false
  const src = SOURCES[event.type]
  const k = m.contracts
  const at = log.address.toLowerCase()
  const is = (a: string) => at === a.toLowerCase()
  let abi: Abi
  if (src.emitter === 'engine') {
    if (!is(k.portfolioEngine)) return false
    abi = portfolioEngineAbi
  } else if (src.emitter === 'registry') {
    if (!is(k.recipeRegistry)) return false
    abi = recipeRegistryAbi
  } else if (src.emitter === 'config') {
    const byName = { engine: [k.portfolioEngine, portfolioEngineAbi], registry: [k.recipeRegistry, recipeRegistryAbi], oracle: [k.chainlinkOracle, chainlinkOracleAbi] } as const
    const hit = Object.entries(byName).find(([name, [addr]]) => is(addr) && (data.truncated || data.source === name))
    if (!hit) return false
    abi = hit[1][1]
  } else {
    // a portfolio event: the emitter is a portfolio the engine created, and the webhook's portfolio and owner are its
    const canonical = await client.readContract({ address: k.portfolioEngine, abi: portfolioEngineAbi, functionName: 'isPortfolio', args: [log.address] }).catch(() => false)
    if (!canonical) return false
    if (!data.truncated) {
      if (!is(String(data.portfolio))) return false
      const owner = await client.readContract({ address: log.address, abi: portfolioAbi, functionName: 'owner' }).catch(() => null)
      if (!owner || norm(owner) !== norm(data.owner)) return false
    }
    abi = portfolioAbi
  }
  let decoded: { eventName: string; args: Record<string, unknown> }
  try {
    decoded = decodeEventLog({ abi, data: log.data, topics: log.topics, strict: true }) as unknown as typeof decoded
  } catch {
    return false
  }
  if (!src.names.includes(decoded.eventName)) return false
  // a truncated body names only the chain reference: the emitter and the event name are all there is to compare
  if (data.truncated) return true
  if (src.emitter === 'config' || event.type === 'config.paused') {
    if (!is(String(data.contract))) return false
    if (event.type === 'config.paused' && data.scope !== (decoded.eventName === 'SwapsPausedSet' ? 'swaps' : 'creation_and_mint')) return false
  }
  return src.args.every((name) => norm(decoded.args[name]) === norm(data[name]))
}

/**
 * The same check without the SDK (any language works the same way): HMAC-SHA256 over "<id>.<timestamp>.<raw body>"
 * with the base64-decoded secret, compared in constant time with each "v1," signature; the timestamp within 300 s.
 */
export function verifyByHand(secret: string, headers: IncomingMessage['headers'], rawBody: Buffer, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  const id = String(headers['webhook-id'] ?? '')
  const ts = String(headers['webhook-timestamp'] ?? '')
  const sigs = String(headers['webhook-signature'] ?? '').split(' ')
  if (!id || !/^\d+$/.test(ts) || Math.abs(nowSeconds - Number(ts)) > 300) return false
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64')
  const expected = createHmac('sha256', key).update(`${id}.${ts}.`).update(rawBody).digest()
  return sigs.some((s) => {
    if (!s.startsWith('v1,')) return false
    const got = Buffer.from(s.slice(3), 'base64')
    return got.length === expected.length && timingSafeEqual(got, expected)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secrets = (process.env.WEBHOOK_SECRETS ?? '').split(',').filter(Boolean)
  if (!secrets.length || !process.env.RPC_URL) throw new Error('set WEBHOOK_SECRETS and RPC_URL')
  const client = createPublicClient({ transport: http(process.env.RPC_URL) }) as PublicClient
  const server = createReceiver({
    secrets,
    async onEvent(event) {
      if (!(await confirmOnChain(client, event))) return console.warn('not on chain (yet): ignored', event.id)
      console.log('confirmed', event.type, event.id)
    },
  })
  server.listen(Number(process.env.PORT ?? 8787), () => console.log('listening'))
}
