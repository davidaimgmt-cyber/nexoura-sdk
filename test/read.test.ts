// Readers over a stub chain: identical results with and without Multicall3 (unit part; the anvil e2e repeats
// it on a real chain), positions = holdings() plus universe balances outside the recipe (P4), VALUATION_UNAVAILABLE,
// pending-change states and expiry, and the pinned-block retry (P14).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAddress, zeroAddress, type Address, type Hex } from 'viem'
import { NexouraSdkError } from '../src/error-codes.js'
import { chainlinkOracleAbi, erc20Abi, portfolioAbi, portfolioEngineAbi, recipeRegistryAbi } from '../src/generated/abis.js'
import { feedKey, KEY_FEES, KEY_MAX_LEG_SLIPPAGE, pendingKeysFor, routeKey } from '../src/keys.js'
import { read, withPinnedBlock } from '../src/read.js'
import { addr, testManifest } from './helpers.js'
import { Revert, stubClient } from './stub.js'

const P = addr('portfolio')
const OWNER = addr('owner')
const [TSLA, NVDA, WETH] = [addr('tsla'), addr('nvda'), addr('weth')]
const USDG = addr('usdg')

function chainFor(mc?: Address, o: { valuationReverts?: boolean } = {}) {
  const m = testManifest({ multicall3: mc ?? null })
  const s = stubClient({ chainId: 31337, multicall: mc })
  const e = m.contracts.portfolioEngine
  const bal: Record<string, bigint> = { [TSLA]: 3n, [NVDA]: 4n, [WETH]: 5n, [USDG]: 6n }
  s.on(e, portfolioEngineAbi, 'portfolioOf', ([p]) => ((p as Address) === P ? [OWNER, 2n] : [zeroAddress, 0n]))
    .on(P, portfolioAbi, 'recipeId', () => 2n)
    .on(P, portfolioAbi, 'holdings', () => [[TSLA, NVDA, USDG], [3n, 4n, 6n]])
    .on(P, portfolioAbi, 'valuation', (_a, opts) => {
      if (o.valuationReverts || (opts.gas !== undefined && opts.gas < 1_000_000n)) throw new Revert('0x')
      return [[TSLA, NVDA, USDG], [750n, 480n, 6n], [0, 2, 0], 756n, false]
    })
  for (const t of [TSLA, NVDA, WETH, USDG]) s.on(t, erc20Abi, 'balanceOf', ([w]) => ((w as Address) === P ? bal[t] : 0n))
  s.on(e, portfolioEngineAbi, 'assetStatus', ([a]) => ((a as Address) === NVDA ? [2, 0n, 0n] : [0, 250n * 10n ** 18n, 1_790_000_000n]))
  const pending: Record<string, [bigint, number, Hex]> = {
    [`oracle:${feedKey(TSLA)}`]: [1_000n, 1, '0x01'],
    [`engine:${routeKey(NVDA)}`]: [2_000n, 1, '0x02'],
    [`engine:${KEY_MAX_LEG_SLIPPAGE}`]: [500n, 2, '0x03'],
    [`registry:${KEY_FEES}`]: [500n, 1, '0x04'],
  }
  const pc = (kind: string) => ([k]: readonly unknown[]) => pending[`${kind}:${k as Hex}`] ?? [0n, 0, '0x']
  s.on(m.contracts.chainlinkOracle, chainlinkOracleAbi, 'pendingChange', pc('oracle'))
    .on(e, portfolioEngineAbi, 'pendingChange', pc('engine'))
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'pendingChange', pc('registry'))
  return { m, s }
}

test('read.portfolio equals with and without Multicall3; positions add off-recipe universe balances (P4)', async () => {
  const views = []
  for (const mc of [undefined, addr('multicall3')]) {
    const { m, s } = chainFor(mc)
    const v = await read.portfolio(s, m, P, { blockNumber: 50n })
    assert.ok(v)
    views.push(v)
    assert.ok(s.calls.every((c) => c.blockNumber === 50n), 'every read pinned')
    if (mc) assert.ok(s.calls.some((c) => c.to === mc), 'batched through Multicall3')
    else assert.ok(!s.calls.some((c) => c.to === addr('multicall3')))
  }
  assert.deepEqual(views[0], views[1])
  const v = views[0]!
  assert.equal(v.owner, OWNER)
  assert.equal(v.recipeId, 2n)
  assert.deepEqual(v.positions.map((p) => [p.token, p.balance, p.inRecipe, p.isUsdg]), [[TSLA, 3n, true, false], [NVDA, 4n, true, false], [USDG, 6n, false, true], [WETH, 5n, false, false]])
  assert.equal(v.valuation?.totalOkE18, 756n)
  assert.deepEqual(v.valuation?.status, ['Ok', 'Stale', 'Ok'])
  assert.equal(await read.portfolio(chainFor().s, chainFor().m, addr('look-alike')), null, 'not canonical: null')
})

