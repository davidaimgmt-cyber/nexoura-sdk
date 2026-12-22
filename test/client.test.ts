// @nexoura/sdk/client: the typed REST client over an injected fetch. Retries 429 RATE_LIMITED and retryable 503s after
// retry-after (never QUOTA_EXCEEDED), reuses the quote's Idempotency-Key on every retry, backs off on network errors,
// throws EngineApiError with the Problem's code, and stepsOf turns wire steps into bigint transactions.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createEngineClient, EngineApiError, newIdempotencyKey, stepsOf, type FetchLike } from '../src/client.js'
import type { EngineQuote, EngineQuoteRequest } from '../src/api-types.js'
import { addr } from './helpers.js'

const KEY = `nx_test_${'a'.repeat(16)}_${'b'.repeat(48)}`
const BASE = 'http://127.0.0.1:9/'

type Call = { url: string; method: string; headers: Record<string, string>; body?: string }
function fake(answers: ({ status: number; body: unknown; headers?: Record<string, string> } | Error)[]) {
  const calls: Call[] = []
  const f: FetchLike = async (url, init) => {
    calls.push({ url, ...init })
    const a = answers.shift()
    if (!a) throw new Error('no more answers')
    if (a instanceof Error) throw a
    const h = new Map(Object.entries(a.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    return { status: a.status, headers: { get: (n: string) => h.get(n.toLowerCase()) ?? null }, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) }
  }
  return { f, calls }
}
const problem = (code: string, requestId = 'req_000000000000000000000000') => ({ error: { code, message: code, details: { x: 1 }, requestId } })
const slept: number[] = []
const sleep = async (ms: number) => void slept.push(ms)

const req: EngineQuoteRequest = { chainId: 31337, from: addr('user'), action: 'mint', params: { portfolio: addr('p'), stableIn: '1000000' } }

test('client: GET paths, query strings and the bearer key', async () => {
  const { f, calls } = fake([{ status: 200, body: { items: [] } }, { status: 200, body: {} }])
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  await c.recipes(46630, { owner: addr('o'), source: 'own', limit: 5 })
  await c.recipe(46630, 7n)
  assert.equal(calls[0].url, `http://127.0.0.1:9/v1/engine/recipes?chainId=46630&owner=${addr('o')}&source=own&limit=5`)
  assert.equal(calls[1].url, 'http://127.0.0.1:9/v1/engine/recipes/7?chainId=46630')
  assert.equal(calls[0].headers.authorization, `Bearer ${KEY}`)
  assert.equal(calls[0].method, 'GET')
})

test('client: recipes() and recipe() send the stack a recipe id belongs to', async () => {
  const { f, calls } = fake([{ status: 200, body: { items: [] } }, { status: 200, body: {} }, { status: 200, body: {} }])
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  await c.recipes(46630, { stack: 'router', cursor: 'cnI6NQ', limit: 100 })
  await c.recipe(46630, 1n, { stack: 'router' })
  // a recipe id taken from an engine portfolio is followed with stack=engine
  await c.recipe(46630, 1n, { stack: 'engine', owner: addr('o') })
  assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/engine/recipes?chainId=46630&stack=router&cursor=cnI6NQ&limit=100')
  assert.equal(calls[1].url, 'http://127.0.0.1:9/v1/engine/recipes/1?chainId=46630&stack=router')
  assert.equal(calls[2].url, `http://127.0.0.1:9/v1/engine/recipes/1?chainId=46630&stack=engine&owner=${addr('o')}`)
})

test('client: catalog() GETs the catalog route; validateCustom() POSTs the pick as JSON; a Problem is thrown', async () => {
  const { f, calls } = fake([{ status: 200, body: { chainId: 46630, items: [] } }, { status: 200, body: { ok: true, problems: [] } }, { status: 422, body: problem('RECIPE_SHAPE_INVALID') }])
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  assert.equal((await c.catalog(46630)).chainId, 46630)
  assert.deepEqual([calls[0].method, calls[0].url], ['GET', 'http://127.0.0.1:9/v1/engine/catalog?chainId=46630'])
  const pick = { chainId: 46630, from: addr('user'), assets: [addr('weth')], weightsBps: [10_000], stableIn: '5000000', symbol: 'NXR-MINE', isPublic: false }
  assert.equal((await c.validateCustom(pick)).ok, true)
  assert.deepEqual([calls[1].method, calls[1].url], ['POST', 'http://127.0.0.1:9/v1/engine/custom/validate'])
  assert.deepEqual(JSON.parse(calls[1].body!), pick)
  assert.equal(calls[1].headers.authorization, `Bearer ${KEY}`)
  await assert.rejects(c.validateCustom({ ...pick, weightsBps: [1] }), (e: unknown) => e instanceof EngineApiError && e.code === 'RECIPE_SHAPE_INVALID' && e.status === 422)
})

test('client: a quote retried after 429 RATE_LIMITED and 503 UPSTREAM_RPC_UNAVAILABLE reuses its Idempotency-Key', async () => {
  slept.length = 0
  const { f, calls } = fake([
    { status: 429, body: problem('RATE_LIMITED'), headers: { 'retry-after': '2' } },
    { status: 503, body: problem('UPSTREAM_RPC_UNAVAILABLE'), headers: { 'retry-after': '5' } },
    { status: 200, body: { quoteId: 'q_1' } },
  ])
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  const q = await c.quote(req)
  assert.equal(q.quoteId, 'q_1')
  assert.equal(calls.length, 3)
  const keys = calls.map((x) => x.headers['idempotency-key'])
  assert.match(keys[0], /^nxq_[0-9a-f]{32}$/)
  assert.ok(keys.every((k) => k === keys[0]), 'the same Idempotency-Key on every retry')
  assert.deepEqual(JSON.parse(calls[0].body!), req)
  assert.equal(calls[0].headers['content-type'], 'application/json')
  assert.deepEqual(slept, [2000, 5000])
  const mine = fake([{ status: 200, body: {} }])
  await createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: mine.f, sleep }).quote(req, { idempotencyKey: 'order-42' })
  assert.equal(mine.calls[0].headers['idempotency-key'], 'order-42')
})

