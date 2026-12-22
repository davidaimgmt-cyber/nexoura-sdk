// @nexoura/sdk/webhooks (feature partner-webhooks): the wire types of Nexoura's partner webhooks and a verifier
// for Standard Webhooks v1 signatures (HMAC-SHA256 over "<webhook-id>.<webhook-timestamp>.<raw body>", headers
// webhook-id / webhook-timestamp / webhook-signature, secrets "whsec_<base64>"). Web Crypto only: no Buffer, no
// process, no dependency, so it runs in Node 20+, Deno, Bun, workers and browsers. A webhook is a hint, never the
// truth: re-read the transaction on your own RPC before acting on it.

// ---------------------------------------------------------------- types

/** Every type Nexoura sends; `webhook.test` is the endpoint check (sent on create and on request), never subscribed. */
export const WEBHOOK_EVENT_TYPES = [
  'portfolio.created',
  'portfolio.minted',
  'portfolio.redeemed',
  'portfolio.rebalanced',
  'portfolio.withdrawn',
  'portfolio.leg_skipped',
  'portfolio.withdraw_skipped',
  'recipe.created',
  'recipe.visibility_changed',
  'recipe.delisted',
  'config.change_proposed',
  'config.change_applied',
  'config.change_cancelled',
  'config.paused',
  'webhook.test',
] as const

export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number]
/** the types an endpoint can subscribe to (every type but `webhook.test`) */
export type WebhookSubscribableType = Exclude<WebhookEventType, 'webhook.test'>
export const WEBHOOK_SUBSCRIBABLE_TYPES: readonly WebhookSubscribableType[] = WEBHOOK_EVENT_TYPES.filter((t): t is WebhookSubscribableType => t !== 'webhook.test')

/** The Standard Webhooks headers (lower-case; HTTP header names are case-insensitive). */
export const WEBHOOK_HEADERS = { id: 'webhook-id', timestamp: 'webhook-timestamp', signature: 'webhook-signature' } as const

/** the default verification tolerance: a delivery older or newer than this many seconds is refused */
export const WEBHOOK_TOLERANCE_SECONDS = 300

type Address = `0x${string}`
type Hex = `0x${string}`
/** a uint256 as a decimal string (never a JSON number) */
type Uint = string

/** Where the event is on chain. Re-read it there: `txHash` + `logIndex` identify the log, `blockHash` the block. */
export interface WebhookChainRef {
  blockNumber: Uint
  blockHash: Hex
  txHash: Hex
  logIndex: number
  /** ISO 8601 UTC block time */
  blockTime: string
  /** emitted only at or below the read model's safe cursor */
  finality: 'safe'
}

/** An envelope over 20 KiB keeps only its chain reference; re-read the event on chain (or the activity route). */
export interface WebhookTruncatedData {
  truncated: true
  /** for portfolio events: the API route listing the portfolio's activity */
  activityUrl?: string
  chain: WebhookChainRef
}

interface PortfolioRef {
  portfolio: Address
  owner: Address
}
export interface PortfolioCreatedData extends PortfolioRef {
  recipeId: Uint
}
export interface PortfolioMintedData extends PortfolioRef {
  recipeId: Uint
  stableIn: Uint
  fee: Uint
}
export interface PortfolioRedeemedData extends PortfolioRef {
  recipeId: Uint
  stableOut: Uint
  fee: Uint
}
export interface PortfolioRebalancedData extends PortfolioRef {
  oldRecipeId: Uint
  newRecipeId: Uint
  /** oldRecipeId !== newRecipeId */
  recipeSwitched: boolean
}
/**
 * Router-stack events (feature portfolio-router): the wallet holds the tokens, so there is no portfolio
 * address. The position is the pair (owner, recipeId), with owner = the router call's msg.sender, and positions built
 * from these events are always estimates. Tell them apart from engine-stack data by `stack`.
 */
