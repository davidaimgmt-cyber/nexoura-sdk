// verifyTx rejects each unsafe case with its code (one test per case) and accepts every correct transaction.
// Online checks run against a stub chain (canonical portfolioOf, previews, QuoterV2); the anvil e2e repeats the
// acceptance path on a real deployment (sdk/scripts/e2e-anvil.ts).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { concatHex, encodeFunctionData, maxUint256, zeroAddress, type Address, type Hex } from 'viem'
import { allowedByAction } from '../src/allowlist.js'
import { build } from '../src/build.js'
import { NexouraSdkError } from '../src/error-codes.js'
import { erc20Abi, portfolioAbi, portfolioEngineAbi, quoterV2Abi, recipeRegistryAbi } from '../src/generated/abis.js'
import type { Intent, Leg, TxLike } from '../src/types.js'
import { decodeTx, verifySteps, verifyTx, type VerifyContext } from '../src/verify.js'
import { addr, prng, testManifest } from './helpers.js'
import { Revert, stubClient } from './stub.js'

const m = testManifest()
const USER = addr('user')
const OTHER = addr('other')
const P = addr('portfolio-of-user')
const P_OTHER = addr('portfolio-of-other')
const LOOKALIKE = addr('look-alike-clone')
const [TSLA, NVDA, WETH, USDG] = [addr('tsla'), addr('nvda'), addr('weth'), m.usdg.address]
const NOW = 1_790_000_000n
const DL = NOW + 600n
const SALT: Hex = `0x${'11'.repeat(32)}`

const leg = (o: Partial<Leg>): Leg => ({ tokenIn: USDG, tokenOut: TSLA, amountIn: 600n, fairOut: 1000n, floorOut: 990n, adapter: m.adapters[0].address, path: '0x01', status: 'Ok', ...o })
const raw = (l: Leg) => ({ ...l, status: ['Ok', 'NoFeed', 'Stale'].indexOf(l.status) })

/** quotes by path; tests override */
let quotes: Record<string, bigint | 'revert'> = {}
let mintStatus: Leg['status'] = 'Ok'

function chain() {
  const s = stubClient({ chainId: 31337, block: 500n })
  const e = m.contracts.portfolioEngine
  s.on(e, portfolioEngineAbi, 'portfolioOf', ([p]) => ((p as Address) === P ? [USER, 1n] : (p as Address) === P_OTHER ? [OTHER, 1n] : [zeroAddress, 0n]))
    .on(P, portfolioAbi, 'recipeId', () => 1n)
    .on(e, portfolioEngineAbi, 'previewMint', () => [1n, [raw(leg({ status: mintStatus })), raw(leg({ tokenOut: NVDA, amountIn: 400n, fairOut: 2000n, floorOut: 1980n, path: '0x02' }))]])
    .on(e, portfolioEngineAbi, 'previewRedeem', () => [
      [
        raw(leg({ tokenIn: TSLA, tokenOut: USDG, amountIn: 5n, path: '0x11' })),
        raw(leg({ tokenIn: NVDA, tokenOut: USDG, amountIn: 7n, fairOut: 0n, floorOut: 0n, path: '0x', status: 'Stale' })),
        raw(leg({ tokenIn: WETH, tokenOut: USDG, amountIn: 0n, fairOut: 0n, floorOut: 0n, path: '0x13' })),
      ],
      10n,
    ])
    .on(e, portfolioEngineAbi, 'previewSell', ([a, amt]) => raw(leg({ tokenIn: a as Address, tokenOut: USDG, amountIn: amt as bigint, path: '0x11' })))
    .on(e, portfolioEngineAbi, 'previewBuy', ([a, amt]) => raw(leg({ tokenOut: a as Address, amountIn: amt as bigint, fairOut: 2000n, floorOut: 1980n, path: '0x02' })))
    // rebalance shape reads: the target is usable, nothing paused, the portfolio holds 5 TSLA
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'canUse', () => true)
    .on(m.contracts.recipeRegistry, recipeRegistryAbi, 'creationAndMintPaused', () => false)
    .on(USDG, erc20Abi, 'balanceOf', () => 0n)
    .on(TSLA, erc20Abi, 'balanceOf', () => 5n)
    .on(m.adapters[0].quoter, quoterV2Abi, 'quoteExactInput', ([path]) => {
      const q = quotes[path as string] ?? ({ '0x01': 1000n, '0x02': 2000n, '0x11': 1000n, '0x13': 1n } as Record<string, bigint>)[path as string]
      if (q === undefined || q === 'revert') throw new Revert('0x')
      return [q, [], [], 0n]
    })
  return s
}