test('client: a quote answered 409 IDEMPOTENCY_IN_PROGRESS (built on another instance) is retried after retry-after with the same key', async () => {
  slept.length = 0
  const { f, calls } = fake([
    { status: 409, body: problem('IDEMPOTENCY_IN_PROGRESS'), headers: { 'retry-after': '1' } },
    { status: 200, body: { quoteId: 'q_2' } },
  ])
  const q = await createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep }).quote(req, { idempotencyKey: 'order-7' })
  assert.equal(q.quoteId, 'q_2')
  assert.deepEqual(calls.map((x) => x.headers['idempotency-key']), ['order-7', 'order-7'])
  assert.deepEqual(slept, [1000])
  // still building after maxRetries: thrown with the Problem
  const busy = { status: 409, body: problem('IDEMPOTENCY_IN_PROGRESS'), headers: { 'retry-after': '1' } }
  const still = fake([busy, busy])
  await assert.rejects(createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: still.f, sleep, maxRetries: 1 }).quote(req), (e: unknown) => e instanceof EngineApiError && e.code === 'IDEMPOTENCY_IN_PROGRESS' && e.status === 409 && e.retryAfterSeconds === 1)
  assert.equal(still.calls.length, 2)
})

test('client: QUOTA_EXCEEDED, 4xx and a 503 without retry-after are thrown at once with the Problem', async () => {
  for (const [status, code, headers] of [
    [429, 'QUOTA_EXCEEDED', { 'retry-after': '1' }],
    [409, 'PENDING_CONFIG_CHANGE', {}],
    [503, 'NETWORK_NOT_CONFIGURED', {}],
    [422, 'SIMULATION_REVERTED', {}],
  ] as const) {
    const { f, calls } = fake([{ status, body: problem(code, 'req_111111111111111111111111'), headers }])
    const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
    await assert.rejects(c.quote(req), (e: unknown) => {
      assert.ok(e instanceof EngineApiError)
      assert.deepEqual([e.status, e.code, e.requestId, e.details], [status, code, 'req_111111111111111111111111', { x: 1 }])
      return true
    })
    assert.equal(calls.length, 1, code)
  }
})