test('valuation is its own eth_call with an explicit gas; a failure gives VALUATION_UNAVAILABLE with holdings', async () => {
  const { m, s } = chainFor()
  await read.portfolio(s, m, P)
  const val = s.calls.find((c) => c.gas !== undefined)
  assert.equal(val?.gas, 3n * 700_000n + 500_000n)
  const low = await read.portfolio(s, m, P, { valuationGas: 100_000n })
  assert.equal(low?.valuation, null)
  assert.equal(low?.valuationError, 'VALUATION_UNAVAILABLE')
  assert.equal(low?.positions.length, 4)
  const { m: m2, s: s2 } = chainFor(undefined, { valuationReverts: true })
  assert.equal((await read.portfolio(s2, m2, P))?.valuationError, 'VALUATION_UNAVAILABLE')
})

test('pending changes with eta; registry and engine expire 14 days after eta, the oracle never', async () => {
  const { m, s } = chainFor()
  const at = async (now: bigint) => (await read.pendingChanges(s, m, { now, assets: [TSLA, NVDA] })).map((p) => `${p.contract}:${p.kind}:${p.state}`)
  assert.deepEqual(await at(100n), ['oracle:feed:pending', 'engine:route:pending', 'engine:maxLegSlippage:pending', 'registry:fees:pending'])
  assert.deepEqual(await at(1_500n), ['oracle:feed:ready', 'engine:route:pending', 'engine:maxLegSlippage:ready', 'registry:fees:ready'])
  const later = 2_000n + 14n * 86_400n + 1n
  assert.deepEqual(await at(later), ['oracle:feed:ready', 'engine:route:expired', 'engine:maxLegSlippage:expired', 'registry:fees:expired'])
  const all = await read.pendingChanges(s, m, { now: 0n, assets: [TSLA, NVDA] })
  assert.equal(all.find((p) => p.kind === 'feed')?.expiresAt, null)
  assert.equal(all.find((p) => p.kind === 'route')?.expiresAt, 2_000n + 14n * 86_400n)
  assert.equal(all.find((p) => p.kind === 'route')?.asset, NVDA)
})

test('pendingKeysFor always reads the stablecoin feed (it prices every leg); read.pendingChanges reports it as kind feed, asset USDG', async () => {
  const { m, s } = chainFor()
  const usdg = getAddress(m.usdg.address)
  for (const assets of [[], [TSLA], [TSLA, NVDA, usdg]] as Address[][]) {
    const keys = pendingKeysFor(m, assets).filter((k) => k.key === feedKey(usdg))
    assert.equal(keys.length, 1, `exactly once for [${assets.join(',')}]`)
    assert.deepEqual([keys[0].contract, keys[0].kind, keys[0].asset, keys[0].adapter], ['oracle', 'feed', usdg, null])
  }
  // queued on the oracle: listed, never expiring, even when no asset is asked for
  s.on(m.contracts.chainlinkOracle, chainlinkOracleAbi, 'pendingChange', ([k]) => ((k as Hex) === feedKey(usdg) ? [700n, 1, '0x05'] : [0n, 0, '0x']))
  const p = await read.pendingChanges(s, m, { now: 10n ** 9n, assets: [] })
  assert.deepEqual(p.filter((x) => x.contract === 'oracle').map((x) => [x.kind, x.asset, x.state, x.expiresAt]), [['feed', usdg, 'ready', null]])
})

test('assetStatus maps statuses to codes; multicall parity', async () => {
  const a = await read.assetStatus(chainFor().s, chainFor().m, [TSLA, NVDA])
  const b = await read.assetStatus(chainFor(addr('mc')).s, chainFor(addr('mc')).m, [TSLA, NVDA])
  assert.deepEqual(a, b)
  assert.deepEqual(a.map((x) => x.statusCode), ['OK', 'PRICE_STALE'])
})

test('P14: a pruned pinned block is retried once at a fresh block, then UPSTREAM_RPC_UNAVAILABLE; blocks never mix', async () => {
  const s = stubClient({ chainId: 31337, block: 10n })
  const blocks: bigint[] = []
  const r = await withPinnedBlock(s, async (b) => {
    blocks.push(b)
    s.block++
    if (blocks.length === 1) throw new Error('missing trie node 0xabc (path ) state 0xdef is not available')
    return b
  })
  assert.deepEqual(blocks, [10n, 11n])
  assert.equal(r, 11n)
  await assert.rejects(
    withPinnedBlock(s, async () => {
      throw new Error('header not found')
    }),
    (e: unknown) => e instanceof NexouraSdkError && e.code === 'UPSTREAM_RPC_UNAVAILABLE',
  )
  await assert.rejects(withPinnedBlock(s, async () => { throw new NexouraSdkError('SWAPS_PAUSED') }), (e: unknown) => e instanceof NexouraSdkError && e.code === 'SWAPS_PAUSED')
})

test('a revert surfaces its decoded code; a transport failure is UPSTREAM_RPC_UNAVAILABLE', async () => {
  const { m, s } = chainFor()
  s.revertWith(m.contracts.recipeRegistry, recipeRegistryAbi, 'getRecipe', recipeRegistryAbi, 'UnknownRecipe', [9n])
  await assert.rejects(read.recipe(s, m, 9n), (e: unknown) => e instanceof NexouraSdkError && e.code === 'RECIPE_NOT_FOUND')
  const broken = { ...s, call: async () => { throw new Error('ECONNREFUSED') } }
  await assert.rejects(read.allowance(broken, m, OWNER), (e: unknown) => e instanceof NexouraSdkError && e.code === 'UPSTREAM_RPC_UNAVAILABLE')
})
