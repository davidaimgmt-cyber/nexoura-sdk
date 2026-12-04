// every builder's calldata equals forge's abi.encodeCall byte for byte (the forge vectors
// sdk-calldata.json, written by the contracts' SdkVectors test). Also the timelock keys and predictPortfolio against the contracts, and
// the builders' local refusals.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAddress, maxUint256, type Address, type Hex } from 'viem'
import { ALLOWLIST } from '../src/allowlist.js'
import { build, gasFloor, predictPortfolio, randomSalt } from '../src/build.js'
import { NexouraSdkError } from '../src/error-codes.js'
import { adapterKey, APPLY_WINDOW_SECONDS, equityKey, feedKey, KEY_CREATION_OPEN, KEY_FEE_RECIPIENT, KEY_FEES, KEY_MAX_LEG_SLIPPAGE, routeKey } from '../src/keys.js'
import type { Action, TxRequest } from '../src/types.js'
import { addr, loadJson, testManifest, vectorsPath } from './helpers.js'

interface Vector { action: Action; signature: string; to: Address; args: Record<string, any>; data: Hex } // eslint-disable-line @typescript-eslint/no-explicit-any
interface Vectors {
  schema: string
  manifest: { usdg: Address; portfolioEngine: Address; recipeRegistry: Address; chainlinkOracle: Address; portfolioImplementation: Address }
  vectors: Vector[]
  keys: { perAddress: { address: Address; feedKey: Hex; routeKey: Hex; equityKey: Hex; adapterKey: Hex }[]; KEY_MAX_LEG_SLIPPAGE: Hex; KEY_FEES: Hex; KEY_FEE_RECIPIENT: Hex; KEY_CREATION_OPEN: Hex; engineApplyWindow: string; registryApplyWindow: string }
  predict: { engine: Address; implementation: Address; cases: { owner: Address; salt: Hex; portfolio: Address }[] }
}

const V = loadJson<Vectors>(vectorsPath('sdk-calldata.json'))
const m = testManifest({
  usdg: { address: V.manifest.usdg, symbol: 'USDG', decimals: 6 },
  contracts: {
    recipeRegistry: V.manifest.recipeRegistry,
    portfolioEngine: V.manifest.portfolioEngine,
    chainlinkOracle: V.manifest.chainlinkOracle,
    portfolioImplementation: V.manifest.portfolioImplementation,
  },
})
const from = addr('user')
const B = (x: string) => BigInt(x)
const legs = (xs: { asset: Address; amountIn: string; minOut: string }[]) => xs.map((l) => ({ asset: l.asset, amountIn: B(l.amountIn), minOut: B(l.minOut) }))

function buildVector(v: Vector): TxRequest {
  const a = v.args
  switch (v.action) {
    case 'approve':
      return build.approve(m, from, B(a.amount))
    case 'createPortfolio':
      return build.createPortfolio(m, from, { recipeId: B(a.recipeId), salt: a.salt })
    case 'createPortfolioAndMint':
      return build.createPortfolioAndMint(m, from, { recipeId: B(a.recipeId), salt: a.salt, stableIn: B(a.stableIn), minOuts: a.minOuts.map(B), deadline: B(a.deadline) })
    case 'mint':
      return build.mint(m, from, { portfolio: a.portfolio, stableIn: B(a.stableIn), minOuts: a.minOuts.map(B), deadline: B(a.deadline) })
    case 'redeem':
      return build.redeem(m, from, { portfolio: a.portfolio, minOuts: a.minOuts.map(B), deadline: B(a.deadline) })
    case 'withdraw':
      return build.withdraw(m, from, { portfolio: a.portfolio, token: a.token, amount: B(a.amount) })
    case 'withdrawBatch':
      return build.withdrawBatch(m, from, { portfolio: a.portfolio, tokens: a.tokens })
    case 'rebalance':
      return build.rebalance(m, from, { portfolio: a.portfolio, targetRecipeId: B(a.targetRecipeId), sells: legs(a.sells), buys: legs(a.buys), deadline: B(a.deadline) })
    case 'createRecipe':
      return build.createRecipe(m, from, { symbol: a.symbol, name: a.name, assets: a.assets, weightsBps: a.weightsBps.map(Number), isPublic: a.isPublic })
    case 'publishVersion':
      return build.publishVersion(m, from, { seriesId: B(a.seriesId), assets: a.assets, weightsBps: a.weightsBps.map(Number) })
    case 'setVisibility':
      return build.setVisibility(m, from, { seriesId: B(a.seriesId), isPublic: a.isPublic })
  }
}