test('client: retries stop after maxRetries; network errors back off; non-JSON is CLIENT_BAD_RESPONSE; the key never in a message', async () => {
  slept.length = 0
  const busy = { status: 503, body: problem('INDEXER_BEHIND'), headers: { 'retry-after': '1' } }
  const a = fake([busy, busy, busy])
  await assert.rejects(createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: a.f, sleep, maxRetries: 2 }).assets(31337), (e: unknown) => e instanceof EngineApiError && e.code === 'INDEXER_BEHIND')
  assert.equal(a.calls.length, 3)
  const n = fake([new Error('ECONNRESET'), new Error('ECONNRESET'), new Error('ECONNRESET')])
  slept.length = 0
  await assert.rejects(createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: n.f, sleep }).manifest(31337), (e: unknown) => e instanceof EngineApiError && e.code === 'CLIENT_NETWORK_ERROR' && !e.message.includes(KEY))
  assert.deepEqual(slept, [1000, 2000])
  const h = fake([{ status: 502, body: '<html>bad gateway</html>' }])
  await assert.rejects(createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: h.f, sleep }).manifest(31337), (e: unknown) => e instanceof EngineApiError && e.code === 'CLIENT_BAD_RESPONSE')
  const long = fake([{ status: 429, body: problem('RATE_LIMITED'), headers: { 'retry-after': '120' } }])
  await assert.rejects(createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: long.f, sleep }).manifest(31337), (e: unknown) => e instanceof EngineApiError && e.retryAfterSeconds === 120)
  assert.equal(long.calls.length, 1, 'a retry-after above maxRetryAfterSeconds is not waited for')
})

test('client: refuses a bad base URL or key; stepsOf gives bigint transactions; idempotency keys are random', () => {
  assert.throws(() => createEngineClient({ baseUrl: 'ftp://x', apiKey: KEY, fetch: fake([]).f }))
  assert.throws(() => createEngineClient({ baseUrl: BASE, apiKey: 'sk_live_123', fetch: fake([]).f }))
  const q = {
    steps: [{ index: 0, kind: 'transaction', chainId: 31337, from: addr('u'), to: addr('e'), data: '0x1234', value: '0', gas: '210000', gasFloor: null, description: '', decoded: { contract: 'PortfolioEngine', function: 'mint', args: {} } }],
  } as unknown as EngineQuote
  assert.deepEqual(stepsOf(q), [{ chainId: 31337, from: addr('u'), to: addr('e'), data: '0x1234', value: 0n, gas: 210_000n }])
  assert.notEqual(newIdempotencyKey(), newIdempotencyKey())
})

