// SDK 0.3.0 (feature portfolio-router): the router stack's calldata equals forge's abi.encodeCall byte for
// byte (router-calldata.json), decodes canonically, and the batch verifier accepts exactly approve(router, pull) per
// pulled token followed by the router call; the engine stack's create and mint selectors are refused
// (LEGACY_STACK_EXIT_ONLY) on the router path and, with legacyExitOnly, on the engine path.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeErrorResult, encodeFunctionData, encodeFunctionResult, getAddress, maxUint256, parseAbi, stringToHex, type Address, type Hex } from 'viem'
import { chainlinkOracleAbi, erc20Abi, portfolioRouterAbi, quoterV2Abi, recipeRegistryAbi, uniswapV3AdapterAbi } from '../src/generated/abis.js'
import { BUNDLED_ROUTER_MANIFESTS } from '../src/generated/manifests.js'
import { build } from '../src/build.js'
import { multicall3Abi } from '../src/call.js'
import { NexouraSdkError } from '../src/error-codes.js'
import {
  assertRouterManifestOnChain,
  buildRouter,
  decodeRouterTx,
  encodeRouterCall,
  routerBatch,
  routerManifestFromDeployment,
  routerManifestHash,
  routerPulls,
  routerRead,
  validateRouterManifest,
  verifyRouterBatch,
  verifyRouterTx,
  type RouterIntent,
  type RouterAction,
  type RouterArgs,
  type RouterManifest,
} from '../src/router.js'
import { verifyTx } from '../src/verify.js'
import { addr, loadJson, testManifest, vectorsPath } from './helpers.js'
import { Revert, stubClient, type Stub } from './stub.js'

interface Vector { action: RouterAction; signature: string; to: Address; args: Record<string, any>; data: Hex } // eslint-disable-line @typescript-eslint/no-explicit-any
const V = loadJson<{ schema: string; manifest: { usdg: Address; portfolioRouter: Address; recipeRegistry: Address; chainlinkOracle: Address }; vectors: Vector[]; keys: Record<string, string> }>(vectorsPath('router-calldata.json'))
const B = (x: string) => BigInt(x)

const throwsCode = async (f: () => unknown, code: string, reason?: string) => {
  await assert.rejects(async () => f(), (e: unknown) => {
    assert.ok(e instanceof NexouraSdkError, String(e))
    assert.equal(e.code, code, e.message)
    if (reason) assert.equal(e.details?.reason, reason, e.message)
    return true
  })
}

const TSLA = addr('tTSLA')
const WETH = addr('tWETH')
const dep = {
  chainId: 46630,
  stack: 'router',
  deployedAt: 1_790_000_000,
  startBlock: 1,
  contracts: { recipeRegistry: V.manifest.recipeRegistry, portfolioRouter: V.manifest.portfolioRouter, chainlinkOracle: V.manifest.chainlinkOracle, uniswapV3Adapter: addr('adapter') },
  uniswap: { quoterV2: addr('quoter') },
  stable: { address: V.manifest.usdg, symbol: 'USDG', decimals: 6 },
  assets: { tTSLA: { address: TSLA, symbol: 'tTSLA', decimals: 18, equity: true }, tWETH: { address: WETH, symbol: 'tWETH', decimals: 18 } },
}
const m: RouterManifest = routerManifestFromDeployment(dep)
const from = addr('user')
const now = 1_790_000_000n
const ctx = (expect: Parameters<typeof verifyRouterBatch>[1]['expect']) => ({ manifest: m, expectedFrom: from, expectedChainId: 46630, now, expect })

test('every router vector equals the SDK encoding and decodes back canonically', () => {
  assert.equal(V.schema, 'nexoura.router-calldata/1')
  assert.equal(V.vectors.length, 12)
  for (const v of V.vectors) {
    const a = v.args
    let args: RouterArgs[RouterAction]
    if (v.action === 'approve') args = { token: a.token, spender: a.spender, amount: B(a.amount) }
    else if (v.action === 'mint') args = { recipeId: B(a.recipeId), stableIn: B(a.stableIn), minOuts: a.minOuts.map(B), deadline: B(a.deadline) }
    else if (v.action === 'rebalance') {
      const legs = (xs: { asset: Address; amount: string; minOut: string }[]) => xs.map((l) => ({ asset: l.asset, amount: B(l.amount), minOut: B(l.minOut) }))
      args = { fromRecipeId: B(a.fromRecipeId), toRecipeId: B(a.toRecipeId), sells: legs(a.sells), buys: legs(a.buys), deadline: B(a.deadline) }
    } else args = { recipeId: B(a.recipeId), assets: a.assets, amounts: a.amounts.map(B), minOuts: a.minOuts.map(B), deadline: B(a.deadline) }
    assert.equal(encodeRouterCall(v.action, args as never), v.data.toLowerCase(), `${v.action} ${v.signature}`)
    const d = decodeRouterTx({ to: v.to, data: v.data })
    assert.equal(d.action, v.action)
    assert.equal(encodeRouterCall(d.action, d.args as never), v.data.toLowerCase())
  }
  assert.equal(V.keys.MAX_LEGS, '16')
})