const ctx = (o: Partial<VerifyContext> = {}): VerifyContext => ({ manifest: m, client: chain(), expectedFrom: USER, expectedChainId: 31337, now: NOW, ...o })

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (e) {
    if (e instanceof NexouraSdkError) return e.code
    throw e
  }
  return 'accepted'
}

// correct transactions and their intents
const cpam = build.createPortfolioAndMint(m, USER, { recipeId: 1n, salt: SALT, stableIn: 1000n, minOuts: [995n, 1990n], deadline: DL })
const cpamIntent: Intent = { action: 'createPortfolioAndMint', recipeId: 1n, stableIn: 1000n }
const approve = build.approve(m, USER, 1000n)
const mint = build.mint(m, USER, { portfolio: P, stableIn: 1000n, minOuts: [995n, 1990n], deadline: DL })
const mintIntent: Intent = { action: 'mint', portfolio: P, stableIn: 1000n }
const redeem = { ...build.redeem(m, USER, { portfolio: P, minOuts: [995n, 0n, 0n], deadline: DL }), gas: 1_330_000n }
const redeemIntent: Intent = { action: 'redeem', portfolio: P }
const withdraw = build.withdraw(m, USER, { portfolio: P, token: TSLA, amount: 5n })
const withdrawIntent: Intent = { action: 'withdraw', portfolio: P, token: TSLA, amount: 5n }
const tokens25 = Array.from({ length: 25 }, (_, i) => addr(`token${i}`))
const wb = { ...build.withdrawBatch(m, USER, { portfolio: P, tokens: tokens25 }), gas: 25n * 430_000n + 300_000n }
const wbIntent: Intent = { action: 'withdrawBatch', portfolio: P, tokens: tokens25 }
const reb = build.rebalance(m, USER, { portfolio: P, targetRecipeId: 2n, sells: [{ asset: TSLA, amountIn: 5n, minOut: 995n }], buys: [{ asset: NVDA, amountIn: 400n, minOut: 1990n }], deadline: DL })
const rebIntent: Intent = { action: 'rebalance', portfolio: P, targetRecipeId: 2n }
const cp = build.createPortfolio(m, USER, { recipeId: 1n, salt: SALT })
const cpIntent: Intent = { action: 'createPortfolio', recipeId: 1n }
const cr = build.createRecipe(m, USER, { symbol: 'NXR-AB', name: 'Ab', assets: [TSLA, NVDA], weightsBps: [6000, 4000], isPublic: true })
const crIntent: Intent = { action: 'createRecipe', symbol: 'NXR-AB', name: 'Ab', assets: [TSLA, NVDA], weightsBps: [6000, 4000], isPublic: true }
const pv = build.publishVersion(m, USER, { seriesId: 3n, assets: [TSLA], weightsBps: [10_000] })
const pvIntent: Intent = { action: 'publishVersion', seriesId: 3n, assets: [TSLA], weightsBps: [10_000] }
const sv = build.setVisibility(m, USER, { seriesId: 3n, isPublic: false })
const svIntent: Intent = { action: 'setVisibility', seriesId: 3n, isPublic: false }

/** calldata the builders refuse to produce */
const rawData = (action: Parameters<typeof allowedByAction>[0], args: unknown[]) => {
  const e = allowedByAction(action)
  return encodeFunctionData({ abi: [e.abi], functionName: e.abi.name, args } as never)
}

