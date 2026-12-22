// Build your own fund (SDK 0.4.0): the recipe identity rules against the shared forge vectors, generated symbols, the
// pick validation (catalog without stock tokens, shape, limits), the createRecipe intent checked field by field, the
// mined creation bound to the registry, the creator and every field (smart accounts included), the reuse check of an
// offered recipe id, and the minimum leg / maximum trade in verifyRouterBatch.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeAbiParameters, encodeEventTopics, getAddress, type Address, type Hex } from 'viem'
import { NexouraSdkError } from '../src/error-codes.js'
import { quoterV2Abi, portfolioRouterAbi, recipeRegistryAbi } from '../src/generated/abis.js'
import {
  catalogAssets,
  checkRecipeReuse,
  checkRecipeSymbol,
  CUSTOM_LIMITS,
  generateRecipeSymbol,
  GENERATED_SYMBOL,
  GENERATED_SYMBOL_ALPHABET,
  isGeneratedSymbol,
  minStableInFor,
  narrowLimits,
  recipeSymbolBrand,
  recipeSymbolPrefixOk,
  validateCustomRecipe,
  verifyRecipeCreated,
  type ReceiptLike,
  type RecipeCreatedExpect,
} from '../src/custom.js'
import { buildRouter, routerManifestFromDeployment, verifyRouterBatch, verifyRouterTx, type RouterIntent, type RouterManifest } from '../src/router.js'
import { addr } from './helpers.js'
import { stubClient } from './stub.js'

const WETH = addr('tWETH')
const WBTC = addr('tWBTC')
const LINK = addr('tLINK')
const TSLA = addr('tTSLA')
const USDG = addr('usdg')
const m: RouterManifest = routerManifestFromDeployment({
  chainId: 46630,
  stack: 'router',
  deployedAt: 1_790_000_000,
  startBlock: 1,
  contracts: { recipeRegistry: addr('registry'), portfolioRouter: addr('router'), chainlinkOracle: addr('oracle'), uniswapV3Adapter: addr('adapter') },
  uniswap: { quoterV2: addr('quoter') },
  stable: { address: USDG, symbol: 'USDG', decimals: 6 },
  assets: {
    tWETH: { address: WETH, symbol: 'tWETH', decimals: 18 },
    tWBTC: { address: WBTC, symbol: 'tWBTC', decimals: 8 },
    tLINK: { address: LINK, symbol: 'tLINK', decimals: 18 },
    tTSLA: { address: TSLA, symbol: 'tTSLA', decimals: 18, equity: true },
  },
})
const from = addr('user')
const now = 1_790_000_000n

const throwsCode = async (f: () => unknown, code: string, check?: (d: Record<string, unknown>) => boolean) => {
  await assert.rejects(
    async () => f(),
    (e: unknown) => {
      assert.ok(e instanceof NexouraSdkError, String(e))
      assert.equal(e.code, code, e.message)
      if (check) assert.ok(check((e.details ?? {}) as Record<string, unknown>), JSON.stringify(e.details))
      return true
    },
  )
}

// ------------------------------------------------------------------ identity

test('generated symbols: NXR-U + 7 from the random source, no 0, 1, 5 or 8; a bad source is refused', () => {
  assert.equal(GENERATED_SYMBOL_ALPHABET.length, 32)
  assert.ok(!/[0158]/.test(GENERATED_SYMBOL_ALPHABET))
  const seen = new Set<string>()
  for (let i = 0; i < 500; i++) {
    const s = generateRecipeSymbol()
    assert.match(s, GENERATED_SYMBOL)
    assert.ok(isGeneratedSymbol(s) && recipeSymbolPrefixOk(s) && !recipeSymbolBrand(s), s)
    assert.equal(checkRecipeSymbol(s).skeleton, s.replace('-', ''), 'no look-alike folding in a generated symbol')
    seen.add(s)
  }
  assert.equal(seen.size, 500, 'no repeats in 500 draws')
  // the source decides every character (byte & 31)
  assert.equal(
    generateRecipeSymbol(() => new Uint8Array([0, 1, 2, 25, 26, 31, 32])),
    'NXR-UABCZ29A',
  )
  for (const bad of [() => new Uint8Array(6), () => [1, 2, 3, 4, 5, 6, 7] as unknown as Uint8Array]) assert.throws(() => generateRecipeSymbol(bad), (e: unknown) => e instanceof NexouraSdkError && e.code === 'ARGS_INVALID')
  assert.equal(isGeneratedSymbol('NXR-UABCDEF0'), false)
  assert.equal(isGeneratedSymbol('NXR-UABCDEF'), false)
})