test('router manifest: built from a router deployments file, validated strictly; an engine file is refused', () => {
  assert.equal(m.schema, 'nexoura.manifest/2')
  assert.equal(m.stack, 'router')
  assert.deepEqual(validateRouterManifest(m), m)
  assert.throws(() => routerManifestFromDeployment({ ...dep, stack: 'portfolio' }), /stack is not "router"/)
  assert.throws(() => validateRouterManifest({ ...m, contracts: { ...m.contracts, portfolioEngine: addr('e') } }), /unknown contract/)
  assert.throws(() => validateRouterManifest({ ...m, extra: 1 }), /unknown field/)
})

test('builders: exact approvals to the router only, mins > 0, distinct legs, the batch carries one approve per pull', () => {
  const mint = buildRouter.mint(m, from, { recipeId: 1n, stableIn: 1_000_000n, minOuts: [1n, 2n], deadline: now + 600n })
  const batch = routerBatch(m, from, mint)
  assert.equal(batch.length, 2)
  assert.equal(batch[0].to, m.usdg.address)
  assert.deepEqual(batch[0].args, { token: m.usdg.address, spender: m.contracts.portfolioRouter, amount: 1_000_000n })
  const rb = buildRouter.rebalance(m, from, { fromRecipeId: 1n, toRecipeId: 2n, sells: [{ asset: TSLA, amount: 5n, minOut: 1n }], buys: [{ asset: WETH, amount: 1n, minOut: 1n }], deadline: now + 600n })
  assert.deepEqual([...routerPulls(m, 'rebalance', rb.args)], [[TSLA, 5n]])
  assert.throws(() => buildRouter.approve(m, from, m.usdg.address, maxUint256), (e: NexouraSdkError) => e.code === 'APPROVAL_NOT_EXACT')
  assert.throws(() => buildRouter.approve(m, from, addr('stray'), 1n), (e: NexouraSdkError) => e.code === 'ARGS_INVALID')
  assert.throws(() => buildRouter.mint(m, from, { recipeId: 1n, stableIn: 1n, minOuts: [0n], deadline: now + 1n }), (e: NexouraSdkError) => e.code === 'MIN_OUT_TOO_LOW')
  assert.throws(
    () => buildRouter.rebalance(m, from, { fromRecipeId: 1n, toRecipeId: 1n, sells: [{ asset: TSLA, amount: 1n, minOut: 1n }], buys: [{ asset: TSLA, amount: 1n, minOut: 1n }], deadline: now + 1n }),
    (e: NexouraSdkError) => e.code === 'ARGS_INVALID',
  )
  assert.throws(() => buildRouter.redeem(m, from, { recipeId: 0n, assets: [TSLA, TSLA], amounts: [1n, 1n], minOuts: [1n, 1n], deadline: now + 1n }), (e: NexouraSdkError) => e.code === 'ARGS_INVALID')
})