test('accepts every correct transaction (online, and offline where allowed)', async () => {
  quotes = {}
  mintStatus = 'Ok'
  const cases: [TxLike, Intent | undefined][] = [
    [cpam, cpamIntent], [mint, mintIntent], [redeem, redeemIntent], [withdraw, withdrawIntent], [wb, wbIntent],
    [reb, rebIntent], [cp, cpIntent], [cr, crIntent], [pv, pvIntent], [sv, svIntent],
  ]
  for (const [tx, expect] of cases) {
    const v = await verifyTx(tx, ctx({ expect }))
    assert.equal(v.action, (expect as Intent).action)
    assert.equal(v.blockNumber, 500n)
  }
  const steps = await verifySteps([approve, cpam], ctx({ expect: cpamIntent }))
  assert.deepEqual(steps.map((s) => s.action), ['approve', 'createPortfolioAndMint'])
  assert.deepEqual((await verifySteps([approve, mint], ctx({ expect: mintIntent }))).map((s) => s.action), ['approve', 'mint'])
  // offline: no portfolio target, no mins
  for (const [tx, expect] of [[cp, cpIntent], [cr, crIntent], [pv, pvIntent], [sv, svIntent]] as const) assert.equal((await verifyTx(tx, ctx({ client: undefined, expect }))).blockNumber, null)
  assert.equal((await verifyTx(approve, ctx({ client: undefined, expect: cpamIntent }))).action, 'approve')
  // a redeem keeping an Ok asset in kind on request
  const keep = build.redeem(m, USER, { portfolio: P, minOuts: [0n, 0n, 0n], deadline: DL })
  assert.equal((await verifyTx(keep, ctx({ expect: { ...redeemIntent, keepInKind: [TSLA] } }))).action, 'redeem')
  // gas unset: accepted with a warning
  assert.deepEqual((await verifyTx({ ...redeem, gas: undefined }, ctx({ expect: redeemIntent }))).warnings, ['GAS_NOT_SET'])
})

test('TX_NOT_ALLOWLISTED: an unknown selector (an ERC-20 transfer to a predicted address, L-1)', async () => {
  const transfer = { ...approve, data: concatHex(['0xa9059cbb', approve.data.slice(10) as Hex]) }
  assert.equal(await codeOf(verifyTx(transfer, ctx({ expect: cpamIntent }))), 'TX_NOT_ALLOWLISTED')
  assert.equal(await codeOf(verifyTx({ ...approve, data: '0x' }, ctx())), 'TX_NOT_ALLOWLISTED')
})

test('I-A1: no random selector is accepted (10,000 draws)', () => {
  const r = prng(77)
  for (let i = 0; i < 10_000; i++) {
    const sel = `0x${r.int(0, 0xffffffff).toString(16).padStart(8, '0')}`
    try {
      decodeTx({ to: P, data: `${sel}${'00'.repeat(64)}` as Hex })
    } catch (e) {
      assert.ok(e instanceof NexouraSdkError && ['TX_NOT_ALLOWLISTED', 'TX_NON_CANONICAL_ENCODING'].includes(e.code))
      continue
    }
    assert.fail(`selector ${sel} decoded`)
  }
})

test('TX_NON_CANONICAL_ENCODING: trailing bytes, dirty address bits, a moved offset', async () => {
  assert.equal(await codeOf(verifyTx({ ...cp, data: `${cp.data}00` as Hex }, ctx({ expect: cpIntent }))), 'TX_NON_CANONICAL_ENCODING')
  const dirty = `${approve.data.slice(0, 10)}ff${approve.data.slice(12)}` as Hex
  assert.equal(await codeOf(verifyTx({ ...approve, data: dirty }, ctx({ expect: cpamIntent }))), 'TX_NON_CANONICAL_ENCODING')
  // withdrawBatch(address[]): offset 0x40 instead of 0x20, with padding
  const wbData = build.withdrawBatch(m, USER, { portfolio: P, tokens: [TSLA] }).data
  const moved = `${wbData.slice(0, 10)}${'0'.repeat(62)}40${'0'.repeat(64)}${wbData.slice(74)}` as Hex
  assert.equal(await codeOf(verifyTx({ ...withdraw, data: moved }, ctx({ expect: { action: 'withdrawBatch', portfolio: P } }))), 'TX_NON_CANONICAL_ENCODING')
})

test('TX_TO_NOT_PINNED: a target other than the manifest contract', async () => {
  assert.equal(await codeOf(verifyTx({ ...approve, to: addr('fake-usdg') }, ctx({ expect: cpamIntent }))), 'TX_TO_NOT_PINNED')
  assert.equal(await codeOf(verifyTx({ ...cpam, to: m.contracts.recipeRegistry }, ctx({ expect: cpamIntent }))), 'TX_TO_NOT_PINNED')
  assert.equal(await codeOf(verifyTx({ ...cr, to: m.contracts.portfolioEngine }, ctx({ expect: crIntent }))), 'TX_TO_NOT_PINNED')
})