interface RouterRef {
  stack: 'router'
  owner: Address
  recipeId: Uint
  estimated: true
}
export interface RouterMintedData extends RouterRef {
  stableIn: Uint
}
export interface RouterRedeemedData extends RouterRef {
  stableOut: Uint
}
/** recipeId is toRecipeId; oldRecipeId and newRecipeId are fromRecipeId and toRecipeId */
export interface RouterRebalancedData extends RouterRef {
  oldRecipeId: Uint
  newRecipeId: Uint
  recipeSwitched: boolean
  /** USDG the rebalance returned to the wallet */
  stableReturned: Uint
}
export interface PortfolioWithdrawnData extends PortfolioRef {
  token: Address
  amount: Uint
}
export interface PortfolioLegSkippedData extends PortfolioRef {
  asset: Address
  /** first 4 bytes of the revert data */
  reason: Hex
}
export interface PortfolioWithdrawSkippedData extends PortfolioRef {
  token: Address
  /** first 4 bytes of the revert data (0x00000000 for a false return, no data or a burnt gas cap) */
  reason: Hex
}
/**
 * Which stack's registry emitted a recipe event (feature portfolio-router): the engine stack and the router stack have
 * separate registries whose recipe ids overlap, so a recipe is (contract, recipeId). Absent only in bodies sent before
 * 2026-12-06 (those are all engine stack).
 */
interface RecipeSourceRef {
  stack?: 'engine' | 'router'
  /** the registry that emitted the event */
  contract?: Address
}
export interface RecipeCreatedData extends RecipeSourceRef {
  recipeId: Uint
  seriesId: Uint
  version: number
  creator: Address
  symbol: string
  name: string
  assets: Address[]
  weightsBps: number[]
  isPublic: boolean
}
export interface RecipeVisibilityChangedData extends RecipeSourceRef {
  seriesId: Uint
  isPublic: boolean
  /** the series' creator (its first version) */
  creator: Address
}
export interface RecipeDelistedData extends RecipeSourceRef {
  recipeId: Uint
  delisted: boolean
  by: Address
  creator: Address
}
export type ConfigSource = 'engine' | 'registry' | 'oracle' | 'router'
export interface ConfigChangeCancelledData {
  /** the timelocked contract */
  contract: Address
  source: ConfigSource
  key: Hex
}
export interface ConfigChangeAppliedData extends ConfigChangeCancelledData {
  kind: number
  data: Hex
}
export interface ConfigChangeProposedData extends ConfigChangeAppliedData {
  /** unix seconds from which the change can be applied */
  eta: Uint
}
export interface ConfigPausedData {
  contract: Address
  scope: 'swaps' | 'creation_and_mint'
  paused: boolean
  by: Address
}
export interface WebhookTestData {
  endpointId: string
  message: string
}

interface Envelope<T extends WebhookEventType, D> {
  /** `evt_<32 hex>`, equal to the webhook-id header: dedupe on it */
  id: string
  type: T
  version: '1'
  /** ISO 8601 UTC: the block time (the send time for webhook.test) */
  timestamp: string
  chainId: number
  /** chainId === 4663 */
  livemode: boolean
  data: D
}
type OnChain<D> = (D & { chain: WebhookChainRef }) | WebhookTruncatedData

export type PortfolioCreatedEvent = Envelope<'portfolio.created', OnChain<PortfolioCreatedData>>
export type PortfolioMintedEvent = Envelope<'portfolio.minted', OnChain<PortfolioMintedData | RouterMintedData>>
export type PortfolioRedeemedEvent = Envelope<'portfolio.redeemed', OnChain<PortfolioRedeemedData | RouterRedeemedData>>
export type PortfolioRebalancedEvent = Envelope<'portfolio.rebalanced', OnChain<PortfolioRebalancedData | RouterRebalancedData>>
export type PortfolioWithdrawnEvent = Envelope<'portfolio.withdrawn', OnChain<PortfolioWithdrawnData>>
export type PortfolioLegSkippedEvent = Envelope<'portfolio.leg_skipped', OnChain<PortfolioLegSkippedData>>
export type PortfolioWithdrawSkippedEvent = Envelope<'portfolio.withdraw_skipped', OnChain<PortfolioWithdrawSkippedData>>
export type RecipeCreatedEvent = Envelope<'recipe.created', OnChain<RecipeCreatedData>>
export type RecipeVisibilityChangedEvent = Envelope<'recipe.visibility_changed', OnChain<RecipeVisibilityChangedData>>
export type RecipeDelistedEvent = Envelope<'recipe.delisted', OnChain<RecipeDelistedData>>
export type ConfigChangeProposedEvent = Envelope<'config.change_proposed', OnChain<ConfigChangeProposedData>>
export type ConfigChangeAppliedEvent = Envelope<'config.change_applied', OnChain<ConfigChangeAppliedData>>
export type ConfigChangeCancelledEvent = Envelope<'config.change_cancelled', OnChain<ConfigChangeCancelledData>>
export type ConfigPausedEvent = Envelope<'config.paused', OnChain<ConfigPausedData>>
export type WebhookTestEvent = Envelope<'webhook.test', WebhookTestData>