test('every builder equals forge abi.encodeCall byte for byte (33 vectors over the 11 selectors)', () => {
  assert.equal(V.schema, 'nexoura.sdk-calldata/1')
  assert.deepEqual(new Set(V.vectors.map((v) => v.action)), new Set(ALLOWLIST.map((e) => e.action)))
  for (const v of V.vectors) {
    const tx = buildVector(v)
    const label = `${v.action} ${v.data.slice(0, 18)}`
    assert.equal(tx.data, v.data.toLowerCase(), label)
    assert.equal(tx.to, getAddress(v.to), label)
    assert.equal(tx.value, 0n, label)
    assert.equal(tx.chainId, m.chainId)
    assert.equal(ALLOWLIST.find((e) => e.action === v.action)?.signature, v.signature)
  }
  assert.equal(V.vectors.length, 33)
})

test('timelock keys and apply windows equal the contracts (forge vectors)', () => {
  for (const k of V.keys.perAddress) {
    assert.equal(feedKey(k.address), k.feedKey)
    assert.equal(routeKey(k.address), k.routeKey)
    assert.equal(equityKey(k.address), k.equityKey)
    assert.equal(adapterKey(k.address), k.adapterKey)
  }
  assert.equal(KEY_MAX_LEG_SLIPPAGE, V.keys.KEY_MAX_LEG_SLIPPAGE)
  assert.equal(KEY_FEES, V.keys.KEY_FEES)
  assert.equal(KEY_FEE_RECIPIENT, V.keys.KEY_FEE_RECIPIENT)
  assert.equal(KEY_CREATION_OPEN, V.keys.KEY_CREATION_OPEN)
  assert.equal(APPLY_WINDOW_SECONDS, B(V.keys.engineApplyWindow))
  assert.equal(APPLY_WINDOW_SECONDS, B(V.keys.registryApplyWindow))
})

test('predictPortfolio equals engine.predictPortfolio for the 16 forge pairs', () => {
  const pm = { contracts: { ...m.contracts, portfolioEngine: V.predict.engine, portfolioImplementation: V.predict.implementation } }
  assert.equal(V.predict.cases.length, 16)
  for (const c of V.predict.cases) assert.equal(predictPortfolio(pm, c.owner, c.salt), getAddress(c.portfolio))
})

const code = (fn: () => unknown): string => {
  try {
    fn()
  } catch (e) {
    if (e instanceof NexouraSdkError) return e.code
    throw e
  }
  return 'none'
}

