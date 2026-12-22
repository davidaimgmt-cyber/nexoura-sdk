// @nexoura/sdk/client: a thin typed REST client for the partner engine API (/v1/engine), and your usage (usage,
// usageDaily: every metered answer also carries x-usage-* headers; see the partner guide on usage and billing).
// A convenience only: every transaction a quote returns must still pass verifySteps with your own intent, your own RPC
// and the bundled manifest before your user signs. Server-side only: the API key is a secret.
//   fetch           injected (default globalThis.fetch); no DOM or Node types
//   retries         429 RATE_LIMITED, 409 IDEMPOTENCY_IN_PROGRESS (the same quote is still being built on another API
//                   instance) and 503 answers with retry-after (INDEXER_BEHIND, UPSTREAM_RPC_UNAVAILABLE,
//                   QUOTER_UNAVAILABLE, USAGE_METER_BUSY) wait retry-after seconds and try again, at most maxRetries times; network errors
//                   back off 1, 2, 4 s. QUOTA_EXCEEDED and every other error is thrown at once (EngineApiError)
//   idempotency     quote() sends an Idempotency-Key (yours or a random one) and reuses it on every retry, so a retried
//                   quote is the same quote, metered once
//   transport       https only: the bearer key never crosses the network in clear; plain http only to localhost or
//                   127.0.0.1 (local development). Path parameters are percent-encoded
import { isAddress } from 'viem'
import type {
  EngineActivityPage,
  EngineAssetsResponse,
  EngineCatalogResponse,
  EngineCustomValidateRequest,
  EngineCustomValidateResponse,
  EngineHistoryPage,
  EngineManifestResponse,
  EngineOwnerPortfoliosPage,
  EnginePerformancePage,
  EnginePortfolio,
  EnginePositionPerformance,
  EnginePrice,
  EnginePriceRequest,
  EngineQuote,
  EngineQuoteRequest,
  EngineRecipe,
  EngineRecipesPage,
  EngineRecipeStack,
  EngineRouterActivityPage,
  EngineRouterPositionsPage,
  EngineUsage,
  EngineUsageDaily,
} from './api-types.js'
import type { ErrorCode } from './error-codes.js'
import type { Address, Hex, TxLike } from './types.js'

export interface FetchResponseLike {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

export type FetchLike = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) => Promise<FetchResponseLike>

export type EngineClientErrorCode = ErrorCode | 'CLIENT_NETWORK_ERROR' | 'CLIENT_BAD_RESPONSE'

/** A non-2xx answer (its Problem), a network failure, or an answer that is not JSON. */
export class EngineApiError extends Error {
  readonly status: number
  readonly code: EngineClientErrorCode
  readonly details: Record<string, unknown>
  readonly requestId: string | null
  readonly retryAfterSeconds: number | null
  constructor(a: { status: number; code: EngineClientErrorCode; message: string; details?: Record<string, unknown>; requestId?: string | null; retryAfterSeconds?: number | null }) {
    super(a.message)
    this.name = 'EngineApiError'
    this.status = a.status
    this.code = a.code
    this.details = a.details ?? {}
    this.requestId = a.requestId ?? null
    this.retryAfterSeconds = a.retryAfterSeconds ?? null
  }
}

export interface EngineClientOptions {
  /** e.g. https://nexoura-api.onrender.com (sandbox); http:// is refused except for localhost and 127.0.0.1 */
  baseUrl: string
  /** nx_<env>_<id>_<secret>: a server-side secret */
  apiKey: string
  fetch?: FetchLike
  /** retries after 429 / 503 with retry-after, and after network errors (default 2) */
  maxRetries?: number
  /** a retry-after above this is not waited for (default 30 s) */
  maxRetryAfterSeconds?: number
  sleep?: (ms: number) => Promise<void>
}

export interface PageQuery {
  cursor?: string
  limit?: number
}