/** A Nexoura webhook body, discriminated on `type`. Additive within version "1": ignore fields you do not know. */
export type WebhookEvent =
  | PortfolioCreatedEvent
  | PortfolioMintedEvent
  | PortfolioRedeemedEvent
  | PortfolioRebalancedEvent
  | PortfolioWithdrawnEvent
  | PortfolioLegSkippedEvent
  | PortfolioWithdrawSkippedEvent
  | RecipeCreatedEvent
  | RecipeVisibilityChangedEvent
  | RecipeDelistedEvent
  | ConfigChangeProposedEvent
  | ConfigChangeAppliedEvent
  | ConfigChangeCancelledEvent
  | ConfigPausedEvent
  | WebhookTestEvent

/** true when the data is the truncated form (only the chain reference) */
export const isTruncated = (d: unknown): d is WebhookTruncatedData => isObj(d) && d.truncated === true

// ---------------------------------------------------------------- type guard

type Kind = 'address' | 'uint' | 'int' | 'bool' | 'string' | 'hex' | 'bytes4' | 'bytes32' | 'addresses' | 'ints' | 'source' | 'scope' | 'router' | 'true' | 'stack'
const P: Record<string, Kind> = { portfolio: 'address', owner: 'address' }
const CHANGE: Record<string, Kind> = { contract: 'address', source: 'source', key: 'bytes32' }
const FIELDS: Record<WebhookSubscribableType, Record<string, Kind>> = {
  'portfolio.created': { ...P, recipeId: 'uint' },
  'portfolio.minted': { ...P, recipeId: 'uint', stableIn: 'uint', fee: 'uint' },
  'portfolio.redeemed': { ...P, recipeId: 'uint', stableOut: 'uint', fee: 'uint' },
  'portfolio.rebalanced': { ...P, oldRecipeId: 'uint', newRecipeId: 'uint', recipeSwitched: 'bool' },
  'portfolio.withdrawn': { ...P, token: 'address', amount: 'uint' },
  'portfolio.leg_skipped': { ...P, asset: 'address', reason: 'bytes4' },
  'portfolio.withdraw_skipped': { ...P, token: 'address', reason: 'bytes4' },
  'recipe.created': { recipeId: 'uint', seriesId: 'uint', version: 'int', creator: 'address', symbol: 'string', name: 'string', assets: 'addresses', weightsBps: 'ints', isPublic: 'bool' },
  'recipe.visibility_changed': { seriesId: 'uint', isPublic: 'bool', creator: 'address' },
  'recipe.delisted': { recipeId: 'uint', delisted: 'bool', by: 'address', creator: 'address' },
  'config.change_proposed': { ...CHANGE, kind: 'int', data: 'hex', eta: 'uint' },
  'config.change_applied': { ...CHANGE, kind: 'int', data: 'hex' },
  'config.change_cancelled': CHANGE,
  'config.paused': { contract: 'address', scope: 'scope', paused: 'bool', by: 'address' },
}
/** router-stack data of the three position types (feature portfolio-router): (owner, recipeId), no portfolio */
const R: Record<string, Kind> = { stack: 'router', owner: 'address', recipeId: 'uint', estimated: 'true' }
/** fields checked only when present (added within version 1): the registry and stack of recipe events */
const RECIPE_SOURCE: Record<string, Kind> = { stack: 'stack', contract: 'address' }
const OPTIONAL_FIELDS: Partial<Record<WebhookSubscribableType, Record<string, Kind>>> = {
  'recipe.created': RECIPE_SOURCE,
  'recipe.visibility_changed': RECIPE_SOURCE,
  'recipe.delisted': RECIPE_SOURCE,
}
const ROUTER_FIELDS: Partial<Record<WebhookSubscribableType, Record<string, Kind>>> = {
  'portfolio.minted': { ...R, stableIn: 'uint' },
  'portfolio.redeemed': { ...R, stableOut: 'uint' },
  'portfolio.rebalanced': { ...R, oldRecipeId: 'uint', newRecipeId: 'uint', recipeSwitched: 'bool', stableReturned: 'uint' },
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const UINT = /^(0|[1-9][0-9]{0,77})$/
const HEX = /^0x([0-9a-fA-F]{2})*$/
const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/
const EVENT_ID = /^evt_(test_)?[0-9a-f]{32}$/

function kindOk(k: Kind, v: unknown): boolean {
  switch (k) {
    case 'address':
      return typeof v === 'string' && ADDRESS.test(v)
    case 'uint':
      return typeof v === 'string' && UINT.test(v)
    case 'int':
      return isInt(v)
    case 'bool':
      return typeof v === 'boolean'
    case 'string':
      return typeof v === 'string'
    case 'hex':
      return typeof v === 'string' && HEX.test(v)
    case 'bytes4':
      return typeof v === 'string' && /^0x[0-9a-fA-F]{8}$/.test(v)
    case 'bytes32':
      return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v)
    case 'addresses':
      return Array.isArray(v) && v.every((x) => typeof x === 'string' && ADDRESS.test(x))
    case 'ints':
      return Array.isArray(v) && v.every(isInt)
    case 'source':
      return v === 'engine' || v === 'registry' || v === 'oracle' || v === 'router'
    case 'router':
      return v === 'router'
    case 'stack':
      return v === 'engine' || v === 'router'
    case 'true':
      return v === true
    case 'scope':
      return v === 'swaps' || v === 'creation_and_mint'
  }
}