test('TX_TO_NOT_PINNED: a portfolio of a look-alike engine (canonical portfolioOf owner 0)', async () => {
  const w = build.withdraw(m, USER, { portfolio: LOOKALIKE, token: TSLA, amount: 5n })
  assert.equal(await codeOf(verifyTx(w, ctx({ expect: { ...withdrawIntent, portfolio: LOOKALIKE } }))), 'TX_TO_NOT_PINNED')
  const mm = build.mint(m, USER, { portfolio: LOOKALIKE, stableIn: 1000n, minOuts: [995n, 1990n], deadline: DL })
  assert.equal(await codeOf(verifyTx(mm, ctx({ expect: { ...mintIntent, portfolio: LOOKALIKE } }))), 'TX_TO_NOT_PINNED')
})

test('TX_TO_NOT_PINNED: a portfolio whose canonical owner is not `from`', async () => {
  const w = build.withdraw(m, USER, { portfolio: P_OTHER, token: TSLA, amount: 5n })
  assert.equal(await codeOf(verifyTx(w, ctx({ expect: { ...withdrawIntent, portfolio: P_OTHER } }))), 'TX_TO_NOT_PINNED')
  const mm = build.mint(m, USER, { portfolio: P_OTHER, stableIn: 1000n, minOuts: [995n, 1990n], deadline: DL })
  assert.equal(await codeOf(verifyTx(mm, ctx({ expect: { ...mintIntent, portfolio: P_OTHER } }))), 'TX_TO_NOT_PINNED')
})

test('TX_VALUE_NONZERO', async () => {
  assert.equal(await codeOf(verifyTx({ ...cp, value: 1n }, ctx({ expect: cpIntent }))), 'TX_VALUE_NONZERO')
})

test('TX_CHAIN_MISMATCH: transaction, expected chain, manifest and RPC must agree', async () => {
  assert.equal(await codeOf(verifyTx({ ...cp, chainId: 46630 }, ctx({ expect: cpIntent }))), 'TX_CHAIN_MISMATCH')
  assert.equal(await codeOf(verifyTx({ ...cp, chainId: 46630 }, ctx({ expect: cpIntent, expectedChainId: 46630 }))), 'TX_CHAIN_MISMATCH')
  const c = chain()
  c.chainId = 46630
  assert.equal(await codeOf(verifyTx(cp, ctx({ expect: cpIntent, client: c }))), 'TX_CHAIN_MISMATCH')
})

test('TX_FROM_MISMATCH', async () => {
  assert.equal(await codeOf(verifyTx({ ...cp, from: OTHER }, ctx({ expect: cpIntent }))), 'TX_FROM_MISMATCH')
})

test('APPROVAL_NOT_EXACT: the spender is not the engine', async () => {
  const d = rawData('approve', [addr('evil-spender'), 1000n])
  assert.equal(await codeOf(verifyTx({ ...approve, data: d }, ctx({ expect: cpamIntent }))), 'APPROVAL_NOT_EXACT')
})

test('APPROVAL_NOT_EXACT: an amount other than the paired stableIn, an unlimited approval, an unpaired approve', async () => {
  const more = build.approve(m, USER, 1001n)
  assert.equal(await codeOf(verifySteps([more, cpam], ctx({ expect: cpamIntent }))), 'APPROVAL_NOT_EXACT')
  assert.equal(await codeOf(verifyTx(more, ctx({ expect: cpamIntent }))), 'APPROVAL_NOT_EXACT')
  assert.equal(await codeOf(verifyTx({ ...approve, data: rawData('approve', [m.contracts.portfolioEngine, maxUint256]) }, ctx({ expect: cpamIntent }))), 'APPROVAL_NOT_EXACT')
  assert.equal(await codeOf(verifyTx(approve, ctx())), 'APPROVAL_NOT_EXACT')
  // an approve that is not followed by the mint it pays for
  assert.equal(await codeOf(verifySteps([approve], ctx({ expect: cpamIntent }))), 'TX_INTENT_MISMATCH')
  assert.equal(await codeOf(verifySteps([approve, withdraw], ctx({ expect: withdrawIntent }))), 'TX_INTENT_MISMATCH')
  assert.equal(await codeOf(verifyTx(approve, ctx({ expect: withdrawIntent }))), 'TX_INTENT_MISMATCH')
})