// ------------------------------------------------------------------ the pick

test('validateCustomRecipe: the catalog is the manifest without stock tokens; shape, identity and limits, every problem at once', () => {
  const catalog = catalogAssets(m)
  assert.deepEqual(catalog.map((x) => x.toLowerCase()).sort(), [WETH, WBTC, LINK].map((x) => x.toLowerCase()).sort(), 'tTSLA (equity) is never in the catalog')
  const ok = validateCustomRecipe({ assets: [WETH, WBTC], weightsBps: [6_000, 4_000], stableIn: 10_000_000n, symbol: 'NXR-MINE', name: 'Mine' }, { catalog })
  assert.deepEqual(ok.problems, [])
  assert.equal(ok.minStableIn, 2_500_000n, 'the 40 % leg needs 2.5 USDG for 1 USDG')
  assert.deepEqual(ok.legs.map((l) => l.stableIn), [6_000_000n, 4_000_000n])
  const codes = (p: Parameters<typeof validateCustomRecipe>[0]) => validateCustomRecipe(p, { catalog }).problems.map((x) => `${x.code}:${x.reason ?? x.field}`).sort()
  assert.deepEqual(codes({ assets: [TSLA], weightsBps: [10_000] }), ['ASSET_NOT_IN_CATALOG:assets[0]'])
  assert.deepEqual(codes({ assets: [WETH, WETH], weightsBps: [99, 9_901] }), ['RECIPE_SHAPE_INVALID:duplicate', 'RECIPE_SHAPE_INVALID:weight-low'])
  assert.deepEqual(codes({ assets: [WETH], weightsBps: [10_000], isPublic: true }), ['RECIPE_IDENTITY_INVALID:symbol-required'])
  assert.deepEqual(codes({ assets: [WETH], weightsBps: [10_000], isPublic: true, symbol: 'NXR-UABCDEFG' }), ['RECIPE_IDENTITY_INVALID:generated-public'])
  assert.deepEqual(codes({ assets: [WETH], weightsBps: [10_000], symbol: 'NXR-NXRA' }), ['SYMBOL_UNAVAILABLE:brand'])
  assert.deepEqual(codes({ assets: [WETH], weightsBps: [10_000], stableIn: 999_999n }), ['LEG_BELOW_MIN:stableIn'])
  assert.deepEqual(codes({ assets: [WETH], weightsBps: [10_000], stableIn: CUSTOM_LIMITS.maxTradeStable + 1n }), ['TRADE_ABOVE_MAX:stableIn'])
})

test('limits: a narrower value only tightens; minStableIn is the largest per-leg need', () => {
  const base = CUSTOM_LIMITS
  assert.deepEqual(narrowLimits(base, { minLegStable: 1n, maxTradeStable: base.maxTradeStable * 2n }), base)
  const t = narrowLimits(base, { minLegStable: 5_000_000n, maxTradeStable: 100_000_000n })
  assert.deepEqual([t.minLegStable, t.maxTradeStable], [5_000_000n, 100_000_000n])
  assert.equal(minStableInFor([10_000], 1_000_000n), 1_000_000n)
  assert.equal(minStableInFor([5_000, 5_000], 1_000_000n), 2_000_000n)
  assert.equal(minStableInFor([9_900, 100], 1_000_000n), 100_000_000n)
  assert.equal(minStableInFor([3_333, 3_333, 3_334], 1_000_000n), 3_000_301n, 'rounded up')
})

// ------------------------------------------------------------------ the createRecipe intent

const pick = { symbol: 'NXR-MINE', name: 'Mine', assets: [WETH, WBTC, LINK] as Address[], weightsBps: [5_000, 3_000, 2_000], isPublic: true }
const intentOf = (o: Partial<Extract<RouterIntent, { action: 'createRecipe' }>> = {}): RouterIntent => ({ action: 'createRecipe', ...pick, ...o })
const ctx = (expect: RouterIntent, o: Record<string, unknown> = {}) => ({ manifest: m, expectedFrom: from, expectedChainId: 46630, now, expect, ...o })