test('http:// base URLs are refused except localhost and 127.0.0.1; https accepted', () => {
  const ok = (baseUrl: string) => createEngineClient({ baseUrl, apiKey: KEY, fetch: fake([]).f })
  for (const u of ['https://nexoura-api.onrender.com', 'https://api.example.com:8443/', 'http://localhost', 'http://localhost:8787/', 'http://127.0.0.1:9', 'HTTP://LOCALHOST:1/x']) assert.doesNotThrow(() => ok(u), u)
  for (const u of [
    'http://nexoura-api.onrender.com',
    'http://10.0.0.1:8787',
    'http://localhost.evil.example',
    'http://localhost:80@evil.example',
    'http://127.0.0.1.nip.io',
    'http://[::ffff:7f00:1]',
    'https://user@evil.example',
    'https://',
    'ws://localhost',
  ])
    assert.throws(() => ok(u), /https:\/\//, u)
})

test('path parameters are percent-encoded (a crafted id or address cannot change the path)', async () => {
  const { f, calls } = fake(Array.from({ length: 5 }, () => ({ status: 200, body: {} })))
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  const evil = '../../ops/tenants?x=' as unknown as `0x${string}`
  await c.recipe(31337, '1/../../ops')
  await c.ownerPortfolios(31337, evil)
  await c.portfolio(31337, evil)
  await c.activity(31337, evil)
  assert.deepEqual(
    calls.map((x) => x.url),
    [
      'http://127.0.0.1:9/v1/engine/recipes/1%2F..%2F..%2Fops?chainId=31337',
      'http://127.0.0.1:9/v1/engine/owners/..%2F..%2Fops%2Ftenants%3Fx%3D/portfolios?chainId=31337',
      'http://127.0.0.1:9/v1/engine/portfolios/..%2F..%2Fops%2Ftenants%3Fx%3D?chainId=31337',
      'http://127.0.0.1:9/v1/engine/portfolios/..%2F..%2Fops%2Ftenants%3Fx%3D/activity?chainId=31337',
    ],
  )
  // an ordinary address is unchanged
  await c.portfolio(31337, addr('p'))
  assert.equal(calls[4].url, `http://127.0.0.1:9/v1/engine/portfolios/${addr('p')}?chainId=31337`)
})

test('client (portfolio data): performance and history paths, history query, percent-encoded segments', async () => {
  const { f, calls } = fake(Array.from({ length: 5 }, () => ({ status: 200, body: {} })))
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  const o = addr('owner')
  await c.ownerPerformance(46630, o, { limit: 10, cursor: 'abc' })
  await c.positionPerformance(46630, o, 7n)
  await c.positionHistory(46630, o, '7', { resolution: '1d', from: new Date('2026-12-01T00:00:00Z'), to: '2026-12-08T00:00:00.000Z', limit: 30 })
  await c.ownerHistory(46630, o)
  await c.positionHistory(46630, o, '1/../../ops')
  assert.deepEqual(
    calls.map((x) => x.url),
    [
      `http://127.0.0.1:9/v1/engine/owners/${o}/performance?chainId=46630&limit=10&cursor=abc`,
      `http://127.0.0.1:9/v1/engine/owners/${o}/positions/7/performance?chainId=46630`,
      `http://127.0.0.1:9/v1/engine/owners/${o}/positions/7/history?chainId=46630&resolution=1d&from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-08T00%3A00%3A00.000Z&limit=30`,
      `http://127.0.0.1:9/v1/engine/owners/${o}/history?chainId=46630`,
      `http://127.0.0.1:9/v1/engine/owners/${o}/positions/1%2F..%2F..%2Fops/history?chainId=46630`,
    ],
  )
})

test('client (api-billing, 0.6.0): usage and usageDaily paths; USAGE_METER_BUSY 503 is retried', async () => {
  const { f, calls } = fake([
    { status: 200, body: {} },
    { status: 200, body: {} },
    { status: 200, body: {} },
    { status: 503, body: problem('USAGE_METER_BUSY'), headers: { 'retry-after': '1' } },
    { status: 200, body: { units: 1 } },
  ])
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  await c.usage()
  await c.usage({ period: '2026-11' })
  await c.usageDaily({ period: '2026-10' })
  assert.deepEqual(await c.usageDaily(), { units: 1 })
  assert.deepEqual(
    calls.map((x) => x.url),
    [
      'http://127.0.0.1:9/v1/engine/usage',
      'http://127.0.0.1:9/v1/engine/usage?period=2026-11',
      'http://127.0.0.1:9/v1/engine/usage/daily?period=2026-10',
      'http://127.0.0.1:9/v1/engine/usage/daily',
      'http://127.0.0.1:9/v1/engine/usage/daily',
    ],
  )
})

test('client (router stack): ownerPositions and ownerActivity paths and query; owner and chainId are checked before any request', async () => {
  const { f, calls } = fake(Array.from({ length: 3 }, () => ({ status: 200, body: { items: [], nextCursor: null } })))
  const c = createEngineClient({ baseUrl: BASE, apiKey: KEY, fetch: f, sleep })
  const o = addr('owner')
  await c.ownerPositions(46630, o)
  await c.ownerPositions(46630, o, { cursor: 'cnI6Mw', limit: 50 })
  await c.ownerActivity(31337, o.toLowerCase() as `0x${string}`, { limit: 10 })
  assert.deepEqual(
    calls.map((x) => [x.method, x.url]),
    [
      ['GET', `http://127.0.0.1:9/v1/engine/owners/${o}/positions?chainId=46630`],
      ['GET', `http://127.0.0.1:9/v1/engine/owners/${o}/positions?chainId=46630&cursor=cnI6Mw&limit=50`],
      ['GET', `http://127.0.0.1:9/v1/engine/owners/${o.toLowerCase()}/activity?chainId=31337&limit=10`],
    ],
  )
  // a crafted owner or a chain id that is not a positive integer: refused, nothing sent
  const evil = '../../ops/tenants?x=' as unknown as `0x${string}`
  for (const [fn, chainId, owner] of [
    ['ownerPositions', 46630, evil],
    ['ownerActivity', 46630, evil],
    ['ownerPositions', 46630.5, o],
    ['ownerActivity', Number.NaN, o],
    ['ownerPositions', '46630' as unknown as number, o],
    ['ownerActivity', 0, o],
  ] as const) {
    assert.throws(
      () => (c[fn] as (a: number, b: `0x${string}`) => unknown)(chainId, owner),
      (e: unknown) => e instanceof EngineApiError && e.code === 'ARGS_INVALID' && e.status === 0,
      `${fn}(${String(chainId)}, ${owner})`,
    )
  }
  assert.equal(calls.length, 3, 'no request for a refused argument')
})