test('the batch is exactly approve(router, pull) per pulled token, then the call', async () => {
  const redeem = buildRouter.redeem(m, from, { recipeId: 0n, assets: [TSLA, WETH], amounts: [5n, 7n], minOuts: [1n, 1n], deadline: now + 600n })
  const ok = routerBatch(m, from, redeem)
  const e = ctx({ action: 'redeem', assets: [TSLA, WETH], amounts: [5n, 7n] })
  // structurally right: it then needs the RPC for the minimums
  await throwsCode(() => verifyRouterBatch(ok, e), 'VERIFY_NEEDS_CLIENT')
  // a wrong amount, a missing approve, a duplicate, an extra token, the wrong spender, an unlimited approve
  const appr = (token: Address, amount: bigint, spender: Address = m.contracts.portfolioRouter) => ({ chainId: 46630, from, to: token, data: encodeFunctionData({ abi: [{ type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ name: 's', type: 'address' }, { name: 'a', type: 'uint256' }], outputs: [{ type: 'bool' }] }], functionName: 'approve', args: [spender, amount] }) })
  await throwsCode(() => verifyRouterBatch([appr(TSLA, 6n), appr(WETH, 7n), redeem], e), 'APPROVAL_NOT_EXACT', 'amount')
  await throwsCode(() => verifyRouterBatch([appr(TSLA, 5n), redeem], e), 'APPROVAL_NOT_EXACT', 'missing')
  await throwsCode(() => verifyRouterBatch([appr(TSLA, 5n), appr(TSLA, 5n), appr(WETH, 7n), redeem], e), 'APPROVAL_NOT_EXACT', 'duplicate')
  await throwsCode(() => verifyRouterBatch([appr(TSLA, 5n), appr(WETH, 7n), appr(m.usdg.address, 1n), redeem], e), 'APPROVAL_NOT_EXACT', 'unpaired')
  await throwsCode(() => verifyRouterBatch([appr(TSLA, 5n, addr('evil')), appr(WETH, 7n), redeem], e), 'APPROVAL_NOT_EXACT', 'spender')
  await throwsCode(() => verifyRouterBatch([appr(TSLA, maxUint256), appr(WETH, 7n), redeem], e), 'APPROVAL_NOT_EXACT', 'amount')
  // order and shape
  await throwsCode(() => verifyRouterBatch([redeem, appr(TSLA, 5n)], e), 'TX_INTENT_MISMATCH')
  await throwsCode(() => verifyRouterBatch([appr(TSLA, 5n)], e), 'TX_INTENT_MISMATCH')
  // the call to another address, another intent, a deadline too far
  await throwsCode(() => verifyRouterBatch([{ ...redeem, to: addr('fake router') }], e), 'TX_TO_NOT_PINNED')
  await throwsCode(() => verifyRouterBatch([redeem], ctx({ action: 'redeem', assets: [TSLA], amounts: [5n] })), 'TX_INTENT_MISMATCH')
  const far = buildRouter.redeem(m, from, { recipeId: 0n, assets: [TSLA], amounts: [5n], minOuts: [1n], deadline: now + 10_000n })
  await throwsCode(() => verifyRouterBatch([far], ctx({ action: 'redeem', assets: [TSLA], amounts: [5n] })), 'DEADLINE_OUT_OF_RANGE')
})

test('LEGACY_STACK_EXIT_ONLY: the engine stack\'s create and mint selectors are refused on the router path and, with legacyExitOnly, on the engine path', async () => {
  const em = testManifest()
  const mint = build.mint(em, from, { portfolio: addr('p'), stableIn: 1n, minOuts: [1n], deadline: now + 60n })
  await throwsCode(() => verifyRouterBatch([mint], ctx({ action: 'mint', recipeId: 1n, stableIn: 1n })), 'LEGACY_STACK_EXIT_ONLY')
  const create = build.createPortfolio(em, from, { recipeId: 1n, salt: `0x${'00'.repeat(32)}` })
  await throwsCode(
    () => verifyTx(create, { manifest: em, expectedFrom: from, expectedChainId: em.chainId, now, expect: { action: 'createPortfolio', recipeId: 1n }, legacyExitOnly: true }),
    'LEGACY_STACK_EXIT_ONLY',
  )
  // an exit of an old portfolio is still verified (it then needs the RPC)
  const w = build.withdraw(em, from, { portfolio: addr('p'), token: addr('t'), amount: 1n })
  await throwsCode(
    () => verifyTx(w, { manifest: em, expectedFrom: from, expectedChainId: em.chainId, now, expect: { action: 'withdraw', portfolio: addr('p'), token: addr('t'), amount: 1n }, legacyExitOnly: true }),
    'VERIFY_NEEDS_CLIENT',
  )
})

// ---- audit of SDK 0.3.0 (Part C): online checks against a fake router chain ----