test('createRecipe intent: every field is checked; each one changed is refused (symbol, name, each asset, each weight, order, visibility, to, chain)', async () => {
  const tx = buildRouter.createRecipe(m, from, pick)
  assert.equal(getAddress(tx.to), getAddress(m.contracts.recipeRegistry))
  const ok = await verifyRouterBatch([tx], ctx(intentOf()))
  assert.equal(ok[0]!.action, 'createRecipe')
  const mutations: [string, Partial<Extract<RouterIntent, { action: 'createRecipe' }>>][] = [
    ['symbol', { symbol: 'NXR-MINF' }],
    ['name', { name: 'Mine2' }],
    ['assets[0]', { assets: [TSLA, WBTC, LINK] }],
    ['assets[1]', { assets: [WETH, TSLA, LINK] }],
    ['assets[2]', { assets: [WETH, WBTC, TSLA] }],
    ['weightsBps[0]', { weightsBps: [4_000, 3_000, 3_000] }],
    ['weightsBps[1]', { weightsBps: [5_000, 2_000, 3_000] }],
    ['weightsBps[2]', { weightsBps: [5_000, 3_500, 1_500] }],
    ['order', { assets: [WBTC, WETH, LINK], weightsBps: [3_000, 5_000, 2_000] }],
    ['isPublic', { isPublic: false }],
    ['generated', { symbol: { generated: true } }],
  ]
  for (const [what, o] of mutations) await throwsCode(() => verifyRouterTx(tx, ctx(intentOf(o))), 'TX_INTENT_MISMATCH', undefined).catch((e) => assert.fail(`${what}: ${e}`))
  // the call sent somewhere else, or on another chain
  await assert.rejects(verifyRouterTx({ ...tx, to: addr('look-alike-registry') }, ctx(intentOf())), (e: unknown) => e instanceof NexouraSdkError, 'to')
  await assert.rejects(verifyRouterTx({ ...tx, chainId: 1 }, ctx(intentOf())), (e: unknown) => e instanceof NexouraSdkError, 'chainId')
  await assert.rejects(verifyRouterTx({ ...tx, from: addr('other') }, ctx(intentOf())), (e: unknown) => e instanceof NexouraSdkError, 'from')
})

test('createRecipe: a generated symbol is accepted only as { generated: true } on a private recipe; stock tokens need allowEquity', async () => {
  const sym = generateRecipeSymbol()
  const priv = { ...pick, symbol: sym, isPublic: false }
  const tx = buildRouter.createRecipe(m, from, priv)
  await verifyRouterTx(tx, ctx(intentOf({ symbol: { generated: true }, isPublic: false })))
  await verifyRouterTx(tx, ctx(intentOf({ symbol: sym, isPublic: false })))
  // the builder refuses a generated symbol on a public recipe, and a non-generated symbol is not a generated one
  await throwsCode(() => buildRouter.createRecipe(m, from, { ...priv, isPublic: true }), 'RECIPE_IDENTITY_INVALID')
  await throwsCode(() => verifyRouterTx(buildRouter.createRecipe(m, from, { ...pick, isPublic: false }), ctx(intentOf({ symbol: { generated: true }, isPublic: false }))), 'TX_INTENT_MISMATCH')
  // stock tokens: refused by default, accepted with allowEquity
  const eq = { ...pick, assets: [TSLA] as Address[], weightsBps: [10_000] }
  await throwsCode(() => buildRouter.createRecipe(m, from, eq), 'ASSET_NOT_IN_CATALOG', (d) => d.reason === 'equity')
  const eqTx = buildRouter.createRecipe(m, from, eq, { allowEquity: true })
  await throwsCode(() => verifyRouterTx(eqTx, ctx(intentOf({ assets: [TSLA], weightsBps: [10_000] }))), 'ASSET_NOT_IN_CATALOG')
  await verifyRouterTx(eqTx, ctx(intentOf({ assets: [TSLA], weightsBps: [10_000] }), { allowEquity: true }))
  // an asset that is not in the manifest at all, even with allowEquity
  await throwsCode(() => buildRouter.createRecipe(m, from, { ...pick, assets: [addr('unknown')], weightsBps: [10_000] }, { allowEquity: true }), 'ASSET_NOT_IN_CATALOG')
})