test('builders refuse what the contracts would refuse (or what is never safe) before encoding', () => {
  const p = addr('portfolio')
  const t = (i: number) => addr(`token${i}`)
  const leg = { asset: t(1), amountIn: 1n, minOut: 1n }
  assert.equal(code(() => build.approve(m, from, maxUint256)), 'APPROVAL_NOT_EXACT')
  assert.equal(code(() => build.approve(m, from, 0n)), 'ARGS_INVALID')
  assert.equal(code(() => build.createPortfolio(m, from, { recipeId: 0n, salt: `0x${'00'.repeat(32)}` })), 'ARGS_INVALID')
  assert.equal(code(() => build.createPortfolio(m, from, { recipeId: 1n, salt: '0x1234' })), 'ARGS_INVALID')
  assert.equal(code(() => build.mint(m, from, { portfolio: p, stableIn: 1n, minOuts: [1n, 0n], deadline: 1n })), 'MIN_OUT_TOO_LOW')
  assert.equal(code(() => build.mint(m, from, { portfolio: p, stableIn: 0n, minOuts: [1n], deadline: 1n })), 'ARGS_INVALID')
  assert.equal(code(() => build.createPortfolioAndMint(m, from, { recipeId: 1n, salt: `0x${'00'.repeat(32)}`, stableIn: 5n, minOuts: Array(11).fill(1n), deadline: 1n })), 'ARGS_INVALID')
  assert.equal(code(() => build.rebalance(m, from, { portfolio: p, targetRecipeId: 1n, sells: [{ ...leg, minOut: 0n }], buys: [], deadline: 1n })), 'MIN_OUT_TOO_LOW')
  assert.equal(code(() => build.rebalance(m, from, { portfolio: p, targetRecipeId: 1n, sells: [{ ...leg, amountIn: 0n }], buys: [], deadline: 1n })), 'ARGS_INVALID')
  assert.equal(code(() => build.rebalance(m, from, { portfolio: p, targetRecipeId: 1n, sells: [{ ...leg, asset: m.usdg.address }], buys: [], deadline: 1n })), 'ARGS_INVALID')
  assert.equal(code(() => build.rebalance(m, from, { portfolio: p, targetRecipeId: 1n, sells: [], buys: Array(33).fill(leg), deadline: 1n })), 'ARGS_INVALID')
  assert.equal(code(() => build.withdraw(m, from, { portfolio: p, token: t(1), amount: 0n })), 'ARGS_INVALID')
  assert.equal(code(() => build.withdrawBatch(m, from, { portfolio: p, tokens: [] })), 'ARGS_INVALID')
  assert.equal(code(() => build.withdrawBatch(m, from, { portfolio: p, tokens: [t(1), t(1)] })), 'ARGS_INVALID')
  assert.equal(code(() => build.withdrawBatch(m, from, { portfolio: p, tokens: Array.from({ length: 33 }, (_, i) => t(i)) })), 'ARGS_INVALID')
  assert.equal(code(() => build.redeem(m, from, { portfolio: '0x0000000000000000000000000000000000000000', minOuts: [0n], deadline: 1n })), 'ARGS_INVALID')
  const r = (o: Partial<{ symbol: string; name: string; assets: Address[]; weightsBps: number[] }>) =>
    code(() => build.createRecipe(m, from, { symbol: 'NXR-AB', name: 'Ab', assets: [t(1), t(2)], weightsBps: [5000, 5000], isPublic: true, ...o }))
  assert.equal(r({}), 'none')
  for (const symbol of ['NXR-A', 'NXR-ABCDEFGHI', 'nxr-ab', 'NXR-A-B', 'XYZ-AB', 'NXR-ab']) assert.equal(r({ symbol }), 'ARGS_INVALID', symbol)
  for (const name of ['', ' Ab', 'Ab ', 'A  b', 'A_b', 'x'.repeat(33)]) assert.equal(r({ name }), 'ARGS_INVALID', JSON.stringify(name))
  assert.equal(r({ weightsBps: [5000, 4999] }), 'ARGS_INVALID')
  assert.equal(r({ weightsBps: [9950, 50] }), 'ARGS_INVALID')
  assert.equal(r({ assets: [t(1), t(1)] }), 'ARGS_INVALID')
  assert.equal(r({ assets: [t(1), m.usdg.address] }), 'ARGS_INVALID')
  assert.equal(r({ assets: Array.from({ length: 11 }, (_, i) => t(i)), weightsBps: [...Array(10).fill(909), 910] }), 'ARGS_INVALID')
  assert.equal(code(() => build.publishVersion(m, from, { seriesId: 0n, assets: [t(1)], weightsBps: [10_000] })), 'ARGS_INVALID')
  assert.equal(code(() => build.setVisibility(m, from, { seriesId: 0n, isPublic: true })), 'ARGS_INVALID')
})

test('gas floors (P2) and random salts', () => {
  const p = addr('portfolio')
  const redeem = build.redeem(m, from, { portfolio: p, minOuts: [5n, 0n, 7n], deadline: 1n })
  assert.equal(gasFloor('redeem', redeem.args), 2n * 1_030_000n + 300_000n)
  const wb = build.withdrawBatch(m, from, { portfolio: p, tokens: Array.from({ length: 25 }, (_, i) => addr(`t${i}`)) })
  assert.equal(gasFloor('withdrawBatch', wb.args), 25n * 430_000n + 300_000n)
  assert.equal(gasFloor('withdraw', build.withdraw(m, from, { portfolio: p, token: addr('t'), amount: 1n }).args), null)
  const s1 = randomSalt()
  assert.match(s1, /^0x[0-9a-f]{64}$/)
  assert.notEqual(randomSalt(), s1)
  assert.match(randomSalt('0xdeadbeef'), /^0xdeadbeef[0-9a-f]{56}$/)
})