const USDG = m.usdg.address
const ADAPTER = m.adapters[0].address
const rawLeg = (tokenIn: Address, tokenOut: Address, amountIn: bigint, fairOut: bigint, path: Hex, status = 0) => ({ tokenIn, tokenOut, amountIn, fairOut, floorOut: (fairOut * 99n) / 100n, adapter: ADAPTER, path, status })
/** the own quote as a multiple (percent) of fair value, per path; tests override */
let quotePct: Record<string, bigint> = {}
let balances: Record<string, bigint> = {}
let sellStatus = 0
function routerChain(chainId = 46630) {
  const s = stubClient({ chainId, block: 500n })
  const R = m.contracts.portfolioRouter
  const REG = m.contracts.recipeRegistry
  // a sell of x asset is worth 10x USDG (path 0x11); a buy of y USDG gets 2y asset (path 0x02)
  s.on(R, portfolioRouterAbi, 'previewSell', ([a, amt]) => rawLeg(a as Address, USDG, amt as bigint, (amt as bigint) * 10n, '0x11', sellStatus))
    .on(R, portfolioRouterAbi, 'previewBuy', ([a, amt]) => rawLeg(USDG, a as Address, amt as bigint, (amt as bigint) * 2n, '0x02'))
    .on(R, portfolioRouterAbi, 'previewMint', ([, amt]) => [rawLeg(USDG, TSLA, (amt as bigint) / 2n, amt as bigint, '0x02'), rawLeg(USDG, WETH, (amt as bigint) / 2n, amt as bigint, '0x02')])
    .on(REG, recipeRegistryAbi, 'canUse', () => true)
    .on(REG, recipeRegistryAbi, 'creationAndMintPaused', () => false)
    .on(REG, recipeRegistryAbi, 'recipeAssets', () => [[TSLA, WETH], [5000, 5000]])
    .on(TSLA, erc20Abi, 'balanceOf', () => balances[TSLA] ?? 100n)
    .on(WETH, erc20Abi, 'balanceOf', () => balances[WETH] ?? 100n)
    .on(m.adapters[0].quoter, quoterV2Abi, 'quoteExactInput', ([path, amt]) => {
      const fair = (amt as bigint) * ((path as string) === '0x11' ? 10n : 2n)
      return [(fair * (quotePct[path as string] ?? 100n)) / 100n, [], [], 0n]
    })
  return s
}
// the fixture's recipe 1 holds the stock token tTSLA: these tests opt in to stock tokens (the default refusal is tested in custom.test.ts)
const online = (expect: RouterIntent, o: Record<string, unknown> = {}) => ({ ...ctx(expect), client: routerChain(), allowEquity: true, ...o })
const reset = () => {
  quotePct = {}
  balances = {}
  sellStatus = 0
}
const DL = now + 600n
// sell 50 TSLA (fair 500, floor 495, own quote 495), buy WETH with 400 USDG (fair 800, floor 792)
const switchArgs = (o: Partial<RouterArgs['rebalance']> = {}) => ({ fromRecipeId: 1n, toRecipeId: 2n, sells: [{ asset: TSLA, amount: 50n, minOut: 495n }], buys: [{ asset: WETH, amount: 400n, minOut: 792n }], deadline: DL, ...o })
const switchIntent = (o: Partial<Extract<RouterIntent, { action: 'rebalance' }>> = {}): RouterIntent => ({ action: 'rebalance', fromRecipeId: 1n, toRecipeId: 2n, sells: [TSLA], buys: [WETH], ...o })

test('audit 1: rebalance intent bounds the sells: sellAmounts exact per sell, maxTradeStable on previewSell fairOut', async () => {
  reset()
  const rb = buildRouter.rebalance(m, from, switchArgs())
  const ok = await verifyRouterBatch(routerBatch(m, from, rb), online(switchIntent({ sellAmounts: [50n], maxTradeStable: 500n })))
  assert.equal(ok.length, 2)
  assert.equal(ok[1].blockNumber, 500n)
  // an inflated sell amount (60, the intent says 50) fails before any read
  const inflated = buildRouter.rebalance(m, from, switchArgs({ sells: [{ asset: TSLA, amount: 60n, minOut: 594n }] }))
  await throwsCode(() => verifyRouterBatch(routerBatch(m, from, inflated), online(switchIntent({ sellAmounts: [50n] }))), 'TX_INTENT_MISMATCH')
  await assert.rejects(verifyRouterTx(inflated, online(switchIntent({ sellAmounts: [50n] }))), (e: NexouraSdkError) => e.details?.field === 'sellAmounts')
  // a sellAmounts of the wrong length or type is refused, never ignored
  await throwsCode(() => verifyRouterTx(rb, online(switchIntent({ sellAmounts: [50n, 1n] }))), 'TX_INTENT_MISMATCH')
  await throwsCode(() => verifyRouterTx(rb, online(switchIntent({ sellAmounts: [50] as never }))), 'TX_INTENT_MISMATCH')
  // a trade above maxTradeStable (500 USDG at oracle value, cap 499) fails
  await assert.rejects(verifyRouterTx(rb, online(switchIntent({ maxTradeStable: 499n }))), (e: NexouraSdkError) => e.code === 'TX_INTENT_MISMATCH' && e.details?.field === 'maxTradeStable' && e.details?.traded === '500')
  await throwsCode(() => verifyRouterTx(rb, online(switchIntent({ maxTradeStable: -1n }))), 'TX_INTENT_MISMATCH')
})

test('audit 2: a redeem intent must name the exact amounts', async () => {
  reset()
  const rd = buildRouter.redeem(m, from, { recipeId: 1n, assets: [TSLA, WETH], amounts: [50n, 7n], minOuts: [495n, 70n], deadline: DL })
  await throwsCode(() => verifyRouterTx(rd, online({ action: 'redeem', assets: [TSLA, WETH] } as never)), 'TX_INTENT_MISMATCH')
  await throwsCode(() => verifyRouterTx(rd, online({ action: 'redeem', assets: [TSLA, WETH], amounts: [50n, 8n] })), 'TX_INTENT_MISMATCH')
  await throwsCode(() => verifyRouterTx(rd, online({ action: 'redeem', assets: [TSLA, WETH], amounts: [50n] })), 'TX_INTENT_MISMATCH')
  // the order of the intent's assets does not matter, the pairing does
  const ok = await verifyRouterTx(rd, online({ action: 'redeem', assets: [WETH, TSLA], amounts: [7n, 50n] }))
  assert.equal(ok.action, 'redeem')
})