// ------------------------------------------------------------------ the mined creation

const created = (o: Partial<{ emitter: Address; recipeId: bigint; seriesId: bigint; version: number; creator: Address } & RecipeCreatedExpect> = {}) => {
  const f = { emitter: m.contracts.recipeRegistry, recipeId: 7n, seriesId: 7n, version: 1, creator: from, ...pick, ...o }
  const topics = encodeEventTopics({ abi: recipeRegistryAbi, eventName: 'RecipeCreated', args: { recipeId: f.recipeId, seriesId: f.seriesId, creator: f.creator } } as never) as Hex[]
  const data = encodeAbiParameters(
    [{ type: 'uint32' }, { type: 'string' }, { type: 'string' }, { type: 'address[]' }, { type: 'uint16[]' }, { type: 'bool' }],
    [f.version, f.symbol, f.name, [...f.assets], [...f.weightsBps], f.isPublic],
  )
  return { address: f.emitter, topics, data }
}
const receipt = (logs: ReceiptLike['logs'], o: Partial<ReceiptLike> = {}): ReceiptLike & { from: Address; to: Address } => ({ status: 'success', blockNumber: 900n, logs, from, to: m.contracts.recipeRegistry, ...o })
const registryChain = (chainId = 46630, o: Partial<{ creator: Address; symbol: string; delisted: boolean; canUse: boolean; assets: Address[]; weightsBps: number[] }> = {}) =>
  stubClient({ chainId, block: 950n })
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'getRecipe', ([id]) => ({
      recipeId: id,
      seriesId: id,
      version: 1,
      creator: o.creator ?? from,
      isPublic: pick.isPublic,
      delisted: o.delisted ?? false,
      symbol: o.symbol ?? pick.symbol,
      name: pick.name,
      assets: o.assets ?? pick.assets,
      weightsBps: o.weightsBps ?? pick.weightsBps,
    }))
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'canUse', () => o.canUse ?? true)

const expect: RecipeCreatedExpect = { symbol: pick.symbol, name: pick.name, assets: pick.assets, weightsBps: pick.weightsBps, isPublic: pick.isPublic }
const vctx = (o: Record<string, unknown> = {}) => ({ manifest: m, expectedFrom: from, expect, client: registryChain(), ...o })
const otherLog = { address: m.contracts.recipeRegistry, topics: [('0x' + 'ab'.repeat(32)) as Hex], data: '0x' as Hex }

test('verifyRecipeCreated: the id from exactly one RecipeCreated of the manifest registry, by the creator, with every field', async () => {
  const r = await verifyRecipeCreated(receipt([otherLog, created()]), vctx())
  assert.deepEqual(r, { recipeId: 7n, seriesId: 7n, blockNumber: 900n })
  // a smart account (Safe, ERC-4337, EIP-7702): the receipt's from and to are a bundler and an entry point
  const aa = await verifyRecipeCreated(receipt([created()], { from: addr('bundler'), to: addr('entry-point') } as never), vctx())
  assert.equal(aa.recipeId, 7n)
  const bad = async (rc: ReceiptLike, field: string) =>
    throwsCode(() => verifyRecipeCreated(rc, vctx()), 'RECIPE_CREATION_NOT_VERIFIED', (d) => d.field === field)
  await bad(receipt([created()], { status: 'reverted' }), 'status')
  await bad(receipt([created({ emitter: addr('look-alike-registry') })]), 'logs')
  await bad(receipt([]), 'logs')
  await bad(receipt([created(), created({ recipeId: 8n, seriesId: 8n })]), 'logs')
  await bad(receipt([created({ creator: addr('someone') })]), 'creator')
  await bad(receipt([created({ version: 2 })]), 'version')
  await bad(receipt([created({ symbol: 'NXR-MINF' })]), 'symbol')
  await bad(receipt([created({ name: 'Mine2' })]), 'name')
  await bad(receipt([created({ assets: [WBTC, WETH, LINK] })]), 'assets')
  await bad(receipt([created({ weightsBps: [5_000, 2_000, 3_000] })]), 'weightsBps')
  await bad(receipt([created({ isPublic: false })]), 'isPublic')
})