/** portfolio-data history: resolution 1h (span up to 31 days) or 1d (up to 400 days); from and to as ISO strings or Dates */
export interface HistoryQuery {
  resolution?: '1h' | '1d'
  from?: string | Date
  to?: string | Date
  cursor?: string
  /** points per page, 1 to 500 */
  limit?: number
}
const historyParams = (q: HistoryQuery) => ({
  resolution: q.resolution,
  from: q.from instanceof Date ? q.from.toISOString() : q.from,
  to: q.to instanceof Date ? q.to.toISOString() : q.to,
  cursor: q.cursor,
  limit: q.limit,
})

interface WebCrypto {
  getRandomValues<T extends Uint8Array>(a: T): T
}

/** A random Idempotency-Key (nxq_ + 32 hex) from the platform's Web Crypto. */
export function newIdempotencyKey(): string {
  const c = (globalThis as unknown as { crypto?: WebCrypto }).crypto
  if (!c?.getRandomValues) throw new Error('newIdempotencyKey: no Web Crypto in this runtime')
  return `nxq_${[...c.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}

/**
 * The steps of a quote as transactions for verifySteps (gas and value as bigint). Verify them, then send only each
 * VerifiedTx.request, never these objects (sdk/README.md, security guide 4).
 */
export function stepsOf(q: Pick<EngineQuote, 'steps'>): TxLike[] {
  return q.steps.map((s) => ({ chainId: s.chainId, from: s.from, to: s.to, data: s.data as Hex, value: BigInt(s.value), gas: BigInt(s.gas) }))
}

const qs = (params: Record<string, string | number | bigint | undefined>): string => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  return parts.length ? `?${parts.join('&')}` : ''
}

/** https://<anything>, or http:// to localhost / 127.0.0.1 (optional port and path) only: the key is a bearer secret */
const HTTPS_URL = /^https:\/\/[^\s/?#@]+(\/[^\s]*)?$/i
const LOCAL_HTTP_URL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?(\/[^\s]*)?$/i

/** a path segment, percent-encoded (an address or id never changes the path) */
const seg = (v: string | bigint | number) => encodeURIComponent(String(v))

/** an owner and a chain id checked before a URL is built from them (thrown at once, no request is sent) */
const ownerArgs = (fn: string, chainId: number, owner: Address) => {
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new EngineApiError({ status: 0, code: 'ARGS_INVALID', message: `${fn}: chainId must be a positive integer`, details: { field: 'chainId' } })
  if (typeof owner !== 'string' || !isAddress(owner, { strict: false })) throw new EngineApiError({ status: 0, code: 'ARGS_INVALID', message: `${fn}: owner is not an address`, details: { field: 'owner' } })
}

const RETRYABLE_503: ReadonlySet<string> = new Set(['INDEXER_BEHIND', 'UPSTREAM_RPC_UNAVAILABLE', 'QUOTER_UNAVAILABLE', 'USAGE_METER_BUSY'])

export function createEngineClient(o: EngineClientOptions) {
  const base = o.baseUrl.replace(/\/+$/, '')
  if (!HTTPS_URL.test(base) && !LOCAL_HTTP_URL.test(base))
    throw new Error('createEngineClient: baseUrl must be an https:// URL (http:// only for localhost or 127.0.0.1): the API key is sent with every request')
  if (typeof o.apiKey !== 'string' || !/^nx_(test|live)_[0-9a-f]{16}_[0-9a-f]{48}$/.test(o.apiKey)) throw new Error('createEngineClient: apiKey is not an nx_<env>_<id>_<secret> key')
  const doFetch: FetchLike = o.fetch ?? ((globalThis as unknown as { fetch?: FetchLike }).fetch as FetchLike)
  if (typeof doFetch !== 'function') throw new Error('createEngineClient: no fetch in this runtime; pass options.fetch')
  const maxRetries = o.maxRetries ?? 2
  const maxWait = o.maxRetryAfterSeconds ?? 30
  const timers = globalThis as unknown as { setTimeout(fn: () => void, ms: number): unknown }
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => void timers.setTimeout(r, ms)))

  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${o.apiKey}`, accept: 'application/json', ...extra }
    if (body !== undefined) headers['content-type'] = 'application/json'
    const payload = body === undefined ? undefined : JSON.stringify(body)
    for (let attempt = 0; ; attempt++) {
      let res: FetchResponseLike
      try {
        res = await doFetch(`${base}${path}`, { method, headers, ...(payload !== undefined ? { body: payload } : {}) })
      } catch (e) {
        if (attempt < maxRetries) {
          await sleep(1000 * 2 ** attempt)
          continue
        }
        // the key is never part of the message
        throw new EngineApiError({ status: 0, code: 'CLIENT_NETWORK_ERROR', message: `${method} ${path}: ${e instanceof Error ? e.message : String(e)}` })
      }
      const text = await res.text()
      let json: unknown
      try {
        json = text ? JSON.parse(text) : null
      } catch {
        throw new EngineApiError({ status: res.status, code: 'CLIENT_BAD_RESPONSE', message: `${method} ${path}: the answer is not JSON (${res.status})` })
      }
      if (res.status >= 200 && res.status < 300) return json as T
      const err = (json as { error?: { code?: string; message?: string; details?: Record<string, unknown>; requestId?: string } } | null)?.error
      const ra = Number(res.headers.get('retry-after'))
      const retryAfter = Number.isFinite(ra) && ra >= 0 ? ra : null
      const code = (typeof err?.code === 'string' ? err.code : 'CLIENT_BAD_RESPONSE') as EngineClientErrorCode
      const retryable =
        retryAfter !== null &&
        retryAfter <= maxWait &&
        ((res.status === 429 && code === 'RATE_LIMITED') || (res.status === 409 && code === 'IDEMPOTENCY_IN_PROGRESS') || (res.status === 503 && RETRYABLE_503.has(code)))
      if (retryable && attempt < maxRetries) {
        await sleep(Math.max(1, retryAfter as number) * 1000)
        continue
      }
      throw new EngineApiError({
        status: res.status,
        code,
        message: err?.message ?? `${method} ${path} answered ${res.status}`,
        details: err?.details,
        requestId: err?.requestId ?? res.headers.get('x-request-id'),
        retryAfterSeconds: retryAfter,
      })
    }
  }

  const get = <T>(path: string, q: Record<string, string | number | bigint | undefined>) => call<T>('GET', `/v1/engine${path}${qs(q)}`)

  return {
    /** informational: compare manifestHash with manifestHash(getManifest(chainId)); never build from it */
    manifest: (chainId: number) => get<EngineManifestResponse>('/manifest', { chainId }),
    assets: (chainId: number) => get<EngineAssetsResponse>('/assets', { chainId }),
    /**
     * one stack's recipes; without `stack` the server picks the router stack when the chain's engine stack is exit-only,
     * else the engine stack. A `nextCursor` pages only the stack that issued it
     */
    recipes: (chainId: number, q: PageQuery & { owner?: Address; source?: 'model' | 'public' | 'own'; stack?: EngineRecipeStack } = {}) => get<EngineRecipesPage>('/recipes', { chainId, ...q }),
    /** one recipe read on chain; pass `stack` (stack=engine for a recipe id taken from an engine portfolio) */
    recipe: (chainId: number, recipeId: bigint | string, q: { owner?: Address; stack?: EngineRecipeStack } = {}) => get<EngineRecipe>(`/recipes/${seg(recipeId)}`, { chainId, ...q }),
    /**
     * the router stack (the wallet holds the tokens): one estimated position per recipe the owner's router events name
     * (estimated: true; never size a redeem from it, read the wallet's balances yourself). Paged by recipe id
     */
    ownerPositions: (chainId: number, owner: Address, q: PageQuery = {}) => {
      ownerArgs('ownerPositions', chainId, owner)
      return get<EngineRouterPositionsPage>(`/owners/${seg(owner)}/positions`, { chainId, ...q })
    },
    /** the router stack: the owner's router events (Minted, Rebalanced, Redeemed), paged */
    ownerActivity: (chainId: number, owner: Address, q: PageQuery = {}) => {
      ownerArgs('ownerActivity', chainId, owner)
      return get<EngineRouterActivityPage>(`/owners/${seg(owner)}/activity`, { chainId, ...q })
    },
    ownerPortfolios: (chainId: number, owner: Address, q: PageQuery = {}) => get<EngineOwnerPortfoliosPage>(`/owners/${seg(owner)}/portfolios`, { chainId, ...q }),
    portfolio: (chainId: number, portfolio: Address) => get<EnginePortfolio>(`/portfolios/${seg(portfolio)}`, { chainId }),
    activity: (chainId: number, portfolio: Address, q: PageQuery = {}) => get<EngineActivityPage>(`/portfolios/${seg(portfolio)}/activity`, { chainId, ...q }),
    /**
     * portfolio data (estimates, not a statement of account): every router-stack position's cost, value and change,
     * paged by recipe id, with totals over all positions. 2 units a call
     */
    ownerPerformance: (chainId: number, owner: Address, q: PageQuery = {}) => get<EnginePerformancePage>(`/owners/${seg(owner)}/performance`, { chainId, ...q }),
    /** one position (owner, recipeId); 404 POSITION_NOT_FOUND when no router event of the owner names it. 2 units */
    positionPerformance: (chainId: number, owner: Address, recipeId: bigint | string) =>
      get<EnginePositionPerformance>(`/owners/${seg(owner)}/positions/${seg(recipeId)}/performance`, { chainId }),
    /** one position's value over time (hourly or daily points, events only). 5 units */
    positionHistory: (chainId: number, owner: Address, recipeId: bigint | string, q: HistoryQuery = {}) =>
      get<EngineHistoryPage>(`/owners/${seg(owner)}/positions/${seg(recipeId)}/history`, { chainId, ...historyParams(q) }),
    /** the owner's positions summed over time (at most 100 positions). 5 units */
    ownerHistory: (chainId: number, owner: Address, q: HistoryQuery = {}) => get<EngineHistoryPage>(`/owners/${seg(owner)}/history`, { chainId, ...historyParams(q) }),
    /** the chain's crypto catalog for a build-your-own fund, with the limits; check addresses against catalogAssets(your manifest) */
    catalog: (chainId: number) => get<EngineCatalogResponse>('/catalog', { chainId }),
    /** advisory: every problem of a pick at once; existingRecipeId is a hint to check with checkRecipeReuse */
    validateCustom: (req: EngineCustomValidateRequest) => call<EngineCustomValidateResponse>('POST', '/v1/engine/custom/validate', req),
    /** indicative: no steps, no calldata */
    price: (req: EnginePriceRequest) => call<EnginePrice>('POST', '/v1/engine/price', req),
    /**
     * your tenant's usage in a UTC month (default the current one; `YYYY-MM` up to 25 months back), in your key's env.
     * Needs the usage:read scope; 0 units
     */
    usage: (q: { period?: string } = {}) => call<EngineUsage>('GET', `/v1/engine/usage${qs({ period: q.period })}`),
    /** the same month per UTC day (days with usage only) */
    usageDaily: (q: { period?: string } = {}) => call<EngineUsageDaily>('GET', `/v1/engine/usage/daily${qs({ period: q.period })}`),
    /** a firm quote (30 s): verify every step with verifySteps and your own intent before signing */
    quote: (req: EngineQuoteRequest, q: { idempotencyKey?: string } = {}) =>
      call<EngineQuote>('POST', '/v1/engine/quote', req, { 'idempotency-key': q.idempotencyKey ?? newIdempotencyKey() }),
  }
}

export type EngineClient = ReturnType<typeof createEngineClient>