test('DEADLINE_OUT_OF_RANGE: deadline <= now or > now + 900', async () => {
  for (const deadline of [NOW, NOW - 1n, NOW + 901n]) {
    const tx = build.createPortfolioAndMint(m, USER, { recipeId: 1n, salt: SALT, stableIn: 1000n, minOuts: [995n, 1990n], deadline })
    assert.equal(await codeOf(verifyTx(tx, ctx({ expect: cpamIntent }))), 'DEADLINE_OUT_OF_RANGE', String(deadline))
  }
  const late = build.redeem(m, USER, { portfolio: P, minOuts: [995n, 0n, 0n], deadline: NOW + 600n })
  assert.equal(await codeOf(verifyTx(late, ctx({ expect: redeemIntent, maxDeadlineSeconds: 300 }))), 'DEADLINE_OUT_OF_RANGE')
})

test('MIN_OUT_TOO_LOW: a zero min outside a redeem keep', async () => {
  const d = rawData('createPortfolioAndMint', [1n, SALT, 1000n, [995n, 0n], DL])
  assert.equal(await codeOf(verifyTx({ ...cpam, data: d }, ctx({ expect: cpamIntent }))), 'MIN_OUT_TOO_LOW')
  const r = rawData('rebalance', [2n, [{ asset: TSLA, amountIn: 5n, minOut: 0n }], [], DL])
  assert.equal(await codeOf(verifyTx({ ...reb, data: r }, ctx({ expect: rebIntent }))), 'MIN_OUT_TOO_LOW')
})

test('MIN_OUT_TOO_LOW: a min below the oracle floor, or below the own quote less maxSlippageBps', async () => {
  quotes = {}
  const below = build.createPortfolioAndMint(m, USER, { recipeId: 1n, salt: SALT, stableIn: 1000n, minOuts: [989n, 1990n], deadline: DL })
  assert.equal(await codeOf(verifyTx(below, ctx({ expect: cpamIntent }))), 'MIN_OUT_TOO_LOW')
  // the pool moved up since the API quoted: own quote 1100 -> 1089 at 100 bps; 995 is too low (stale quoter, A.9)
  quotes = { '0x01': 1100n }
  assert.equal(await codeOf(verifyTx(cpam, ctx({ expect: cpamIntent }))), 'MIN_OUT_TOO_LOW')
  assert.equal(await codeOf(verifyTx(cpam, ctx({ expect: cpamIntent, maxSlippageBps: 1000 }))), 'accepted')
  quotes = { '0x11': 1100n }
  assert.equal(await codeOf(verifyTx(reb, ctx({ expect: rebIntent }))), 'MIN_OUT_TOO_LOW')
  assert.equal(await codeOf(verifyTx(redeem, ctx({ expect: redeemIntent }))), 'MIN_OUT_TOO_LOW')
  quotes = {}
})

test('MIN_OUT_TOO_LOW / TX_INTENT_MISMATCH: redeem zeros only for keepInKind, non-Ok or empty legs', async () => {
  // TSLA leg is Ok and sells 5: min 0 without keepInKind is refused
  const zero = build.redeem(m, USER, { portfolio: P, minOuts: [0n, 0n, 0n], deadline: DL })
  assert.equal(await codeOf(verifyTx(zero, ctx({ expect: redeemIntent }))), 'MIN_OUT_TOO_LOW')
  // asked to keep TSLA, but the transaction sells it
  assert.equal(await codeOf(verifyTx(redeem, ctx({ expect: { ...redeemIntent, keepInKind: [TSLA] } }))), 'TX_INTENT_MISMATCH')
  // a min on the Stale leg is refused with its status code (the min must be 0, kept in kind)
  const stale = { ...build.redeem(m, USER, { portfolio: P, minOuts: [995n, 5n, 0n], deadline: DL }), gas: 3_000_000n }
  assert.equal(await codeOf(verifyTx(stale, ctx({ expect: redeemIntent }))), 'PRICE_STALE')
})