test('verifyRecipeCreated: the client is required (a registry at the same address on another chain must not pass)', async () => {
  for (const client of [undefined, null, {}])
    await throwsCode(() => verifyRecipeCreated(receipt([created()]), { manifest: m, expectedFrom: from, expect, client } as never), 'VERIFY_NEEDS_CLIENT')
  // a local chain (31337) with the registry at the same address: refused by the chain check
  await throwsCode(() => verifyRecipeCreated(receipt([created()]), vctx({ client: registryChain(31337) })), 'TX_CHAIN_MISMATCH')
})

test('verifyRecipeCreated with a client: the chain must be the manifest chain, and the registry agrees at the receipt block', async () => {
  const c = registryChain()
  assert.equal((await verifyRecipeCreated(receipt([created()]), vctx({ client: c }))).recipeId, 7n)
  assert.equal(c.calls.at(-1)?.blockNumber, 900n, 'read at the receipt block')
  await throwsCode(() => verifyRecipeCreated(receipt([created()]), vctx({ client: registryChain(1) })), 'TX_CHAIN_MISMATCH')
  await throwsCode(() => verifyRecipeCreated(receipt([created()]), vctx({ client: registryChain(46630, { symbol: 'NXR-OTHER' }) })), 'RECIPE_CREATION_NOT_VERIFIED', (d) => d.field === 'chain')
})

test('checkRecipeReuse: an offered id is used only if it is the user\'s own recipe with the same pairs, listed and usable', async () => {
  const want = { from, assets: [LINK, WETH, WBTC] as Address[], weightsBps: [2_000, 5_000, 3_000] }
  assert.equal(await checkRecipeReuse(registryChain(), m, 7n, want), 7n, 'pairs in any order')
  const no = (c: ReturnType<typeof registryChain>, reason: string, w = want) => throwsCode(() => checkRecipeReuse(c, m, 7n, w), 'RECIPE_NOT_USABLE', (d) => d.reason === reason)
  await no(registryChain(46630, { creator: addr('someone') }), 'creator')
  await no(registryChain(), 'shape', { ...want, weightsBps: [3_000, 5_000, 2_000] })
  await no(registryChain(), 'shape', { ...want, assets: [WETH, WBTC], weightsBps: [5_000, 3_000] })
  await no(registryChain(46630, { delisted: true }), 'delisted')
  await no(registryChain(46630, { canUse: false }), 'can-use')
  await throwsCode(() => checkRecipeReuse(registryChain(1), m, 7n, want), 'TX_CHAIN_MISMATCH')
  await throwsCode(() => checkRecipeReuse(registryChain(), m, 0n, want), 'ARGS_INVALID')
})

// ------------------------------------------------------------------ limits in verifyRouterBatch

const ADAPTER = m.adapters[0]!.address
const leg = (tokenIn: Address, tokenOut: Address, amountIn: bigint, fairOut: bigint) => ({ tokenIn, tokenOut, amountIn, fairOut, floorOut: (fairOut * 99n) / 100n, adapter: ADAPTER, path: '0x02' as Hex, status: 0 })
function mintChain(assets: Address[]) {
  return stubClient({ chainId: 46630, block: 500n })
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'canUse', () => true)
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'creationAndMintPaused', () => false)
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'recipeAssets', () => [[WETH, WBTC], [5_000, 5_000]])
    .on(m.contracts.portfolioRouter, portfolioRouterAbi, 'previewMint', ([, amt]) => assets.map((a) => leg(USDG, a, (amt as bigint) / BigInt(assets.length), ((amt as bigint) / BigInt(assets.length)) * 2n)))
    .on(m.contracts.portfolioRouter, portfolioRouterAbi, 'previewSell', ([a, amt]) => ({ ...leg(a as Address, USDG, amt as bigint, amt as bigint), path: '0x11' as Hex }))
    .on(WETH, [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }], 'balanceOf', () => 10n ** 20n)
    .on(m.adapters[0]!.quoter, quoterV2Abi, 'quoteExactInput', ([, amt]) => [(amt as bigint) * 2n, [], [], 0n])
}

