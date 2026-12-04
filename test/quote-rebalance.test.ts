// quoteRebalance over a stub chain (the anvil e2e runs it on a real deployment): a switch sells the off-target holding in
// full and bounds the buys by the sells' minimums plus held USDG; under the gate held USDG is excluded; switching into
// an unusable recipe is refused; a leg the pool would fill under the oracle floor is dropped and reported.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { zeroAddress, type Address } from 'viem'
import { NexouraSdkError } from '../src/error-codes.js'
import { erc20Abi, portfolioAbi, portfolioEngineAbi, quoterV2Abi, recipeRegistryAbi } from '../src/generated/abis.js'
import { quoteRebalance } from '../src/rebalance.js'
import { addr, testManifest } from './helpers.js'
import { stubClient } from './stub.js'

const m = testManifest()
const P = addr('portfolio')
const OWNER = addr('owner')
const [TSLA, NVDA, WETH, USDG] = [addr('tsla'), addr('nvda'), addr('weth'), m.usdg.address]
const U = 1_000_000n

/** fair value 1 USDG per 1e12 wei for every asset (so a balance of N * 1e12 is worth N USDG units) */
function chainFor(o: { usable?: boolean; paused?: boolean; badSellPath?: boolean; current?: bigint } = {}) {
  const s = stubClient({ chainId: 31337, block: 900n })
  const e = m.contracts.portfolioEngine
  const r = m.contracts.recipeRegistry
  const bal: Record<string, bigint> = { [TSLA]: 300n * U * 10n ** 12n, [WETH]: 500n * U * 10n ** 12n, [NVDA]: 0n, [USDG]: 200n * U }
  const leg = (tokenIn: Address, tokenOut: Address, amountIn: bigint, fairOut: bigint, path: `0x${string}`) => ({
    tokenIn, tokenOut, amountIn, fairOut, floorOut: (fairOut * 99n) / 100n, adapter: m.adapters[0].address, path, status: 0,
  })
  s.on(e, portfolioEngineAbi, 'portfolioOf', ([p]) => ((p as Address) === P ? [OWNER, 1n] : [zeroAddress, 0n]))
    .on(P, portfolioAbi, 'recipeId', () => o.current ?? 1n)
    .on(P, portfolioAbi, 'holdings', () => [[TSLA, WETH, USDG], [bal[TSLA], bal[WETH], bal[USDG]]])
    .on(r, recipeRegistryAbi, 'recipeAssets', () => [[TSLA, NVDA], [5000, 5000]])
    .on(r, recipeRegistryAbi, 'canUse', () => o.usable ?? true)
    .on(r, recipeRegistryAbi, 'creationAndMintPaused', () => o.paused ?? false)
    .on(r, recipeRegistryAbi, 'swapsPaused', () => false)
    .on(r, recipeRegistryAbi, 'creationOpen', () => true)
    .on(r, recipeRegistryAbi, 'feeConfig', () => [addr('treasury'), 10, 10])
    .on(e, portfolioEngineAbi, 'maxLegSlippageBps', () => 100)
    .on(e, portfolioEngineAbi, 'inUniverse', () => true)
    .on(e, portfolioEngineAbi, 'assetStatus', () => [0, 10n ** 18n, 1n])
    .on(e, portfolioEngineAbi, 'previewSell', ([a, amt]) => leg(a as Address, USDG, amt as bigint, (amt as bigint) / 10n ** 12n, a === WETH && o.badSellPath ? '0xbad0' : '0x5e11'))
    .on(e, portfolioEngineAbi, 'previewBuy', ([a, amt]) => leg(USDG, a as Address, amt as bigint, (amt as bigint) * 10n ** 12n, '0xb000'))
    .on(m.adapters[0].quoter, quoterV2Abi, 'quoteExactInput', ([path, amt]) => {
      const a = amt as bigint
      // sells: the fair value; a bad pool fills 5% under it (below the 1% floor); buys: the fair amount
      const q = path === '0xbad0' ? (a / 10n ** 12n) * 95n / 100n : path === '0x5e11' ? a / 10n ** 12n : a * 10n ** 12n
      return [q, [], [], 0n]
    })
  for (const t of [TSLA, NVDA, WETH, USDG]) s.on(t, erc20Abi, 'balanceOf', () => bal[t])
  return s
}

