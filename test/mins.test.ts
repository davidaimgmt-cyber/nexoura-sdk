// computeMins equals the Solidity reference in the forge vectors (sdk-mins.json) (real preview legs of the
// fixture x synthetic quotes x slippages), and holds max(floorOut, 1) <= minOut <= q over 10,000 seeded random legs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Address, Hex } from 'viem'
import { NexouraSdkError } from '../src/error-codes.js'
import { quoterV2Abi } from '../src/generated/abis.js'
import { computeMins, quoteLegs, requireMins, type LegQuote } from '../src/quote.js'
import { STATUS, type Leg, type Status } from '../src/types.js'
import { addr, loadJson, prng, testManifest, vectorsPath } from './helpers.js'
import { Revert, stubClient } from './stub.js'

interface RawLeg { tokenIn: Address; tokenOut: Address; amountIn: string; fairOut: string; floorOut: string; adapter: Address; path: Hex; status: Status }
interface Case { leg: string; quoterOut: string; slippageBps: string; expect: { ok: true; minOut: string; minSource: 'quote' | 'floor'; warnings: string[] } | { ok: false; code: string } }
const V = loadJson<{ schema: string; legs: RawLeg[]; cases: Case[] }>(vectorsPath('sdk-mins.json'))
const toLeg = (l: RawLeg): Leg => ({ ...l, amountIn: BigInt(l.amountIn), fairOut: BigInt(l.fairOut), floorOut: BigInt(l.floorOut) })

test('computeMins equals the forge reference for every vector (q < floor, floor dominates, tiny legs, statuses)', () => {
  assert.equal(V.schema, 'nexoura.sdk-mins/1')
  assert.equal(V.cases.length, 280)
  const seen = new Set<string>()
  for (const c of V.cases) {
    const leg = toLeg(V.legs[Number(c.leg)])
    const [r] = computeMins([{ leg, quoterOut: BigInt(c.quoterOut) }], Number(c.slippageBps))
    const label = `leg ${c.leg} q ${c.quoterOut} s ${c.slippageBps}`
    if (c.expect.ok) {
      assert.ok(r.ok, label)
      assert.equal(r.minOut, BigInt(c.expect.minOut), label)
      assert.equal(r.minSource, c.expect.minSource, label)
      assert.deepEqual(r.warnings, c.expect.warnings, label)
      seen.add(r.minSource)
      if (r.warnings.length) seen.add('FLOOR_DOMINATES')
      if (leg.floorOut === 0n && r.minOut === 1n) seen.add('tiny')
    } else {
      assert.ok(!r.ok, label)
      assert.equal(r.code, c.expect.code, label)
      seen.add(c.expect.code)
    }
  }
  for (const k of ['quote', 'floor', 'FLOOR_DOMINATES', 'tiny', 'LEG_OUTSIDE_ORACLE_BOUND', 'LEG_ZERO', 'NO_ROUTE', 'PRICE_STALE']) assert.ok(seen.has(k), `vectors cover ${k}`)
})

test('10,000 seeded random legs: max(floorOut, 1) <= minOut <= q; q < floor and q == 0 refused', () => {
  const r = prng(0xa5a5)
  for (let i = 0; i < 10_000; i++) {
    const fair = r.pick([0n, 1n, 2n, 99n, 10n ** 6n, r.big(10n ** 30n)])
    const floor = (fair * BigInt(10_000 - r.int(0, 500))) / 10_000n
    const q = r.pick([0n, floor, floor + 1n, floor === 0n ? 0n : floor - 1n, r.big(fair * 2n + 5n)])
    const s = r.int(1, 1000)
    const leg: Leg = { tokenIn: addr('a'), tokenOut: addr('b'), amountIn: 1n + r.big(10n ** 24n), fairOut: fair, floorOut: floor, adapter: addr('adapter'), path: '0x', status: 'Ok' }
    const [x] = computeMins([{ leg, quoterOut: q }], s)
    if (q < floor) assert.ok(!x.ok && x.code === 'LEG_OUTSIDE_ORACLE_BOUND')
    else if (q === 0n) assert.ok(!x.ok && x.code === 'LEG_ZERO')
    else {
      assert.ok(x.ok)
      assert.ok(x.minOut >= floor && x.minOut >= 1n, `min ${x.minOut} < max(floor ${floor}, 1)`)
      assert.ok(x.minOut <= q, `min ${x.minOut} > q ${q}`)
      assert.equal(x.minOut, [floor, (q * BigInt(10_000 - s)) / 10_000n, 1n].reduce((a, b) => (a > b ? a : b)))
    }
  }
})