test('verifyRouterBatch limits: a mint leg under the minimum, a mint above the maximum, a stock leg, a sell under the minimum', async () => {
  const mint = (stableIn: bigint, assets = [WETH, WBTC]) => buildRouter.mint(m, from, { recipeId: 7n, stableIn, minOuts: assets.map(() => ((stableIn / BigInt(assets.length)) * 2n * 99n) / 100n), deadline: now + 600n })
  const mctx = (stableIn: bigint, assets: Address[], o: Record<string, unknown> = {}) => ({ ...ctx({ action: 'mint', recipeId: 7n, stableIn }), client: mintChain(assets), blockNumber: 500n, ...o })
  const lim = { minLegStable: CUSTOM_LIMITS.minLegStable, maxTradeStable: CUSTOM_LIMITS.maxTradeStable }
  // 1.5 USDG over two legs: 0.75 USDG each
  await throwsCode(() => verifyRouterTx(mint(1_500_000n), mctx(1_500_000n, [WETH, WBTC], lim)), 'LEG_BELOW_MIN')
  await throwsCode(() => verifyRouterTx(mint(lim.maxTradeStable + 2n), mctx(lim.maxTradeStable + 2n, [WETH, WBTC], lim)), 'TRADE_ABOVE_MAX')
  await throwsCode(() => verifyRouterTx(mint(4_000_000n, [WETH, TSLA]), mctx(4_000_000n, [WETH, TSLA], lim)), 'EQUITY_NOT_ALLOWED', (d) => d.reason === 'equity')
  // with allowEquity (a partner that offers stock tokens) the same mint passes
  assert.equal((await verifyRouterTx(mint(4_000_000n, [WETH, TSLA]), mctx(4_000_000n, [WETH, TSLA], { ...lim, allowEquity: true }))).action, 'mint')
  // exactly 1 USDG per leg passes the limits
  const ok = await verifyRouterTx(mint(2_000_000n), mctx(2_000_000n, [WETH, WBTC], lim))
  assert.equal(ok.action, 'mint')
  // an exit is never refused for size: a redeem of a dust leg passes with a LEG_BELOW_MIN warning
  const rd = buildRouter.redeem(m, from, { recipeId: 7n, assets: [WETH], amounts: [999_999n], minOuts: [1_979_999n], deadline: now + 600n })
  const exit = await verifyRouterTx(rd, { ...ctx({ action: 'redeem', assets: [WETH], amounts: [999_999n] }), client: mintChain([WETH]), blockNumber: 500n, ...lim })
  assert.equal(exit.action, 'redeem')
  assert.deepEqual(exit.warnings.map((w) => [w.code, w.details.reason, w.details.index]), [['LEG_BELOW_MIN', 'below-min-leg', 0]])
  // without minLegStable, or above it, no warning
  assert.deepEqual((await verifyRouterTx(rd, { ...ctx({ action: 'redeem', assets: [WETH], amounts: [999_999n] }), client: mintChain([WETH]), blockNumber: 500n })).warnings, [])
  // a sells-only switch of a dust leg: allowed with the same warning
  const sw = buildRouter.rebalance(m, from, { fromRecipeId: 7n, toRecipeId: 7n, sells: [{ asset: WETH, amount: 999_999n, minOut: 1_979_999n }], buys: [], deadline: now + 600n })
  const swv = await verifyRouterTx(sw, { ...ctx({ action: 'rebalance', fromRecipeId: 7n, toRecipeId: 7n, sells: [WETH], buys: [], sellAmounts: [999_999n] }), client: mintChain([WETH]), blockNumber: 500n, ...lim })
  assert.deepEqual(swv.warnings.map((w) => [w.code, w.details.side]), [['LEG_BELOW_MIN', 'sells']])
  const big = buildRouter.redeem(m, from, { recipeId: 7n, assets: [WETH], amounts: [1_000_000n], minOuts: [1_980_000n], deadline: now + 600n })
  assert.deepEqual((await verifyRouterTx(big, { ...ctx({ action: 'redeem', assets: [WETH], amounts: [1_000_000n] }), client: mintChain([WETH]), blockNumber: 500n, ...lim })).warnings, [])
})