test('GAS_BELOW_FLOOR: redeem n*1.03M+0.3M (legs sold) and withdrawBatch n*430k+0.3M (P2)', async () => {
  assert.equal(await codeOf(verifyTx({ ...redeem, gas: 1_329_999n }, ctx({ expect: redeemIntent }))), 'GAS_BELOW_FLOOR')
  assert.equal(await codeOf(verifyTx({ ...wb, gas: wb.gas - 1n }, ctx({ expect: wbIntent }))), 'GAS_BELOW_FLOOR')
  assert.equal(await codeOf(verifyTx(wb, ctx({ expect: wbIntent }))), 'accepted')
})

test('QUOTE_EXPIRED', async () => {
  assert.equal(await codeOf(verifyTx(cp, ctx({ expect: cpIntent, quoteExpiresAt: NOW - 1n }))), 'QUOTE_EXPIRED')
  assert.equal(await codeOf(verifyTx(cp, ctx({ expect: cpIntent, quoteExpiresAt: NOW }))), 'accepted')
})

test('TX_INTENT_MISMATCH: a missing expect, another action, and each intent field', async () => {
  assert.equal(await codeOf(verifyTx(cp, ctx())), 'TX_INTENT_MISMATCH')
  assert.equal(await codeOf(verifyTx(cp, ctx({ expect: cpamIntent }))), 'TX_INTENT_MISMATCH')
  const cases: [TxLike, Intent][] = [
    [cp, { ...cpIntent, recipeId: 2n }],
    [cp, { ...cpIntent, salt: `0x${'22'.repeat(32)}` }],
    [cpam, { ...cpamIntent, recipeId: 9n }],
    [cpam, { ...cpamIntent, stableIn: 999n }],
    [mint, { ...mintIntent, stableIn: 10_000n }],
    [mint, { ...mintIntent, portfolio: P_OTHER }],
    [reb, { ...rebIntent, targetRecipeId: 1n }],
    [reb, { ...rebIntent, portfolio: P_OTHER }],
    [withdraw, { ...withdrawIntent, token: NVDA }],
    [withdraw, { ...withdrawIntent, amount: 6n }],
    [wb, { ...wbIntent, tokens: tokens25.slice(1) }],
    [cr, { ...crIntent, symbol: 'NXR-AC' }],
    [cr, { ...crIntent, name: 'Ac' }],
    [cr, { ...crIntent, assets: [NVDA, TSLA] }],
    [cr, { ...crIntent, weightsBps: [5000, 5000] }],
    [cr, { ...crIntent, isPublic: false }],
    [pv, { ...pvIntent, seriesId: 4n }],
    [pv, { ...pvIntent, assets: [NVDA] }],
    [sv, { ...svIntent, isPublic: true }],
    [sv, { ...svIntent, seriesId: 1n }],
  ]
  for (const [tx, expect] of cases) assert.equal(await codeOf(verifyTx(tx, ctx({ expect }))), 'TX_INTENT_MISMATCH', JSON.stringify(expect, (_k, v) => (typeof v === 'bigint' ? `${v}` : v)))
  // the paired stableIn must equal the request's
  assert.equal(await codeOf(verifyTx(approve, ctx({ expect: cpamIntent, approveAmount: 900n }))), 'TX_INTENT_MISMATCH')
})

test('VERIFY_NEEDS_CLIENT: offline verification fails closed for portfolio targets and minimums (P9)', async () => {
  for (const [tx, expect] of [[cpam, cpamIntent], [mint, mintIntent], [redeem, redeemIntent], [withdraw, withdrawIntent], [wb, wbIntent], [reb, rebIntent]] as const)
    assert.equal(await codeOf(verifyTx(tx, ctx({ client: undefined, expect }))), 'VERIFY_NEEDS_CLIENT', tx.action)
})

test('fail closed online: no own quote (QUOTER_UNAVAILABLE), a guarded leg (its status code), a length mismatch', async () => {
  quotes = { '0x01': 'revert' }
  assert.equal(await codeOf(verifyTx(cpam, ctx({ expect: cpamIntent }))), 'QUOTER_UNAVAILABLE')
  quotes = {}
  mintStatus = 'Stale'
  assert.equal(await codeOf(verifyTx(cpam, ctx({ expect: cpamIntent }))), 'PRICE_STALE')
  mintStatus = 'Ok'
  const short = build.createPortfolioAndMint(m, USER, { recipeId: 1n, salt: SALT, stableIn: 1000n, minOuts: [995n], deadline: DL })
  assert.equal(await codeOf(verifyTx(short, ctx({ expect: cpamIntent }))), 'ARGS_INVALID')
})
