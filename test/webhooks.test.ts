// @nexoura/sdk/webhooks (partner-webhooks): Standard Webhooks v1 vectors, the verifier's reject table and
// rotation, and the type guard over one documented example per type.
//
// Vectors: V1 is the HMAC example of the Standard Webhooks reference libraries (secret, msg id, timestamp, body). The
// spec text (standard-webhooks/spec/standard-webhooks.md, read from raw source on 2026-11-12) defines the scheme but
// publishes no secret for its own example, so V1 and V2-V4 were (re)computed with Python's hmac module, an
// implementation independent of this code, of node:crypto and of Web Crypto.
import assert from 'node:assert/strict'
import { createHmac, randomBytes, randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  base64Decode,
  base64Encode,
  isWebhookEvent,
  signWebhook,
  verifyWebhook,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_SUBSCRIBABLE_TYPES,
  WebhookVerificationError,
  type WebhookEvent,
  type WebhookVerificationReason,
} from '../src/webhooks.js'
import { encodeAbiParameters, encodeEventTopics, getAddress, type Abi, type Address, type Hex, type PublicClient } from 'viem'
import { chainlinkOracleAbi, getManifest, portfolioAbi, portfolioEngineAbi, recipeRegistryAbi } from '../src/index.js'

const VECTORS = [
  { name: 'V1 (Standard Webhooks libraries)', secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', id: 'msg_p5jXN8AQM9LWM0D4loKWxJek', ts: 1614265330, body: '{"test": 2432232314}', sig: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=' },
  { name: 'V2 (UTF-8 body, 32-byte secret)', secret: 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=', id: 'evt_0123456789abcdef0123456789abcdef', ts: 1762905600, body: '{"id":"evt_0123456789abcdef0123456789abcdef","name":"Ünïcode €","n":"1"}', sig: 'v1,Ee4KREWY2N9PWEUwVb5ffH63rUf+ajooCXIoXbzCwUY=' },
  { name: 'V3 (the spec example message)', secret: 'whsec_ERERERERERERERERERERERERERERERER', id: 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W', ts: 1674087231, body: '{"type":"contact.created","timestamp":"2022-11-03T20:26:10.344522Z","data":{"id":"1f81eb52-5198-4599-803e-771906343485"}}', sig: 'v1,w9RuhvlXi2/vhsx5jDTUMTHqECl2zRRiy7ymFg8+5bo=' },
  { name: 'V4 (empty body, 64-byte secret, timestamp 0)', secret: 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4vMDEyMzQ1Njc4OTo7PD0+Pw==', id: 'evt_test_ffffffffffffffffffffffffffffffff', ts: 0, body: '', sig: 'v1,AHhTsXGjmCLvE1+nOG3yGd6GXlQQx9MOKdwbkvCkxiM=' },
]

const EXAMPLES: WebhookEvent[] = JSON.parse(readFileSync(new URL('./fixtures/webhook-examples.json', import.meta.url), 'utf8'))
const SECRET = `whsec_${randomBytes(32).toString('base64')}`
const OTHER = `whsec_${randomBytes(32).toString('base64')}`
const NOW = 1_762_905_600_000

async function delivery(ev: WebhookEvent, o: { secret?: string; ts?: number; body?: string } = {}) {
  const body = o.body ?? JSON.stringify(ev)
  const ts = o.ts ?? NOW / 1000
  return { body, headers: { 'webhook-id': ev.id, 'webhook-timestamp': String(ts), 'webhook-signature': await signWebhook({ secret: o.secret ?? SECRET, id: ev.id, timestamp: ts, body }) } }
}
const reason = (r: WebhookVerificationReason) => (e: unknown) => e instanceof WebhookVerificationError && e.reason === r

test('Standard Webhooks vector: signWebhook reproduces each vector; verifyWebhook accepts its signature', async () => {
  for (const v of VECTORS) {
    assert.equal(await signWebhook({ secret: v.secret, id: v.id, timestamp: v.ts, body: v.body }), v.sig, v.name)
    assert.equal(await signWebhook({ secret: v.secret.slice('whsec_'.length), id: v.id, timestamp: v.ts, body: new TextEncoder().encode(v.body) }), v.sig, `${v.name}: bare base64, bytes`)
    // the vectors' bodies are not Nexoura webhooks: a matching signature gets as far as the payload check
    const headers = { 'webhook-id': v.id, 'webhook-timestamp': String(v.ts), 'webhook-signature': v.sig }
    if (!v.id.includes('.')) await assert.rejects(verifyWebhook({ secret: v.secret, headers, body: v.body, now: () => v.ts * 1000 }), reason('BAD_PAYLOAD'), v.name)
    const flipped = v.sig.slice(0, 5) + (v.sig[5] === 'A' ? 'B' : 'A') + v.sig.slice(6)
    await assert.rejects(verifyWebhook({ secret: v.secret, headers: { ...headers, 'webhook-signature': flipped }, body: v.body, now: () => v.ts * 1000 }), reason('NO_MATCHING_SIGNATURE'), v.name)
  }
})

test('fuzz: signWebhook equals HMAC-SHA256 by node:crypto for random secrets, ids, timestamps and bodies', async () => {
  for (let i = 0; i < 200; i++) {
    const key = randomBytes(24 + randomInt(41))
    const id = `evt_${randomBytes(16).toString('hex')}`
    const ts = randomInt(2 ** 40)
    const body = randomBytes(randomInt(600))
    const want = `v1,${createHmac('sha256', key).update(`${id}.${ts}.`).update(body).digest('base64')}`
    assert.equal(await signWebhook({ secret: `whsec_${key.toString('base64')}`, id, timestamp: ts, body: new Uint8Array(body) }), want)
  }
})

test('base64: encode and decode agree with Buffer (fuzz), padding optional, other alphabets refused', () => {
  for (let i = 0; i < 300; i++) {
    const b = randomBytes(randomInt(70))
    assert.equal(base64Encode(new Uint8Array(b)), b.toString('base64'))
    assert.deepEqual(Buffer.from(base64Decode(b.toString('base64'))!), b)
    assert.deepEqual(Buffer.from(base64Decode(b.toString('base64').replace(/=+$/, ''))!), b)
  }
  for (const bad of ['a', 'ab$c', 'ab-_', '====', 'abc==='])
    assert.equal(base64Decode(bad), null, bad)
})

test('parses every documented example: each verifies and the type guard accepts it; one example per type', async () => {
  assert.deepEqual(EXAMPLES.map((e) => e.type), [...WEBHOOK_EVENT_TYPES])
  assert.deepEqual([...WEBHOOK_SUBSCRIBABLE_TYPES], WEBHOOK_EVENT_TYPES.filter((t) => t !== 'webhook.test'))
  for (const ev of EXAMPLES) {
    assert.equal(isWebhookEvent(ev), true, ev.type)
    const d = await delivery(ev)
    assert.deepEqual(await verifyWebhook({ secret: SECRET, headers: d.headers, body: d.body, now: () => NOW }), ev, ev.type)
    // unknown extra fields are allowed (additive within version 1)
    assert.equal(isWebhookEvent({ ...ev, extra: 1, data: { ...ev.data, newField: 'x' } }), true, `${ev.type} + unknown fields`)
  }
  // the truncated form keeps the chain reference
  const big = EXAMPLES[1] as Extract<WebhookEvent, { type: 'portfolio.minted' }>
  const chain = (big.data as { chain: unknown }).chain
  assert.equal(isWebhookEvent({ ...big, data: { truncated: true, activityUrl: '/v1/engine/portfolios/0x/activity?chainId=46630', chain } }), true)
  assert.equal(isWebhookEvent({ ...big, data: { truncated: true } }), false, 'truncated still needs the chain')
})

test('the type guard refuses malformed envelopes and data', () => {
  const [created, minted, , , , , , recipe, , , proposed, , , paused, ping] = EXAMPLES as unknown as Record<string, unknown>[]
  const data = (e: Record<string, unknown>) => e.data as Record<string, unknown>
  const bad: [string, unknown][] = [
    ['null', null],
    ['array', [created]],
    ['unknown type', { ...created, type: 'portfolio.liquidated' }],
    ['version 2', { ...created, version: '2' }],
    ['numeric version', { ...created, version: 1 }],
    ['bad id', { ...created, id: 'evt_XYZ' }],
    ['test id on an event', { ...created, id: ping.id }],
    ['event id on a test', { ...ping, id: created.id }],
    ['chainId string', { ...created, chainId: '46630' }],
    ['livemode missing', { ...created, livemode: undefined }],
    ['timestamp not ISO', { ...created, timestamp: '12 Nov 2026' }],
    ['amount as number', { ...minted, data: { ...data(minted), stableIn: 250000000 } }],
    ['negative amount', { ...minted, data: { ...data(minted), fee: '-1' } }],
    ['owner not an address', { ...minted, data: { ...data(minted), owner: '0x12' } }],
    ['no chain ref', { ...minted, data: { ...data(minted), chain: undefined } }],
    ['finality latest', { ...minted, data: { ...data(minted), chain: { ...(data(minted).chain as object), finality: 'latest' } } }],
    ['weights not ints', { ...recipe, data: { ...data(recipe), weightsBps: ['6000'] } }],
    ['eta number', { ...proposed, data: { ...data(proposed), eta: 1 } }],
    ['bad source', { ...proposed, data: { ...data(proposed), source: 'factory' } }],
    ['bad scope', { ...paused, data: { ...data(paused), scope: 'everything' } }],
  ]
  for (const [name, x] of bad) assert.equal(isWebhookEvent(x), false, name)
})

test('router-stack data (feature portfolio-router): (owner, recipeId), stack router, estimated true, no portfolio; refused when malformed', () => {
  const [, minted, redeemed, rebalanced, , , , , , , proposed] = EXAMPLES as unknown as Record<string, unknown>[]
  const chain = (minted.data as { chain: unknown }).chain
  const owner = getAddress('0x00000000000000000000000000000000000000a1')
  const ref = { stack: 'router', owner, recipeId: '7', estimated: true, chain }
  const ok: [string, unknown][] = [
    ['minted', { ...minted, data: { ...ref, stableIn: '1000' } }],
    ['redeemed', { ...redeemed, data: { ...ref, stableOut: '990' } }],
    ['rebalanced', { ...rebalanced, data: { ...ref, oldRecipeId: '6', newRecipeId: '7', recipeSwitched: true, stableReturned: '3' } }],
    ['config from the router', { ...proposed, data: { ...(proposed.data as object), source: 'router' } }],
  ]
  for (const [name, x] of ok) assert.equal(isWebhookEvent(x), true, name)
  const bad: [string, unknown][] = [
    ['no estimated', { ...minted, data: { ...ref, estimated: undefined, stableIn: '1' } }],
    ['estimated false', { ...minted, data: { ...ref, estimated: false, stableIn: '1' } }],
    ['owner not an address', { ...minted, data: { ...ref, owner: '0x12', stableIn: '1' } }],
    ['no recipeId', { ...redeemed, data: { ...ref, recipeId: undefined, stableOut: '1' } }],
    ['rebalanced without stableReturned', { ...rebalanced, data: { ...ref, oldRecipeId: '6', newRecipeId: '7', recipeSwitched: true } }],
    // an engine-stack payload claiming the router stack must carry the router fields
    ['engine fields under stack router', { ...minted, data: { ...(minted.data as object), stack: 'router' } }],
  ]
  for (const [name, x] of bad) assert.equal(isWebhookEvent(x), false, name)
})

test('recipe events name their registry and stack (audit D 3); bodies from before carry neither and still pass', () => {
  const recipes = (EXAMPLES as unknown as Record<string, unknown>[]).filter((e) => String(e.type).startsWith('recipe.'))
  assert.equal(recipes.length, 3)
  for (const ev of recipes) {
    const d = ev.data as Record<string, unknown>
    assert.deepEqual([d.stack, typeof d.contract], ['engine', 'string'], String(ev.type))
    assert.equal(isWebhookEvent({ ...ev, data: { ...d, stack: 'router' } }), true)
    const { stack: _s, contract: _c, ...old } = d
    assert.equal(isWebhookEvent({ ...ev, data: old }), true, 'an older body without them')
    assert.equal(isWebhookEvent({ ...ev, data: { ...d, stack: 'pooled' } }), false)
    assert.equal(isWebhookEvent({ ...ev, data: { ...d, contract: '0x12' } }), false)
  }
})

test('rejects …: missing headers, tampered body, wrong secret, old / future timestamps, non-v1 schemes, bad input', async () => {
  const ev = EXAMPLES[1]
  const d = await delivery(ev)
  const v = (o: Partial<Parameters<typeof verifyWebhook>[0]>) => verifyWebhook({ secret: SECRET, headers: d.headers, body: d.body, now: () => NOW, ...o })
  const without = (k: string) => Object.fromEntries(Object.entries(d.headers).filter(([h]) => h !== k))
  const rows: [string, () => Promise<unknown>, WebhookVerificationReason][] = [
    ['no webhook-id', () => v({ headers: without('webhook-id') }), 'MISSING_HEADER'],
    ['no webhook-timestamp', () => v({ headers: without('webhook-timestamp') }), 'MISSING_HEADER'],
    ['no webhook-signature', () => v({ headers: without('webhook-signature') }), 'MISSING_HEADER'],
    ['empty signature', () => v({ headers: { ...d.headers, 'webhook-signature': '' } }), 'MISSING_HEADER'],
    ['id with a dot', () => v({ headers: { ...d.headers, 'webhook-id': 'evt.1' } }), 'MISSING_HEADER'],
    ['tampered body', () => v({ body: d.body.replace('250000000', '250000001') }), 'NO_MATCHING_SIGNATURE'],
    ['re-serialised body', () => v({ body: JSON.stringify(JSON.parse(d.body), null, 2) }), 'NO_MATCHING_SIGNATURE'],
    ['wrong secret', () => v({ secret: OTHER }), 'NO_MATCHING_SIGNATURE'],
    ['other id', () => v({ headers: { ...d.headers, 'webhook-id': EXAMPLES[0].id } }), 'NO_MATCHING_SIGNATURE'],
    ['other timestamp', () => v({ headers: { ...d.headers, 'webhook-timestamp': String(NOW / 1000 + 1) } }), 'NO_MATCHING_SIGNATURE'],
    ['only a v1a signature', () => v({ headers: { ...d.headers, 'webhook-signature': d.headers['webhook-signature'].replace('v1,', 'v1a,') } }), 'NO_MATCHING_SIGNATURE'],
    ['a v2 scheme', () => v({ headers: { ...d.headers, 'webhook-signature': d.headers['webhook-signature'].replace('v1,', 'v2,') } }), 'NO_MATCHING_SIGNATURE'],
    ['bare base64 (no scheme)', () => v({ headers: { ...d.headers, 'webhook-signature': d.headers['webhook-signature'].slice(3) } }), 'NO_MATCHING_SIGNATURE'],
    ['timestamp 301 s old', () => v({ now: () => NOW + 301_000 }), 'TIMESTAMP_TOO_OLD'],
    ['timestamp 301 s ahead', () => v({ now: () => NOW - 301_000 }), 'TIMESTAMP_IN_FUTURE'],
    ['tolerance 0, 1 s old', () => v({ now: () => NOW + 1000, toleranceSeconds: 0 }), 'TIMESTAMP_TOO_OLD'],
    ['timestamp in ms', () => v({ headers: { ...d.headers, 'webhook-timestamp': String(NOW) } }), 'TIMESTAMP_IN_FUTURE'],
    ['timestamp not a number', () => v({ headers: { ...d.headers, 'webhook-timestamp': '1.7e9' } }), 'BAD_TIMESTAMP'],
    ['negative timestamp', () => v({ headers: { ...d.headers, 'webhook-timestamp': '-5' } }), 'BAD_TIMESTAMP'],
    ['secret not base64', () => v({ secret: 'whsec_not base64!' }), 'BAD_SECRET'],
    ['secret too short', () => v({ secret: 'whsec_AAAA' }), 'BAD_SECRET'],
    ['no secrets', () => v({ secret: [] }), 'BAD_SECRET'],
  ]
  for (const [name, p, r] of rows) await assert.rejects(p(), reason(r), name)
  // a valid signature over a body that is not a Nexoura webhook, or whose id differs from the header
  const notJson = await delivery(ev, { body: 'not json' })
  await assert.rejects(verifyWebhook({ secret: SECRET, ...notJson, now: () => NOW }), reason('BAD_PAYLOAD'))
  const otherId = await delivery(ev, { body: JSON.stringify({ ...ev, id: EXAMPLES[0].id }) })
  await assert.rejects(verifyWebhook({ secret: SECRET, ...otherId, now: () => NOW }), reason('BAD_PAYLOAD'))
  const badUtf8 = new Uint8Array([0x7b, 0xff, 0x7d])
  const sig = await signWebhook({ secret: SECRET, id: ev.id, timestamp: NOW / 1000, body: badUtf8 })
  await assert.rejects(verifyWebhook({ secret: SECRET, headers: { ...d.headers, 'webhook-signature': sig }, body: badUtf8, now: () => NOW }), reason('BAD_PAYLOAD'))
  // the edges of the tolerance are accepted; the error message never carries the secret or the signature
  await v({ now: () => NOW + 300_000 })
  await v({ now: () => NOW - 300_000 })
  const e = await v({ secret: OTHER }).catch((x: Error) => x)
  assert.ok(e instanceof WebhookVerificationError)
  for (const s of [SECRET, OTHER, d.headers['webhook-signature']]) assert.ok(!e.message.includes(s) && !e.message.includes(s.slice(6, 20)))
})

test('accepts during rotation: any one valid signature among several, and any one of several secrets', async () => {
  const ev = EXAMPLES[3]
  const d = await delivery(ev)
  const old = await signWebhook({ secret: OTHER, id: ev.id, timestamp: NOW / 1000, body: d.body })
  const both = `${d.headers['webhook-signature']} ${old}`
  for (const [name, secret, signature] of [
    ['new secret, both signatures', SECRET, both],
    ['old secret, both signatures', OTHER, both],
    ['both secrets, the new signature only', [OTHER, SECRET], d.headers['webhook-signature']],
    ['an unknown v1a entry first', SECRET, `v1a,${'A'.repeat(86)}== ${d.headers['webhook-signature']}`],
    ['garbage entries ignored', SECRET, `v1,!!! v1,${'A'.repeat(44)} ${d.headers['webhook-signature']}`],
  ] as const)
    assert.equal((await verifyWebhook({ secret, headers: { ...d.headers, 'webhook-signature': signature }, body: d.body, now: () => NOW })).id, ev.id, name)
})

test('headers are case-insensitive (record, Fetch Headers, arrays); the body may be a string or a Uint8Array', async () => {
  const ev = EXAMPLES[7]
  const d = await delivery(ev)
  const upper = { 'Webhook-Id': d.headers['webhook-id'], 'WEBHOOK-TIMESTAMP': d.headers['webhook-timestamp'], 'Webhook-Signature': d.headers['webhook-signature'], 'Content-Type': 'application/json' }
  assert.equal((await verifyWebhook({ secret: SECRET, headers: upper, body: d.body, now: () => NOW })).type, 'recipe.created')
  assert.equal((await verifyWebhook({ secret: SECRET, headers: new Headers(upper), body: new TextEncoder().encode(d.body), now: () => NOW })).type, 'recipe.created')
  const old = await signWebhook({ secret: OTHER, id: ev.id, timestamp: NOW / 1000, body: d.body })
  assert.equal((await verifyWebhook({ secret: SECRET, headers: { ...d.headers, 'webhook-signature': [old, d.headers['webhook-signature']] }, body: d.body, now: () => NOW })).type, 'recipe.created', 'split signature header')
  await assert.rejects(verifyWebhook({ secret: SECRET, headers: { ...d.headers, 'webhook-id': [ev.id, EXAMPLES[0].id] }, body: d.body, now: () => NOW }), reason('MISSING_HEADER'), 'conflicting ids')
  assert.equal((await verifyWebhook({ secret: SECRET, headers: d.headers, body: d.body, now: () => NOW })).id, ev.id, 'default now is injectable')
})

test('examples/webhook-receiver.ts: verifies the raw body, answers 204, drops a duplicate id, 400 on a bad signature', async () => {
  const { createReceiver } = await import('../examples/webhook-receiver.js')
  const got: string[] = []
  const server = createReceiver({ secrets: [SECRET], onEvent: async (e) => void got.push(e.id), now: () => NOW })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  try {
    const port = (server.address() as { port: number }).port
    const post = (headers: Record<string, string>, body: string) => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    const d = await delivery(EXAMPLES[2])
    assert.equal((await post(d.headers, d.body)).status, 204)
    assert.equal((await post(d.headers, d.body)).status, 204, 'a retry is acknowledged')
    const bad = await post({ ...d.headers, 'webhook-signature': `v1,${'A'.repeat(43)}=` }, d.body)
    assert.equal(bad.status, 400)
    assert.deepEqual(await bad.json(), { error: 'NO_MATCHING_SIGNATURE' })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(got, [EXAMPLES[2].id], 'processed once')
  } finally {
    await new Promise((r) => server.close(r))
  }
})

test('examples/webhook-receiver.ts verifyByHand (the guide\'s by-hand check) agrees with the SDK', async () => {
  const { verifyByHand } = await import('../examples/webhook-receiver.js')
  const d = await delivery(EXAMPLES[0])
  const body = Buffer.from(d.body)
  assert.equal(verifyByHand(SECRET, d.headers, body, NOW / 1000), true)
  assert.equal(verifyByHand(OTHER, d.headers, body, NOW / 1000), false, 'wrong secret')
  assert.equal(verifyByHand(SECRET, d.headers, Buffer.from(d.body.replace('7', '8')), NOW / 1000), false, 'tampered body')
  assert.equal(verifyByHand(SECRET, d.headers, body, NOW / 1000 + 301), false, 'too old')
  assert.equal(verifyByHand(SECRET, d.headers, body, NOW / 1000 - 301), false, 'in the future')
  assert.equal(verifyByHand(SECRET, { ...d.headers, 'webhook-signature': `v1a,x ${d.headers['webhook-signature']}` }, body, NOW / 1000), true, 'another scheme is skipped')
  assert.equal(verifyByHand(SECRET, { ...d.headers, 'webhook-signature': 'v1,AAAA' }, body, NOW / 1000), false)
})

// ---------------------------------------------------------------- the example receiver (examples/webhook-receiver.ts)

/** the fixture's contracts (the examples' config events name them) on the bundled 46630 manifest */
const FIXTURE_MANIFEST = (() => {
  const m = getManifest(46630)
  return { ...m, contracts: { ...m.contracts, portfolioEngine: getAddress('0xDCc7C6c498cA8B09Be3d0Bea174E1A0FE36e6d87'), chainlinkOracle: getAddress('0x32DfE7458899D7749C4FEB4C02a694DA2383d995'), recipeRegistry: getAddress('0x825732b1e651c19e94A00FcDd6D1187f483BA61b') } }
})()
const LOG_OF: Record<string, { abi: Abi; name: (d: Record<string, unknown>) => string; at: (d: Record<string, unknown>) => Address }> = {
  'portfolio.created': { abi: portfolioEngineAbi, name: () => 'PortfolioCreated', at: () => FIXTURE_MANIFEST.contracts.portfolioEngine },
  'portfolio.minted': { abi: portfolioEngineAbi, name: () => 'Minted', at: () => FIXTURE_MANIFEST.contracts.portfolioEngine },
  'portfolio.redeemed': { abi: portfolioAbi, name: () => 'Redeemed', at: (d) => d.portfolio as Address },
  'portfolio.rebalanced': { abi: portfolioAbi, name: () => 'Rebalanced', at: (d) => d.portfolio as Address },
  'portfolio.withdrawn': { abi: portfolioAbi, name: () => 'Withdrawn', at: (d) => d.portfolio as Address },
  'portfolio.leg_skipped': { abi: portfolioAbi, name: () => 'LegSkipped', at: (d) => d.portfolio as Address },
  'portfolio.withdraw_skipped': { abi: portfolioAbi, name: () => 'WithdrawSkipped', at: (d) => d.portfolio as Address },
  'recipe.created': { abi: recipeRegistryAbi, name: () => 'RecipeCreated', at: () => FIXTURE_MANIFEST.contracts.recipeRegistry },
  'recipe.visibility_changed': { abi: recipeRegistryAbi, name: () => 'VisibilitySet', at: () => FIXTURE_MANIFEST.contracts.recipeRegistry },
  'recipe.delisted': { abi: recipeRegistryAbi, name: () => 'DelistedSet', at: () => FIXTURE_MANIFEST.contracts.recipeRegistry },
  'config.change_proposed': { abi: portfolioEngineAbi, name: () => 'ChangeProposed', at: (d) => d.contract as Address },
  'config.change_applied': { abi: chainlinkOracleAbi, name: () => 'ChangeApplied', at: (d) => d.contract as Address },
  'config.change_cancelled': { abi: recipeRegistryAbi, name: () => 'ChangeCancelled', at: (d) => d.contract as Address },
  'config.paused': { abi: recipeRegistryAbi, name: (d) => (d.scope === 'swaps' ? 'SwapsPausedSet' : 'CreationAndMintPausedSet'), at: (d) => d.contract as Address },
}
type AbiIn = { name: string; type: string; indexed?: boolean }
const value = (t: string, v: unknown): unknown => {
  if (t.endsWith('[]')) return ((v as unknown[] | undefined) ?? []).map((x) => value(t.slice(0, -2), x))
  if (/^uint(8|16|32)$/.test(t)) return Number(v ?? 0)
  if (t.startsWith('uint')) return BigInt(String(v ?? 0))
  if (t === 'bool') return v === true
  if (t === 'bytes32') return (v as Hex | undefined) ?? `0x${'00'.repeat(32)}`
  if (t === 'bytes') return (v as Hex | undefined) ?? '0x'
  return v
}
/** the on-chain log a fixture example describes (arguments the webhook omits, like salt or leg arrays, zeroed) */
function logFor(ev: WebhookEvent, o: { at?: Address; data?: Record<string, unknown> } = {}) {
  const d = { ...(ev.data as unknown as Record<string, unknown>), ...o.data }
  const spec = LOG_OF[ev.type]
  const item = (spec.abi as readonly { type: string; name?: string; inputs?: readonly AbiIn[] }[]).find((x) => x.type === 'event' && x.name === spec.name(d))!
  const inputs = item.inputs!
  const args = Object.fromEntries(inputs.map((i) => [i.name, value(i.type, d[i.name])]))
  const topics = encodeEventTopics({ abi: spec.abi, eventName: spec.name(d), args: Object.fromEntries(inputs.filter((i) => i.indexed).map((i) => [i.name, args[i.name]])) } as never)
  const plain = inputs.filter((i) => !i.indexed)
  return { address: o.at ?? spec.at(d), topics, data: encodeAbiParameters(plain as never, plain.map((i) => args[i.name]) as never), logIndex: (ev.data as unknown as { chain: { logIndex: number } }).chain.logIndex }
}
const PORTFOLIO = (EXAMPLES[0].data as unknown as { portfolio: Address }).portfolio
function fakeClient(ev: WebhookEvent, log: ReturnType<typeof logFor>, o: { status?: 'success' | 'reverted'; blockHash?: Hex; chainId?: number; canonical?: boolean; owner?: Address } = {}) {
  const ref = (ev.data as unknown as { chain: { blockNumber: string; blockHash: Hex; txHash: Hex } }).chain
  return {
    getChainId: async () => o.chainId ?? 46630,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (hash !== ref.txHash) throw new Error('not found')
      return { status: o.status ?? 'success', blockHash: o.blockHash ?? ref.blockHash, blockNumber: BigInt(ref.blockNumber), logs: [{ ...log, logIndex: log.logIndex + 1, address: log.address }, log] }
    },
    // the engine created exactly the fixture's portfolio (unless `canonical: false`); its owner is the fixture's owner
    readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) =>
      functionName === 'isPortfolio' ? (o.canonical ?? true) && String(args![0]).toLowerCase() === PORTFOLIO.toLowerCase() : (o.owner ?? (EXAMPLES[0].data as unknown as { owner: Address }).owner),
  } as unknown as PublicClient
}

test('confirmOnChain accepts each example only from its manifest emitter (or a canonical portfolio) with the claimed arguments', async () => {
  const { confirmOnChain } = await import('../examples/webhook-receiver.js')
  const STRANGER = getAddress(`0x${'5a'.repeat(20)}`)
  for (const ev of EXAMPLES) {
    if (ev.type === 'webhook.test') {
      assert.equal(await confirmOnChain(fakeClient(EXAMPLES[0], logFor(EXAMPLES[0])), ev, FIXTURE_MANIFEST), true)
      continue
    }
    const good = logFor(ev)
    assert.equal(await confirmOnChain(fakeClient(ev, good), ev, FIXTURE_MANIFEST), true, `${ev.type}: the real log`)
    assert.equal(await confirmOnChain(fakeClient(ev, logFor(ev, { at: STRANGER })), ev, FIXTURE_MANIFEST), false, `${ev.type}: another emitter (a look-alike contract in the same tx)`)
    // every argument the webhook repeats is compared: change one in the log
    const d = ev.data as unknown as Record<string, unknown>
    const field = ['stableIn', 'amount', 'recipeId', 'seriesId', 'key', 'paused', 'oldRecipeId', 'asset', 'token'].find((f) => f in d)!
    const other = typeof d[field] === 'boolean' ? !d[field] : typeof d[field] === 'string' && (d[field] as string).startsWith('0x') ? `0x${'7'.repeat((d[field] as string).length - 2)}` : '424242'
    assert.equal(await confirmOnChain(fakeClient(ev, logFor(ev, { data: { [field]: other } })), ev, FIXTURE_MANIFEST), false, `${ev.type}: ${field} differs on chain`)
    // a truncated body: the emitter and the event name still have to match
    const cut = { ...ev, data: { truncated: true, chain: d.chain } } as unknown as WebhookEvent
    assert.equal(await confirmOnChain(fakeClient(cut, good), cut, FIXTURE_MANIFEST), true, `${ev.type}: truncated`)
    assert.equal(await confirmOnChain(fakeClient(cut, logFor(ev, { at: STRANGER })), cut, FIXTURE_MANIFEST), false, `${ev.type}: truncated, another emitter`)
  }
  const wd = EXAMPLES.find((e) => e.type === 'portfolio.withdrawn')!
  assert.equal(await confirmOnChain(fakeClient(wd, logFor(wd), { canonical: false }), wd, FIXTURE_MANIFEST), false, 'a portfolio the engine did not create')
  assert.equal(await confirmOnChain(fakeClient(wd, logFor(wd), { owner: getAddress(`0x${'66'.repeat(20)}`) }), wd, FIXTURE_MANIFEST), false, 'the portfolio belongs to someone else')
  const cp = EXAMPLES.find((e) => e.type === 'config.change_proposed')!
  const asOracle = { ...cp, data: { ...cp.data, source: 'oracle' } } as unknown as WebhookEvent
  assert.equal(await confirmOnChain(fakeClient(asOracle, logFor(cp)), asOracle, FIXTURE_MANIFEST), false, 'source names another timelock')
  const ps = EXAMPLES.find((e) => e.type === 'config.paused')!
  const otherScope = { ...ps, data: { ...ps.data, scope: 'creation_and_mint' } } as unknown as WebhookEvent
  assert.equal(await confirmOnChain(fakeClient(otherScope, logFor(ps)), otherScope, FIXTURE_MANIFEST), false, 'scope does not match the event')
  const mt = EXAMPLES.find((e) => e.type === 'portfolio.minted')!
  assert.equal(await confirmOnChain(fakeClient(mt, logFor(mt), { status: 'reverted' }), mt, FIXTURE_MANIFEST), false, 'reverted')
  assert.equal(await confirmOnChain(fakeClient(mt, logFor(mt), { blockHash: `0x${'11'.repeat(32)}` }), mt, FIXTURE_MANIFEST), false, 'another block (reorged)')
  assert.equal(await confirmOnChain(fakeClient(mt, logFor(mt), { chainId: 1 }), mt, FIXTURE_MANIFEST), false, 'the RPC serves another chain')
  assert.equal(await confirmOnChain(fakeClient(mt, logFor(mt)), mt), false, 'the bundled 46630 manifest has other addresses than the fixture')
  assert.equal(await confirmOnChain(fakeClient(mt, logFor(mt)), { ...mt, chainId: 999 } as WebhookEvent), false, 'no manifest for the chain')
})

test('the example receiver marks an id seen only after the handler succeeded; a duplicate while it runs is skipped', async () => {
  const { createReceiver } = await import('../examples/webhook-receiver.js')
  let calls = 0
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => (release = r))
  const seen = new Set<string>()
  const server = createReceiver({
    secrets: [SECRET],
    seen,
    now: () => NOW,
    onEvent: async () => {
      calls++
      if (calls === 1) throw new Error('database down')
      await gate
    },
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
  try {
    const port = (server.address() as { port: number }).port
    const d = await delivery(EXAMPLES[1])
    const post = () => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json', ...d.headers }, body: d.body })
    const settle = () => new Promise((r) => setTimeout(r, 20))
    assert.equal((await post()).status, 204)
    await settle()
    assert.deepEqual([calls, seen.has(EXAMPLES[1].id)], [1, false], 'the handler failed: not marked')
    assert.equal((await post()).status, 204)
    await settle()
    assert.equal((await post()).status, 204, 'a duplicate while the second run is in progress')
    await settle()
    assert.equal(calls, 2, 'processed again after the failure, and only once while running')
    release()
    await settle()
    assert.equal(seen.has(EXAMPLES[1].id), true, 'marked after success')
    assert.equal((await post()).status, 204)
    await settle()
    assert.equal(calls, 2, 'a later duplicate is dropped')
  } finally {
    await new Promise((r) => server.close(r))
  }
})