test('audit 3: gas from the API must be a positive bigint', async () => {
  reset()
  const rd = buildRouter.redeem(m, from, { recipeId: 1n, assets: [TSLA], amounts: [50n], minOuts: [495n], deadline: DL })
  const e: RouterIntent = { action: 'redeem', assets: [TSLA], amounts: [50n] }
  await assert.rejects(verifyRouterTx({ ...rd, gas: 0n }, online(e)), (x: NexouraSdkError) => x.code === 'ARGS_INVALID' && x.details?.field === 'gas')
  await throwsCode(() => verifyRouterTx({ ...rd, gas: 300_000 as never }, online(e)), 'ARGS_INVALID')
  await throwsCode(() => verifyRouterTx({ ...rd, gas: '300000' as never }, online(e)), 'ARGS_INVALID')
  const appr = buildRouter.approve(m, from, TSLA, 50n)
  await throwsCode(() => verifyRouterTx({ ...appr, gas: -1n }, online({ action: 'approve', token: TSLA, amount: 50n })), 'ARGS_INVALID')
  const ok = await verifyRouterTx({ ...rd, gas: 300_000n }, online(e))
  assert.equal(ok.request.gas, 300_000n)
})

test('audit 4: a standalone approve needs an approve intent with the exact amount', async () => {
  reset()
  const appr = buildRouter.approve(m, from, TSLA, 50n)
  await throwsCode(() => verifyRouterTx(appr, ctx({ action: 'redeem', assets: [TSLA], amounts: [50n] })), 'APPROVAL_NOT_EXACT', 'unpaired')
  await throwsCode(() => verifyRouterTx(appr, ctx({ action: 'approve', token: TSLA, amount: 49n })), 'APPROVAL_NOT_EXACT', 'amount')
  await throwsCode(() => verifyRouterTx(appr, ctx({ action: 'approve', token: WETH, amount: 50n })), 'TX_INTENT_MISMATCH')
  const big = buildRouter.approve(m, from, TSLA, maxUint256 - 1n)
  await throwsCode(() => verifyRouterTx(big, ctx({ action: 'approve', token: TSLA, amount: 50n })), 'APPROVAL_NOT_EXACT', 'amount')
  const ok = await verifyRouterTx(appr, ctx({ action: 'approve', token: TSLA, amount: 50n }))
  assert.equal(ok.request.to, TSLA)
  // an approve intent never verifies a router call
  const rd = buildRouter.redeem(m, from, { recipeId: 1n, assets: [TSLA], amounts: [50n], minOuts: [495n], deadline: DL })
  await throwsCode(() => verifyRouterTx(rd, online({ action: 'approve', token: TSLA, amount: 50n })), 'TX_INTENT_MISMATCH')
})

test('audit 5: online refusals: mins under the floor and under the own quote, deadline, chain, new money, balance', async () => {
  reset()
  const rd = (minOut: bigint, o: Partial<RouterArgs['redeem']> = {}) => buildRouter.redeem(m, from, { recipeId: 1n, assets: [TSLA], amounts: [50n], minOuts: [minOut], deadline: DL, ...o })
  const e: RouterIntent = { action: 'redeem', assets: [TSLA], amounts: [50n] }
  // the own quote is low (90%): the floor (495) binds; 494 is under it
  quotePct = { '0x11': 90n }
  await assert.rejects(verifyRouterTx(rd(494n), online(e)), (x: NexouraSdkError) => x.code === 'MIN_OUT_TOO_LOW' && x.details?.required === '495')
  assert.equal((await verifyRouterTx(rd(495n), online(e))).action, 'redeem')
  // the own quote is high (120%: 600, less 1% = 594): a min at the floor is under it
  quotePct = { '0x11': 120n }
  await assert.rejects(verifyRouterTx(rd(495n), online(e)), (x: NexouraSdkError) => x.code === 'MIN_OUT_TOO_LOW' && x.details?.required === '594')
  assert.equal((await verifyRouterTx(rd(594n), online(e))).action, 'redeem')
  // the mint and switch mins are checked the same way
  quotePct = {}
  const mint = buildRouter.mint(m, from, { recipeId: 1n, stableIn: 1000n, minOuts: [990n, 989n], deadline: DL })
  await throwsCode(() => verifyRouterTx(mint, online({ action: 'mint', recipeId: 1n, stableIn: 1000n })), 'MIN_OUT_TOO_LOW')
  // a non-Ok leg fails with its status code
  sellStatus = 2
  await throwsCode(() => verifyRouterTx(rd(495n), online(e)), 'PRICE_STALE')
  sellStatus = 0
  // a deadline at now, or before it
  await throwsCode(() => verifyRouterTx(rd(495n, { deadline: now }), online(e)), 'DEADLINE_OUT_OF_RANGE')
  await throwsCode(() => verifyRouterTx(rd(495n, { deadline: now - 1n }), online(e)), 'DEADLINE_OUT_OF_RANGE')
  // a transaction for another chain, an RPC on another chain
  await throwsCode(() => verifyRouterTx({ ...rd(495n), chainId: 1 }, online(e)), 'TX_CHAIN_MISMATCH')
  await throwsCode(() => verifyRouterTx(rd(495n), online(e, { client: routerChain(1) })), 'TX_CHAIN_MISMATCH')
  // a switch whose buys spend more than its sells' minimums (495 < 500)
  const greedy = buildRouter.rebalance(m, from, switchArgs({ buys: [{ asset: WETH, amount: 500n, minOut: 990n }] }))
  await throwsCode(() => verifyRouterTx(greedy, online(switchIntent())), 'NEW_MONEY_REFUSED')
  // selling more than the wallet holds: redeem and switch
  balances = { [TSLA]: 49n }
  await throwsCode(() => verifyRouterTx(rd(495n), online(e)), 'ARGS_INVALID', 'exceeds-balance')
  await throwsCode(() => verifyRouterTx(buildRouter.rebalance(m, from, switchArgs()), online(switchIntent())), 'ARGS_INVALID', 'exceeds-balance')
  reset()
})