test('non-Ok, empty and unquoted legs fail with their code; keepOnFailure keeps them with min 0 (redeem)', () => {
  const base: Leg = { tokenIn: addr('tsla'), tokenOut: addr('usdg'), amountIn: 10n, fairOut: 100n, floorOut: 99n, adapter: addr('adapter'), path: '0x', status: 'Ok' }
  const qs: LegQuote[] = [
    ...STATUS.filter((s) => s !== 'Ok').map((status) => ({ leg: { ...base, status }, quoterOut: null })),
    { leg: { ...base, amountIn: 0n }, quoterOut: null },
    { leg: base, quoterOut: null, quoteError: 'QUOTER_UNAVAILABLE' },
    { leg: base, quoterOut: 100n },
  ]
  const r = computeMins(qs)
  assert.deepEqual(r.slice(0, 8).map((x) => (x.ok ? 'ok' : x.code)), ['NO_FEED', 'PRICE_STALE', 'PRICE_INVALID', 'ORACLE_PAUSED', 'MULTIPLIER_PENDING', 'FEED_BEHIND_MULTIPLIER', 'EQUITY_READ_FAILED', 'NO_ROUTE'])
  assert.deepEqual(r.slice(8).map((x) => (x.ok ? 'ok' : x.code)), ['LEG_ZERO', 'QUOTER_UNAVAILABLE', 'ok'])
  const kept = computeMins(qs, 50, { keepOnFailure: true })
  for (const x of kept.slice(0, 10)) assert.ok(!x.ok && x.keptInKind && x.minOut === 0n && x.warnings.includes('LEG_KEPT_IN_KIND'))
  // q 100 at 50 bps: floor(99.5) = 99 = floorOut
  assert.deepEqual(requireMins(kept), [...Array(10).fill(0n), 99n])
  assert.throws(() => requireMins(r, { legs: qs.map((q) => q.leg), usdg: addr('usdg') }), (e: unknown) => e instanceof NexouraSdkError && e.code === 'NO_FEED' && e.details?.asset === addr('tsla'))
  for (const s of [0, 1001, 1.5, -1]) assert.throws(() => computeMins(qs, s), (e: unknown) => e instanceof NexouraSdkError && e.code === 'ARGS_INVALID')
})

test('quoteLegs: QuoterV2 keyed by the leg adapter, pinned to the block, with and without Multicall3', async () => {
  for (const mc of [undefined, addr('multicall3')]) {
    const m = testManifest({ multicall3: mc ?? null })
    const chain = stubClient({ chainId: 31337, multicall: mc })
    const seenBlocks = new Set<bigint | undefined>()
    chain.on(addr('quoter'), quoterV2Abi, 'quoteExactInput', ([path, amountIn], o) => {
      seenBlocks.add(o.blockNumber)
      if (path === '0xdead') throw new Revert('0x')
      return [(amountIn as bigint) * 2n, [], [], 0n]
    })
    const leg = (o: Partial<Leg>): Leg => ({ tokenIn: addr('usdg'), tokenOut: addr('tsla'), amountIn: 5n, fairOut: 10n, floorOut: 9n, adapter: addr('adapter'), path: '0xbeef', status: 'Ok', ...o })
    const r = await quoteLegs(chain, m, [leg({}), leg({ adapter: addr('other-adapter') }), leg({ path: '0xdead' }), leg({ status: 'Stale' }), leg({ amountIn: 0n })], { blockNumber: 77n })
    assert.deepEqual(r.map((x) => x.quoterOut), [10n, null, null, null, null])
    assert.deepEqual(r.map((x) => x.quoteError ?? null), [null, 'QUOTER_UNAVAILABLE', 'QUOTER_UNAVAILABLE', null, null])
    assert.deepEqual([...seenBlocks], [77n])
  }
})