function chainRefOk(c: unknown): boolean {
  return (
    isObj(c) &&
    typeof c.blockNumber === 'string' &&
    UINT.test(c.blockNumber) &&
    typeof c.blockHash === 'string' &&
    /^0x[0-9a-fA-F]{64}$/.test(c.blockHash) &&
    typeof c.txHash === 'string' &&
    /^0x[0-9a-fA-F]{64}$/.test(c.txHash) &&
    isInt(c.logIndex) &&
    typeof c.blockTime === 'string' &&
    ISO.test(c.blockTime) &&
    c.finality === 'safe'
  )
}

/**
 * Whether `x` has the shape of a Nexoura webhook body (version "1"): the envelope, the type's documented data fields
 * and, for on-chain types, the chain reference. Unknown extra fields are allowed (additive changes).
 */
export function isWebhookEvent(x: unknown): x is WebhookEvent {
  if (!isObj(x) || !isObj(x.data)) return false
  if (typeof x.id !== 'string' || !EVENT_ID.test(x.id)) return false
  if (typeof x.type !== 'string' || !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(x.type)) return false
  if (x.version !== '1' || typeof x.timestamp !== 'string' || !ISO.test(x.timestamp)) return false
  if (!isInt(x.chainId) || x.chainId === 0 || typeof x.livemode !== 'boolean') return false
  const d = x.data
  if (x.type === 'webhook.test') return x.id.startsWith('evt_test_') && typeof d.endpointId === 'string' && typeof d.message === 'string'
  if (x.id.startsWith('evt_test_')) return false
  if (!chainRefOk(d.chain)) return false
  if (d.truncated === true) return d.activityUrl === undefined || typeof d.activityUrl === 'string'
  const fields = (d.stack === 'router' ? ROUTER_FIELDS[x.type as WebhookSubscribableType] : undefined) ?? FIELDS[x.type as WebhookSubscribableType]
  const optional = OPTIONAL_FIELDS[x.type as WebhookSubscribableType] ?? {}
  return Object.entries(fields).every(([k, kind]) => kindOk(kind, d[k])) && Object.entries(optional).every(([k, kind]) => d[k] === undefined || kindOk(kind, d[k]))
}

// ---------------------------------------------------------------- Web Crypto (structural: the SDK compiles without DOM or Node types)

interface CryptoKeyLike {
  readonly type: string
}
interface SubtleLike {
  importKey(format: 'raw', key: Uint8Array, alg: { name: 'HMAC'; hash: 'SHA-256' }, extractable: false, usages: ('sign' | 'verify')[]): Promise<CryptoKeyLike>
  sign(alg: 'HMAC', key: CryptoKeyLike, data: Uint8Array): Promise<ArrayBuffer>
  verify(alg: 'HMAC', key: CryptoKeyLike, signature: Uint8Array, data: Uint8Array): Promise<boolean>
}
interface TextCodecs {
  TextEncoder: new () => { encode(s: string): Uint8Array }
  TextDecoder: new (label: 'utf-8', o: { fatal: true }) => { decode(b: Uint8Array): string }
}