// the real bundle (src/generated/manifests.ts, generated from the 46630 router deployment file)
// makes the legacy engine path on 46630 exit-only by default; the test removes the entry only inside try and puts the real
// entry back in finally (never deletes it for the rest of the file)
test('Part D: the bundled 46630 router manifest and no override make the engine path exit-only', async () => {
  const bundled = BUNDLED_ROUTER_MANIFESTS as Record<number, RouterManifest>
  const real = bundled[46630]
  assert.ok(real, 'the 46630 router manifest is bundled in src')
  assert.equal(real.contracts.portfolioRouter, '0x4766b79dF164a981C7C2a339906De6e15e74CE1D')
  const em = { ...testManifest(), chainId: 46630 }
  const mint = build.mint(em, from, { portfolio: addr('p'), stableIn: 1n, minOuts: [1n], deadline: now + 60n })
  const vctx = { manifest: em, expectedFrom: from, expectedChainId: 46630, now, expect: { action: 'mint' as const, portfolio: addr('p'), stableIn: 1n } }
  await throwsCode(() => verifyTx(mint, vctx), 'LEGACY_STACK_EXIT_ONLY')
  await throwsCode(() => verifyTx(build.createPortfolio(em, from, { recipeId: 1n, salt: `0x${'00'.repeat(32)}` }), { ...vctx, expect: { action: 'createPortfolio', recipeId: 1n } }), 'LEGACY_STACK_EXIT_ONLY')
  // the override still wins (tests only: it re-allows mints into the old stack; the mint then needs the RPC)
  await throwsCode(() => verifyTx(mint, { ...vctx, legacyExitOnly: false }), 'VERIFY_NEEDS_CLIENT')
  delete bundled[46630]
  try {
    // without a bundled router the 0.2 behaviour holds (the mint then needs the RPC)
    await throwsCode(() => verifyTx(mint, vctx), 'VERIFY_NEEDS_CLIENT')
  } finally {
    bundled[46630] = real
  }
  assert.equal(bundled[46630], real, 'the real entry is restored')
})

test('Part D: routerManifestHash is the keccak of the canonical JSON; key order, signer and signature do not change it, a field does', () => {
  const h = routerManifestHash(m)
  assert.match(h, /^0x[0-9a-f]{64}$/)
  const reordered = Object.fromEntries(Object.entries(m).reverse()) as unknown as RouterManifest
  assert.equal(routerManifestHash(reordered), h)
  assert.equal(routerManifestHash({ ...m, signer: addr('signer'), signature: '0x01' }), h)
  assert.notEqual(routerManifestHash({ ...m, contracts: { ...m.contracts, portfolioRouter: addr('other-router') } }), h)
  assert.notEqual(routerManifestHash({ ...m, startBlock: m.startBlock + 1 }), h)
})

// ---------- the router manifest's bindings on chain, and the router registry's reads ----------

const SWAP_ROUTER = addr('swap-router')
const FACTORY = addr('factory')
const OTHER = addr('other')
const PERIPHERY = parseAbi(['function factory() view returns (address)'])