test('a switch: the off-target holding is sold in full, buys are bounded by sell mins plus held USDG, one pinned block', async () => {
  const s = chainFor({ current: 2n })
  const q = await quoteRebalance(s, m, { portfolio: P, owner: OWNER, targetRecipeId: 1n })
  assert.equal(q.blockNumber, 900n)
  assert.ok(s.calls.every((c) => c.blockNumber === 900n || c.blockNumber === undefined))
  assert.equal(q.gateApplies, false)
  assert.equal(q.heldUsdg, 200n * U)
  // V = 300 + 500 + 200 = 1000 USDG -> 500 each: TSLA buys 200, NVDA 500; WETH (off target) sold in full
  assert.deepEqual(q.sells.map((x) => [x.asset, x.amountIn]), [[WETH, 500n * U * 10n ** 12n]])
  const sellMin = q.sells[0].minOut
  assert.equal(sellMin, (500n * U * 9950n) / 10_000n)
  assert.equal(q.budget, sellMin + 200n * U)
  const spend = q.buys.reduce((a, b) => a + b.amountIn, 0n)
  assert.ok(spend <= q.budget)
  assert.deepEqual(q.buys.map((b) => b.asset).sort(), [NVDA, TSLA].sort())
  assert.ok(q.buys.every((b) => b.minOut > 0n))
  assert.deepEqual(q.skipped, [])
})

test('under the gate held USDG is excluded from the value and the budget; switching into an unusable recipe is refused', async () => {
  const q = await quoteRebalance(chainFor({ paused: true }), m, { portfolio: P, owner: OWNER, targetRecipeId: 1n })
  assert.equal(q.gateApplies, true)
  assert.equal(q.budget, q.sells.reduce((a, b) => a + b.minOut, 0n), 'no held USDG')
  assert.ok(q.buys.reduce((a, b) => a + b.amountIn, 0n) <= q.budget)
  await assert.rejects(quoteRebalance(chainFor({ usable: false, current: 2n }), m, { portfolio: P, owner: OWNER, targetRecipeId: 1n }), (e: unknown) => e instanceof NexouraSdkError && e.code === 'RECIPE_NOT_USABLE')
  // staying in an unusable (delisted) recipe: allowed, the gate applies
  assert.equal((await quoteRebalance(chainFor({ usable: false }), m, { portfolio: P, owner: OWNER, targetRecipeId: 1n })).gateApplies, true)
  await assert.rejects(quoteRebalance(chainFor(), m, { portfolio: addr('nope'), owner: OWNER, targetRecipeId: 1n }), (e: unknown) => e instanceof NexouraSdkError && e.code === 'PORTFOLIO_NOT_FOUND')
  await assert.rejects(quoteRebalance(chainFor(), m, { portfolio: P, owner: addr('someone'), targetRecipeId: 1n }), (e: unknown) => e instanceof NexouraSdkError && e.code === 'NOT_PORTFOLIO_OWNER')
})

test('a sell the pool would fill under the oracle floor is dropped and reported; the buys shrink to what is left', async () => {
  const q = await quoteRebalance(chainFor({ badSellPath: true, current: 2n }), m, { portfolio: P, owner: OWNER, targetRecipeId: 1n, blockNumber: 901n })
  assert.equal(q.blockNumber, 901n)
  assert.deepEqual(q.sells, [])
  assert.deepEqual(q.skipped, [{ asset: WETH, code: 'LEG_OUTSIDE_ORACLE_BOUND', reason: 'quote' }])
  assert.equal(q.budget, 200n * U, 'held USDG only')
  assert.ok(q.buys.reduce((a, b) => a + b.amountIn, 0n) <= 200n * U)
})