function subtle(): SubtleLike {
  const c = (globalThis as unknown as { crypto?: { subtle?: SubtleLike } }).crypto
  if (!c?.subtle) throw new Error('@nexoura/sdk/webhooks: no Web Crypto (crypto.subtle) in this runtime')
  return c.subtle
}
function codecs(): TextCodecs {
  const g = globalThis as unknown as Partial<TextCodecs>
  if (!g.TextEncoder || !g.TextDecoder) throw new Error('@nexoura/sdk/webhooks: no TextEncoder / TextDecoder in this runtime')
  return g as TextCodecs
}
const utf8 = (s: string): Uint8Array => new (codecs().TextEncoder)().encode(s)

// ---------------------------------------------------------------- base64 (no Buffer, no atob)

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX: Record<string, number> = Object.fromEntries([...B64].map((ch, i) => [ch, i]))

/** standard base64 with padding */
export function base64Encode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0
    const n = (a << 16) | (b << 8) | c
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '='
    out += i + 2 < bytes.length ? B64[n & 63] : '='
  }
  return out
}

/** standard base64 (padding optional); null for any other character or a bad length */
export function base64Decode(s: string): Uint8Array | null {
  const t = s.replace(/=+$/, '')
  if (s.length - t.length > 2 || t.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(t)) return null
  const out = new Uint8Array(Math.floor((t.length * 3) / 4))
  let o = 0
  for (let i = 0; i < t.length; i += 4) {
    const v = [0, 1, 2, 3].map((k) => (i + k < t.length ? B64_INDEX[t[i + k]] : 0))
    const n = (v[0] << 18) | (v[1] << 12) | (v[2] << 6) | v[3]
    out[o++] = (n >> 16) & 255
    if (i + 2 < t.length) out[o++] = (n >> 8) & 255
    if (i + 3 < t.length) out[o++] = n & 255
  }
  return out
}

// ---------------------------------------------------------------- sign and verify

export type WebhookVerificationReason =
  | 'MISSING_HEADER'
  | 'BAD_TIMESTAMP'
  | 'TIMESTAMP_TOO_OLD'
  | 'TIMESTAMP_IN_FUTURE'
  | 'BAD_SECRET'
  | 'NO_MATCHING_SIGNATURE'
  | 'BAD_PAYLOAD'

/** A delivery that must not be processed; answer it with a 4xx. The message never contains a secret or signature. */
export class WebhookVerificationError extends Error {
  constructor(
    readonly reason: WebhookVerificationReason,
    message: string,
  ) {
    super(message)
    this.name = 'WebhookVerificationError'
  }
}

/** `{ get(name) }` like the Fetch API Headers */
export interface HeadersLike {
  get(name: string): string | null
}

export interface VerifyWebhookOptions {
  /** the endpoint secret ("whsec_<base64>"), or several during a rotation (any one may match) */
  secret: string | readonly string[]
  /** the request headers: a Fetch Headers object or a plain record (Node's req.headers); names are case-insensitive */
  headers: HeadersLike | Readonly<Record<string, string | readonly string[] | undefined>>
  /** the RAW request body, exactly as received (do not parse and re-serialise JSON before verifying) */
  body: string | Uint8Array
  /** default 300 */
  toleranceSeconds?: number
  /** milliseconds since the epoch (default Date.now) */
  now?: () => number
}

const fail = (reason: WebhookVerificationReason, message: string): never => {
  throw new WebhookVerificationError(reason, message)
}

function header(h: VerifyWebhookOptions['headers'], name: string): string | null {
  if (typeof (h as HeadersLike).get === 'function') return (h as HeadersLike).get(name)
  const rec = h as Readonly<Record<string, string | readonly string[] | undefined>>
  const found: string[] = []
  for (const [k, v] of Object.entries(rec)) {
    if (k.toLowerCase() !== name || v === undefined) continue
    if (typeof v === 'string') found.push(v)
    else found.push(...v)
  }
  if (!found.length) return null
  // several values: the signature list may be split; id and timestamp must agree
  if (name === WEBHOOK_HEADERS.signature) return found.join(' ')
  return found.every((v) => v === found[0]) ? found[0] : fail('MISSING_HEADER', `${name}: conflicting values`)
}