/** a chain that answers every binding of `rm`; `wrong` names bindings (by prefix) that answer another value */
function bindingChain(rm: RouterManifest, wrong: string[] = [], o: { multicall?: Address } = {}): Stub {
  const { recipeRegistry: reg, portfolioRouter: rtr, chainlinkOracle: orc } = rm.contracts
  const c = stubClient({ chainId: rm.chainId, ...(o.multicall ? { multicall: o.multicall } : {}) })
  const bad = (b: string) => wrong.some((w) => b.startsWith(w))
  const a = (b: string, v: Address) => () => (bad(b) ? OTHER : v)
  c.on(rtr, portfolioRouterAbi, 'registry', a('router.registry', reg))
  c.on(rtr, portfolioRouterAbi, 'oracle', a('router.oracle', orc))
  c.on(rtr, portfolioRouterAbi, 'stable', a('router.stable', rm.usdg.address))
  c.on(reg, recipeRegistryAbi, 'engine', a('registry.engine', rtr))
  c.on(reg, recipeRegistryAbi, 'oracle', a('registry.oracle', orc))
  c.on(reg, recipeRegistryAbi, 'stable', a('registry.stable', rm.usdg.address))
  c.on(orc, chainlinkOracleAbi, 'factory', a('oracle.factory', reg))
  c.on(reg, recipeRegistryAbi, 'isAdapter', () => !bad('registry.isAdapter'))
  c.on(rtr, portfolioRouterAbi, 'inUniverse', () => !bad('router.inUniverse'))
  c.on(rtr, portfolioRouterAbi, 'isEquity', ([x]) => rm.assets.find((y) => y.address === getAddress(x as Address))!.equity !== bad('router.isEquity'))
  const decimals = new Map<string, number>([[rm.usdg.address, rm.usdg.decimals]])
  for (const x of rm.assets) decimals.set(x.address, x.decimals)
  for (const [t, d] of decimals) c.on(t as Address, erc20Abi, 'decimals', () => d + ((t === rm.usdg.address ? bad('usdg.decimals') : bad('asset.decimals')) ? 1 : 0))
  const ad = rm.adapters[0]
  c.on(ad.address, uniswapV3AdapterAbi, 'kind', () => stringToHex(bad('adapter.kind') ? 'OTHER' : 'UNISWAP_V3', { size: 32 }))
  c.on(ad.address, uniswapV3AdapterAbi, 'router', () => SWAP_ROUTER)
  c.on(ad.quoter, PERIPHERY, 'factory', a('quoter.factory', FACTORY))
  c.on(SWAP_ROUTER, PERIPHERY, 'factory', () => FACTORY)
  return c
}

const mismatch = async (p: Promise<unknown>, check: (bindings: string[]) => void) =>
  assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof NexouraSdkError && e.code === 'MANIFEST_MISMATCH', String(e))
    const b = e.details?.bindings as string[]
    assert.equal(e.details?.binding, b[0])
    check(b)
    return true
  })

test('assertRouterManifestOnChain: every binding holds, else MANIFEST_MISMATCH naming every failed binding', async () => {
  await assertRouterManifestOnChain(bindingChain(m), m)
  await mismatch(assertRouterManifestOnChain(bindingChain(m, ['registry.engine', 'oracle.factory']), m), (b) => assert.deepEqual(b, ['registry.engine', 'oracle.factory']))
  for (const w of ['router.registry', 'router.oracle', 'router.stable', 'registry.oracle', 'registry.stable', 'usdg.decimals', 'registry.isAdapter'])
    await mismatch(assertRouterManifestOnChain(bindingChain(m, [w]), m), (b) => assert.ok(b.length === 1 && b[0].startsWith(w), `${w}: ${b.join(', ')}`))
  // the adapter's kind, a QuoterV2 on another factory than the adapter's SwapRouter02, an asset's decimals and equity
  // flag, and an asset outside the router's universe
  await mismatch(assertRouterManifestOnChain(bindingChain(m, ['quoter.factory', 'asset.decimals', 'router.isEquity', 'router.inUniverse', 'adapter.kind']), m), (b) => {
    for (const w of ['adapter.kind(', 'router.inUniverse(', 'router.isEquity(', 'asset.decimals(', 'quoter.factory(']) assert.ok(b.some((x) => x.startsWith(w)), `${w} in ${b.join(', ')}`)
  })
})

test('assertRouterManifestOnChain: a look-alike router, an RPC of another chain, a pinned block', async () => {
  // a manifest naming a look-alike router: the registry's engine is not it, and the look-alike answers nothing
  const look: RouterManifest = { ...m, contracts: { ...m.contracts, portfolioRouter: addr('look-alike-router') } }
  await mismatch(assertRouterManifestOnChain(bindingChain(m), look), (b) => {
    assert.ok(b.includes('registry.engine'), b.join(', '))
    assert.ok(b.includes('router.registry'), b.join(', '))
  })
  // the RPC of another chain: refused before any read
  const other = bindingChain(m)
  other.chainId = 31337
  await mismatch(assertRouterManifestOnChain(other, m), (b) => assert.deepEqual(b, ['chainId']))
  assert.equal(other.calls.length, 0)
  // every read at the given block
  const pinned = bindingChain(m)
  await assertRouterManifestOnChain(pinned, m, { blockNumber: 77n })
  assert.ok(pinned.calls.length > 10 && pinned.calls.every((c) => c.blockNumber === 77n))
})

test('assertRouterManifestOnChain: a Multicall3 named by the manifest must answer aggregate3', async () => {
  const MC = addr('multicall3')
  const withMc: RouterManifest = { ...m, multicall3: MC }
  await assertRouterManifestOnChain(bindingChain(withMc, [], { multicall: MC }), withMc)
  // no code (or no Multicall3) at the address
  await mismatch(assertRouterManifestOnChain(bindingChain(withMc), withMc), (b) => assert.deepEqual(b, ['multicall3']))
  // code at the address that answers aggregate3 with another result: success false, or another address as returnData
  const answering = (result: readonly { success: boolean; returnData: Hex }[]) => {
    const c = bindingChain(withMc)
    const inner = c.call.bind(c)
    c.call = async (x) => {
      if (getAddress(x.to) !== MC) return inner(x)
      c.calls.push({ to: MC, selector: x.data.slice(0, 10) as Hex, blockNumber: x.blockNumber })
      return { data: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result }) }
    }
    return c
  }
  const registryWord = encodeFunctionResult({ abi: portfolioRouterAbi, functionName: 'registry', result: m.contracts.recipeRegistry })
  // the control: the exact answer passes
  await assertRouterManifestOnChain(answering([{ success: true, returnData: registryWord }]), withMc)
  await mismatch(assertRouterManifestOnChain(answering([{ success: false, returnData: registryWord }]), withMc), (b) => assert.deepEqual(b, ['multicall3']))
  const otherWord = encodeFunctionResult({ abi: portfolioRouterAbi, functionName: 'registry', result: OTHER })
  await mismatch(assertRouterManifestOnChain(answering([{ success: true, returnData: otherWord }]), withMc), (b) => assert.deepEqual(b, ['multicall3']))
  // two results for one probe, or none
  await mismatch(assertRouterManifestOnChain(answering([]), withMc), (b) => assert.deepEqual(b, ['multicall3']))
  await mismatch(assertRouterManifestOnChain(answering([{ success: true, returnData: registryWord }, { success: true, returnData: registryWord }]), withMc), (b) => assert.deepEqual(b, ['multicall3']))
})

test('routerRead.recipe and recipeAssets read the router registry; an unknown id is RECIPE_NOT_FOUND', async () => {
  const reg = m.contracts.recipeRegistry
  const c = stubClient({ chainId: 46630 })
  const raw = { recipeId: 3n, seriesId: 2n, version: 1, creator: from.toLowerCase(), isPublic: true, delisted: false, symbol: 'NXR-BTCETH', name: 'Bitcoin and Ether', assets: [WETH.toLowerCase(), TSLA.toLowerCase()], weightsBps: [5000, 5000] }
  c.on(reg, recipeRegistryAbi, 'getRecipe', ([id]) => {
    if (id !== 3n) throw new Revert(encodeErrorResult({ abi: recipeRegistryAbi as never, errorName: 'UnknownRecipe', args: [id] } as never))
    return raw
  })
  c.on(reg, recipeRegistryAbi, 'recipeAssets', ([id]) => {
    if (id !== 3n) throw new Revert(encodeErrorResult({ abi: recipeRegistryAbi as never, errorName: 'UnknownRecipe', args: [id] } as never))
    return [raw.assets, raw.weightsBps]
  })
  const r = await routerRead.recipe(c, m, 3n, { blockNumber: 9n })
  assert.deepEqual([r.recipeId, r.seriesId, r.version, r.creator, r.isPublic, r.delisted, r.symbol], [3n, 2n, 1, from, true, false, 'NXR-BTCETH'])
  assert.deepEqual(r.assets, [{ address: WETH, weightBps: 5000 }, { address: TSLA, weightBps: 5000 }])
  assert.deepEqual(await routerRead.recipeAssets(c, m, 3n), [{ asset: WETH, weightBps: 5000 }, { asset: TSLA, weightBps: 5000 }])
  assert.ok(c.calls.every((x) => getAddress(x.to) === reg), 'only the router registry is read')
  assert.equal(c.calls[0].blockNumber, 9n)
  await throwsCode(() => routerRead.recipe(c, m, 4n), 'RECIPE_NOT_FOUND')
  await throwsCode(() => routerRead.recipeAssets(c, m, 4n), 'RECIPE_NOT_FOUND')
})