/** the secret's key bytes: base64 after an optional "whsec_" prefix */
export function webhookSecretBytes(secret: string): Uint8Array {
  const raw = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret
  const b = base64Decode(raw)
  if (!b || b.length < 16 || b.length > 128) return fail('BAD_SECRET', 'the webhook secret is not "whsec_" followed by base64 of 16 to 128 bytes')
  return b
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}
const signedContent = (id: string, timestamp: number | string, body: string | Uint8Array) =>
  concat(utf8(`${id}.${timestamp}.`), typeof body === 'string' ? utf8(body) : body)

/**
 * The Standard Webhooks v1 signature "v1,<base64 HMAC-SHA256(secret, id.timestamp.body)>". For tests of your
 * receiver; Nexoura signs every delivery itself.
 */
export async function signWebhook(o: { secret: string; id: string; timestamp: number; body: string | Uint8Array }): Promise<string> {
  if (!Number.isSafeInteger(o.timestamp) || o.timestamp < 0) throw new Error('signWebhook: timestamp must be integer unix seconds')
  const s = subtle()
  const key = await s.importKey('raw', webhookSecretBytes(o.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await s.sign('HMAC', key, signedContent(o.id, o.timestamp, o.body))
  return `v1,${base64Encode(new Uint8Array(mac))}`
}

/**
 * Verifies a delivery and returns its parsed body. Throws WebhookVerificationError when a header is missing, the
 * timestamp is outside the tolerance (either way), no v1 signature matches any of the secrets (compared in constant
 * time by Web Crypto), or the body is not a Nexoura webhook whose id equals the webhook-id header. Signatures of
 * other schemes (e.g. v1a) are ignored. Then: dedupe on `id`, answer 2xx quickly, and re-read the chain.
 */
export async function verifyWebhook(o: VerifyWebhookOptions): Promise<WebhookEvent> {
  const id = header(o.headers, WEBHOOK_HEADERS.id)
  const ts = header(o.headers, WEBHOOK_HEADERS.timestamp)
  const sig = header(o.headers, WEBHOOK_HEADERS.signature)
  if (!id || !ts || !sig) return fail('MISSING_HEADER', 'webhook-id, webhook-timestamp and webhook-signature are required')
  if (id.length > 256 || /[\s.]/.test(id)) return fail('MISSING_HEADER', 'webhook-id is malformed')
  if (!/^\d{1,15}$/.test(ts.trim())) return fail('BAD_TIMESTAMP', 'webhook-timestamp is not integer unix seconds')
  const tolerance = o.toleranceSeconds ?? WEBHOOK_TOLERANCE_SECONDS
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new Error('verifyWebhook: toleranceSeconds must be a non-negative number')
  const nowSec = Math.floor((o.now ?? Date.now)() / 1000)
  const t = Number(ts.trim())
  if (nowSec - t > tolerance) return fail('TIMESTAMP_TOO_OLD', 'webhook-timestamp is older than the tolerance')
  if (t - nowSec > tolerance) return fail('TIMESTAMP_IN_FUTURE', 'webhook-timestamp is in the future beyond the tolerance')
  const secrets = typeof o.secret === 'string' ? [o.secret] : [...o.secret]
  if (!secrets.length) return fail('BAD_SECRET', 'no webhook secret given')
  const keysBytes = secrets.map(webhookSecretBytes)
  const candidates = sig
    .split(/[ ]+/)
    .map((x) => x.trim())
    .filter((x) => x.startsWith('v1,'))
    .map((x) => base64Decode(x.slice(3)))
    .filter((b): b is Uint8Array => b !== null && b.length === 32)
  const s = subtle()
  const data = signedContent(id, ts.trim(), o.body)
  let ok = false
  for (const kb of keysBytes) {
    const key = await s.importKey('raw', kb, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
    for (const c of candidates) if (await s.verify('HMAC', key, c, data)) ok = true
  }
  if (!ok) return fail('NO_MATCHING_SIGNATURE', 'no v1 signature matches the webhook secret')
  let parsed: unknown
  try {
    parsed = JSON.parse(typeof o.body === 'string' ? o.body : new (codecs().TextDecoder)('utf-8', { fatal: true }).decode(o.body))
  } catch {
    return fail('BAD_PAYLOAD', 'the body is not UTF-8 JSON')
  }
  if (!isWebhookEvent(parsed)) return fail('BAD_PAYLOAD', 'the body is not a Nexoura webhook (version 1)')
  if (parsed.id !== id) return fail('BAD_PAYLOAD', 'the body id differs from webhook-id')
  return parsed
}
