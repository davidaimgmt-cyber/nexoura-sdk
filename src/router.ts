// The router stack (SDK 0.3.0, feature portfolio-router): the user's wallet holds the tokens; a stateless
// PortfolioRouter mints, switches and redeems, pulling exactly what each call names from msg.sender. Builders,
// decoding, and the verification of one call or of an EIP-5792 batch (exact approvals, then the router call).
// The engine stack's create and mint selectors are refused here (LEGACY_STACK_EXIT_ONLY): its old portfolios only exit.
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, getAddress, isAddress, isAddressEqual, maxUint256, parseAbi, stringToHex, zeroAddress, type Abi, type Address, type Hex } from 'viem'
import { allowedBySelector } from './allowlist.js'
import { encodeAction } from './build.js'
import { multicall3Abi, readMany, type ReadCall, type ReadResult } from './call.js'
import { fail, NexouraSdkError, statusToCode, type ErrorCode, type WarningCode } from './error-codes.js'
import { chainlinkOracleAbi, erc20Abi, portfolioRouterAbi, recipeRegistryAbi, uniswapV3AdapterAbi, uniswapV4AdapterAbi, v4QuoterAbi } from './generated/abis.js'
import { quoteLegs } from './quote.js'
import { checkRecipeName, isGeneratedSymbol, recipeSymbolBrand, recipeSymbolPrefixOk } from './custom.js'
import { read as engineRead, toLeg, withPinnedBlock, type RecipeView } from './read.js'
import type { RouterManifest } from './router-manifest.js'
import type { ActionArgs, Leg, Manifest, ReadClient, SendRequest, TxLike } from './types.js'

export { routerManifestFromDeployment, routerManifestHash, validateRouterManifest, type RouterManifest } from './router-manifest.js'

/** PortfolioRouter.MAX_LEGS: most legs per side of a rebalance, most assets per redeem. */
export const ROUTER_MAX_LEGS = 16

/** PortfolioRouter.SwapLeg: `amount` of the input (asset for a sell, USDG for a buy) and the caller's min out. */
export interface RouterSwapLeg {
  asset: Address
  amount: bigint
  minOut: bigint
}

export interface RouterArgs {
  approve: { token: Address; spender: Address; amount: bigint }
  mint: { recipeId: bigint; stableIn: bigint; minOuts: readonly bigint[]; deadline: bigint }
  rebalance: { fromRecipeId: bigint; toRecipeId: bigint; sells: readonly RouterSwapLeg[]; buys: readonly RouterSwapLeg[]; deadline: bigint }
  redeem: { recipeId: bigint; assets: readonly Address[]; amounts: readonly bigint[]; minOuts: readonly bigint[]; deadline: bigint }
  createRecipe: ActionArgs['createRecipe']
  publishVersion: ActionArgs['publishVersion']
  setVisibility: ActionArgs['setVisibility']
}
export type RouterAction = keyof RouterArgs

/** The router allowlist: an ERC-20 approve (to USDG or a manifest asset, spender the router), the router's three
 *  calls, and the registry's three recipe calls. Nothing else is built or accepted. */
export const ROUTER_SELECTORS: Readonly<Record<RouterAction, Hex>> = Object.freeze({
  approve: '0x095ea7b3',
  mint: '0xbea4094d',
  rebalance: '0xfe53788d',
  redeem: '0x2952e0b3',
  createRecipe: '0x35223751',
  publishVersion: '0x621535d4',
  setVisibility: '0xe3f54d2d',
})

/** The engine stack's create and mint selectors, refused by the router path (LEGACY_STACK_EXIT_ONLY). */
export const LEGACY_ENGINE_MINT_SELECTORS: readonly Hex[] = Object.freeze(['0xbc32a088', '0xe3229605', '0xb8eeb0d5'] as Hex[])

/** An unsigned router-stack transaction built by the SDK (value always 0). */
export interface RouterTx<A extends RouterAction = RouterAction> {
  chainId: number
  from: Address
  to: Address
  data: Hex
  value: 0n
  action: A
  args: RouterArgs[A]
}

const routerAbi = portfolioRouterAbi as unknown as Abi
const ROUTER_FN = { mint: 'mint', rebalance: 'rebalance', redeem: 'redeem' } as const

const argsInvalid = (field: string, message: string): never => fail('ARGS_INVALID', `${field}: ${message}`, { field })
const addr = (v: unknown, field: string): Address => {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) return argsInvalid(field, 'not an address')
  const a = getAddress(v)
  return a === zeroAddress ? argsInvalid(field, 'the zero address') : a
}
const uint = (v: unknown, field: string, min = 0n): bigint =>
  typeof v === 'bigint' && v >= min && v <= maxUint256 ? v : argsInvalid(field, `not a bigint >= ${min}`)

const legsOf = (v: unknown, field: string, m: RouterManifest, isSell: boolean): RouterSwapLeg[] => {
  if (!Array.isArray(v) || v.length > ROUTER_MAX_LEGS) return argsInvalid(field, `not an array of at most ${ROUTER_MAX_LEGS}`)
  return v.map((l: RouterSwapLeg, i) => {
    const asset = addr(l?.asset, `${field}[${i}].asset`)
    if (isAddressEqual(asset, m.usdg.address)) argsInvalid(`${field}[${i}].asset`, 'USDG is never a leg asset')
    const minOut = uint(l?.minOut, `${field}[${i}].minOut`)
    if (minOut === 0n) fail('MIN_OUT_TOO_LOW', `${field}[${i}].minOut is 0`, { field, index: i })
    return { asset, amount: uint(l?.amount, `${field}[${i}].amount`, 1n), minOut }
  })
}

const distinct = (assets: readonly Address[], field: string) => {
  const seen = new Set<string>()
  assets.forEach((a, i) => {
    const k = getAddress(a)
    if (seen.has(k)) argsInvalid(`${field}[${i}]`, 'listed twice')
    seen.add(k)
  })
}

/** ABI-encodes a router-stack call (no policy checks). */
export function encodeRouterCall<A extends RouterAction>(action: A, a: RouterArgs[A]): Hex {
  const x = a as RouterArgs[RouterAction] & Record<string, unknown>
  if (action === 'approve') return encodeFunctionData({ abi: erc20Abi as unknown as Abi, functionName: 'approve', args: [x.spender, x.amount] })
  if (action === 'mint') return encodeFunctionData({ abi: routerAbi, functionName: 'mint', args: [x.recipeId, x.stableIn, x.minOuts, x.deadline] })
  if (action === 'rebalance') return encodeFunctionData({ abi: routerAbi, functionName: 'rebalance', args: [x.fromRecipeId, x.toRecipeId, x.sells, x.buys, x.deadline] })
  if (action === 'redeem') return encodeFunctionData({ abi: routerAbi, functionName: 'redeem', args: [x.recipeId, x.assets, x.amounts, x.minOuts, x.deadline] })
  return encodeAction(action as 'createRecipe' | 'publishVersion' | 'setVisibility', a as never)
}

const tx = <A extends RouterAction>(m: RouterManifest, from: Address, to: Address, action: A, a: RouterArgs[A]): RouterTx<A> => ({
  chainId: m.chainId,
  from: addr(from, 'from'),
  to: getAddress(to),
  data: encodeRouterCall(action, a),
  value: 0n,
  action,
  args: a,
})

/**
 * Offline checks of a recipe's assets and weights for the router stack: 1 to 10 distinct manifest assets, never USDG,
 * no stock token unless `allowEquity` (ASSET_NOT_IN_CATALOG); whole weights from 100 bps summing to 10,000
 * (RECIPE_SHAPE_INVALID).
 */
export function checkRouterRecipeAssets(m: RouterManifest, assets: readonly Address[], weightsBps: readonly number[], o: { allowEquity?: boolean } = {}): void {
  const shape = (reason: string, message: string, extra: Record<string, unknown> = {}): never => fail('RECIPE_SHAPE_INVALID', message, { reason, ...extra })
  if (!Array.isArray(assets) || assets.length < 1) shape('no-assets', 'no assets')
  if (assets.length > 10) shape('too-many', 'more than 10 assets')
  if (!Array.isArray(weightsBps) || weightsBps.length !== assets.length) shape('length', 'one weight per asset')
  const seen = new Set<string>()
  let sum = 0
  assets.forEach((a, i) => {
    const k = addr(a, `assets[${i}]`)
    if (seen.has(k)) shape('duplicate', `assets[${i}] is listed twice`, { index: i })
    seen.add(k)
    const x = m.assets.find((y) => isAddressEqual(y.address, k))
    if (!x) fail('ASSET_NOT_IN_CATALOG', `assets[${i}] ${k} is not a manifest asset`, { index: i, asset: k })
    if (x!.equity === true && o.allowEquity !== true) fail('ASSET_NOT_IN_CATALOG', `assets[${i}] ${k} is a stock token (pass allowEquity to accept it)`, { index: i, asset: k, reason: 'equity' })
    const w = weightsBps[i]
    if (!Number.isInteger(w) || w < 100 || w > 10_000) shape('weight-low', `weightsBps[${i}] is not a whole number of bps from 100 to 10000`, { index: i })
    sum += w
  })
  if (sum !== 10_000) shape('weight-sum', `the weights sum to ${sum}, not 10000`)
}

/** A generated symbol (NXR-U + 7) is for a private recipe only: a public recipe needs a symbol of your own. */
const checkGeneratedPrivate = (symbol: string, isPublic: boolean) => {
  if (isPublic && isGeneratedSymbol(symbol)) fail('RECIPE_IDENTITY_INVALID', 'a generated symbol (NXR-U...) on a public recipe: give a public recipe a symbol of your own', { reason: 'generated-public' })
}

/** Builders: pure and offline. Every min > 0; exact approvals only (spender the router). */
export const buildRouter = {
  approve(m: RouterManifest, from: Address, token: Address, amount: bigint): RouterTx<'approve'> {
    const t = addr(token, 'token')
    if (!isAddressEqual(t, m.usdg.address) && !m.assets.some((x) => isAddressEqual(x.address, t))) argsInvalid('token', 'not USDG or a manifest asset')
    const amt = uint(amount, 'amount', 1n)
    if (amt === maxUint256) fail('APPROVAL_NOT_EXACT', 'unlimited approval', { reason: 'unlimited' })
    return tx(m, from, t, 'approve', { token: t, spender: m.contracts.portfolioRouter, amount: amt })
  },
  mint(m: RouterManifest, from: Address, a: RouterArgs['mint']): RouterTx<'mint'> {
    const minOuts = (Array.isArray(a.minOuts) ? a.minOuts : argsInvalid('minOuts', 'not an array')).map((x, i) => {
      const v = uint(x, `minOuts[${i}]`)
      return v === 0n ? fail('MIN_OUT_TOO_LOW', `minOuts[${i}] is 0`, { index: i }) : v
    })
    if (minOuts.length < 1 || minOuts.length > 10) argsInvalid('minOuts', 'length outside 1..10')
    return tx(m, from, m.contracts.portfolioRouter, 'mint', {
      recipeId: uint(a.recipeId, 'recipeId', 1n),
      stableIn: uint(a.stableIn, 'stableIn', 1n),
      minOuts,
      deadline: uint(a.deadline, 'deadline', 1n),
    })
  },
  rebalance(m: RouterManifest, from: Address, a: RouterArgs['rebalance']): RouterTx<'rebalance'> {
    const sells = legsOf(a.sells, 'sells', m, true)
    const buys = legsOf(a.buys, 'buys', m, false)
    if (!sells.length && !buys.length) argsInvalid('sells', 'no legs')
    distinct([...sells, ...buys].map((l) => l.asset), 'legs')
    return tx(m, from, m.contracts.portfolioRouter, 'rebalance', {
      fromRecipeId: uint(a.fromRecipeId, 'fromRecipeId'),
      toRecipeId: uint(a.toRecipeId, 'toRecipeId'),
      sells,
      buys,
      deadline: uint(a.deadline, 'deadline', 1n),
    })
  },
  /** registry.createRecipe from the user's own wallet (the creator). Checks the identity rules and the assets offline. */
  createRecipe(m: RouterManifest, from: Address, a: RouterArgs['createRecipe'], o: { allowEquity?: boolean } = {}): RouterTx<'createRecipe'> {
    if (typeof a.symbol !== 'string' || !recipeSymbolPrefixOk(a.symbol) || recipeSymbolBrand(a.symbol)) fail('RECIPE_IDENTITY_INVALID', 'symbol: NXR- followed by 2 to 8 of A-Z 0-9, not a brand symbol', { reason: 'symbol-format' })
    const n = checkRecipeName(String(a.name))
    if (typeof a.name !== 'string' || !n.ok || n.brand) fail('RECIPE_IDENTITY_INVALID', 'name: 1 to 32 of A-Z a-z 0-9 space hyphen, single spaces, no brand', { reason: 'name-format' })
    if (typeof a.isPublic !== 'boolean') argsInvalid('isPublic', 'not a boolean')
    checkGeneratedPrivate(a.symbol, a.isPublic)
    checkRouterRecipeAssets(m, a.assets, a.weightsBps, o)
    return tx(m, from, m.contracts.recipeRegistry, 'createRecipe', { symbol: a.symbol, name: a.name, assets: a.assets.map((x) => getAddress(x)), weightsBps: [...a.weightsBps], isPublic: a.isPublic })
  },
  /** registry.publishVersion (the series creator only). */
  publishVersion(m: RouterManifest, from: Address, a: RouterArgs['publishVersion'], o: { allowEquity?: boolean } = {}): RouterTx<'publishVersion'> {
    checkRouterRecipeAssets(m, a.assets, a.weightsBps, o)
    return tx(m, from, m.contracts.recipeRegistry, 'publishVersion', { seriesId: uint(a.seriesId, 'seriesId', 1n), assets: a.assets.map((x) => getAddress(x)), weightsBps: [...a.weightsBps] })
  },
  /** registry.setVisibility (the series creator only). */
  setVisibility(m: RouterManifest, from: Address, a: RouterArgs['setVisibility']): RouterTx<'setVisibility'> {
    if (typeof a.isPublic !== 'boolean') argsInvalid('isPublic', 'not a boolean')
    return tx(m, from, m.contracts.recipeRegistry, 'setVisibility', { seriesId: uint(a.seriesId, 'seriesId', 1n), isPublic: a.isPublic })
  },
  redeem(m: RouterManifest, from: Address, a: RouterArgs['redeem']): RouterTx<'redeem'> {
    if (!Array.isArray(a.assets) || a.assets.length < 1 || a.assets.length > ROUTER_MAX_LEGS) argsInvalid('assets', `length outside 1..${ROUTER_MAX_LEGS}`)
    const assets = a.assets.map((x, i) => addr(x, `assets[${i}]`))
    distinct(assets, 'assets')
    if (a.amounts?.length !== assets.length || a.minOuts?.length !== assets.length) argsInvalid('amounts', 'lengths differ')
    const amounts = a.amounts.map((x, i) => uint(x, `amounts[${i}]`, 1n))
    const minOuts = a.minOuts.map((x, i) => {
      const v = uint(x, `minOuts[${i}]`)
      return v === 0n ? fail('MIN_OUT_TOO_LOW', `minOuts[${i}] is 0: leave the asset out instead`, { index: i }) : v
    })
    return tx(m, from, m.contracts.portfolioRouter, 'redeem', { recipeId: uint(a.recipeId, 'recipeId'), assets, amounts, minOuts, deadline: uint(a.deadline, 'deadline', 1n) })
  },
}

/** What a router call pulls from the caller: token -> exact amount (the approvals an EIP-5792 batch must carry). */
export function routerPulls(m: RouterManifest, action: RouterAction, a: RouterArgs[RouterAction]): Map<Address, bigint> {
  const out = new Map<Address, bigint>()
  if (action === 'mint') out.set(getAddress(m.usdg.address), (a as RouterArgs['mint']).stableIn)
  else if (action === 'rebalance') for (const l of (a as RouterArgs['rebalance']).sells) out.set(getAddress(l.asset), l.amount)
  else if (action === 'redeem') {
    const r = a as RouterArgs['redeem']
    r.assets.forEach((x, i) => out.set(getAddress(x), r.amounts[i]))
  }
  return out
}

/** An EIP-5792 batch for one router call: one exact approve per pulled token (spender the router), then the call. */
export function routerBatch(m: RouterManifest, from: Address, call: RouterTx<'mint' | 'rebalance' | 'redeem'>): RouterTx[] {
  const approves = [...routerPulls(m, call.action, call.args)].map(([token, amount]) => buildRouter.approve(m, from, token, amount))
  return [...approves, call]
}

/** Decodes a router-stack call against the router allowlist and re-encodes it byte for byte. */
export function decodeRouterTx(t: Pick<TxLike, 'to' | 'data'>): { action: RouterAction; args: RouterArgs[RouterAction] } {
  const data = typeof t.data === 'string' ? t.data.toLowerCase() : ''
  if (!/^0x([0-9a-f]{2})*$/.test(data) || data.length < 10) return fail('TX_NOT_ALLOWLISTED', 'no function selector')
  const sel = data.slice(0, 10) as Hex
  if (LEGACY_ENGINE_MINT_SELECTORS.includes(sel)) return fail('LEGACY_STACK_EXIT_ONLY', 'the engine stack is exit-only: mint through the router', { selector: sel })
  const action = (Object.keys(ROUTER_SELECTORS) as RouterAction[]).find((k) => ROUTER_SELECTORS[k] === sel)
  if (!action) return fail('TX_NOT_ALLOWLISTED', `selector ${sel} is not on the router allowlist`, { selector: sel })
  if (typeof t.to !== 'string' || !isAddress(t.to, { strict: false })) return fail('TX_TO_NOT_PINNED', 'to is not an address')
  let a: RouterArgs[RouterAction]
  try {
    if (action === 'approve') {
      const { args: v } = decodeFunctionData({ abi: erc20Abi as unknown as Abi, data: data as Hex }) as unknown as { args: readonly [Address, bigint] }
      a = { token: getAddress(t.to), spender: getAddress(v[0]), amount: v[1] }
    } else if (action === 'mint' || action === 'rebalance' || action === 'redeem') {
      const { args: v } = decodeFunctionData({ abi: routerAbi, data: data as Hex }) as { args: readonly any[] } // eslint-disable-line @typescript-eslint/no-explicit-any
      const legs = (ls: readonly RouterSwapLeg[]) => ls.map((l) => ({ asset: getAddress(l.asset), amount: l.amount, minOut: l.minOut }))
      if (action === ROUTER_FN.mint) a = { recipeId: v[0], stableIn: v[1], minOuts: [...v[2]], deadline: v[3] }
      else if (action === ROUTER_FN.rebalance) a = { fromRecipeId: v[0], toRecipeId: v[1], sells: legs(v[2]), buys: legs(v[3]), deadline: v[4] }
      else a = { recipeId: v[0], assets: (v[1] as Address[]).map((x) => getAddress(x)), amounts: [...v[2]], minOuts: [...v[3]], deadline: v[4] }
    } else {
      const e = allowedBySelector(sel)
      if (!e) return fail('TX_NOT_ALLOWLISTED', `selector ${sel} is not on the router allowlist`)
      const { args: v } = decodeFunctionData({ abi: [e.abi], data: data as Hex }) as { args: readonly any[] } // eslint-disable-line @typescript-eslint/no-explicit-any
      if (action === 'createRecipe') a = { symbol: v[0], name: v[1], assets: (v[2] as Address[]).map((x) => getAddress(x)), weightsBps: [...v[3]], isPublic: v[4] }
      else if (action === 'publishVersion') a = { seriesId: v[0], assets: (v[1] as Address[]).map((x) => getAddress(x)), weightsBps: [...v[2]] }
      else a = { seriesId: v[0], isPublic: v[1] }
    }
  } catch {
    return fail('TX_NON_CANONICAL_ENCODING', `${action}: calldata does not decode`)
  }
  if (encodeRouterCall(action, a as never).toLowerCase() !== data) return fail('TX_NON_CANONICAL_ENCODING', `${action}: calldata is not the canonical encoding`)
  return { action, args: a }
}

/**
 * What was asked for (P1), independently of any API response.
 * - rebalance: `sellAmounts` (optional, index-aligned with `sells`) must equal each sell's amount exactly;
 *   `maxTradeStable` (optional) caps the sells' value at oracle prices (the sum of previewSell fairOut, USDG units),
 *   as on the engine path (verifyTx). Give at least one of them: without both, a sell is bounded only by the balance.
 * - redeem: `amounts` is required (index-aligned with `assets`); each must equal the sold amount exactly.
 * - approve: only for a standalone approve (outside verifyRouterBatch): the token and the exact amount. Inside a batch
 *   the approvals are checked against the call they pay for, and the intent is that call's.
 */
export type RouterIntent =
  | { action: 'mint'; recipeId: bigint; stableIn: bigint }
  | {
      action: 'rebalance'
      fromRecipeId: bigint
      toRecipeId: bigint
      sells: readonly Address[]
      buys: readonly Address[]
      sellAmounts?: readonly bigint[]
      maxTradeStable?: bigint
    }
  | { action: 'redeem'; assets: readonly Address[]; amounts: readonly bigint[] }
  | { action: 'approve'; token: Address; amount: bigint }
  | {
      action: 'createRecipe'
      /** your user's symbol; or { generated: true } to accept a generated one (NXR-U + 7) for a private recipe only */
      symbol: string | { generated: true }
      name: string
      assets: readonly Address[]
      weightsBps: readonly number[]
      isPublic: boolean
    }
  | { action: 'publishVersion'; seriesId: bigint; assets: readonly Address[]; weightsBps: readonly number[] }
  | { action: 'setVisibility'; seriesId: bigint; isPublic: boolean }

export interface RouterVerifyContext {
  manifest: RouterManifest
  /** the partner's own RPC; required for mint, rebalance and redeem (minimums, recipe membership, balances) */
  client?: ReadClient
  expectedFrom: Address
  expectedChainId: number
  now: bigint
  expect: RouterIntent
  quoteExpiresAt?: bigint
  /** each min must be >= the own quote less this (default 100 bps) */
  maxSlippageBps?: number
  /** the deadline must be within now + this (default 900 s) */
  maxDeadlineSeconds?: number
  blockNumber?: bigint
  /**
   * Stock (equity) assets: refused by default in a recipe you create or publish (ASSET_NOT_IN_CATALOG, reason equity)
   * and in a mint or a rebalance's buys (EQUITY_NOT_ALLOWED); every asset must also be one of the manifest's. Set true
   * where you offer stock tokens (minting a recipe that holds one needs it from 0.4.0). Exits never need it.
   */
  allowEquity?: boolean
  /** the smallest buy leg (LEG_BELOW_MIN); a sold asset worth less is allowed with a LEG_BELOW_MIN warning (exits are never refused) */
  minLegStable?: bigint
  /** the largest mint stableIn, or sum of a rebalance's buys (USDG base units; TRADE_ABOVE_MAX) */
  maxTradeStable?: bigint
}

export interface VerifiedRouterTx {
  action: RouterAction
  args: RouterArgs[RouterAction]
  /** the only request to send, rebuilt from the verified fields */
  request: SendRequest
  blockNumber: bigint | null
  /**
   * Never thrown: an exit (a redeem or a switch's sells) that sells an asset worth less than `minLegStable` is
   * allowed, with code LEG_BELOW_MIN here (the leg may still fail the oracle floor; leaving it in the wallet is safe)
   */
  warnings: RouterWarning[]
}

export interface RouterWarning {
  code: ErrorCode | WarningCode
  message: string
  details: Record<string, unknown>
}

const s = (x: bigint) => x.toString()
const no = (code: ErrorCode, message: string, details?: Record<string, unknown>): never => {
  throw new NexouraSdkError(code, message, details)
}
const must = <T>(r: ReadResult, what: string): T => (r.ok ? (r.result as T) : no('UPSTREAM_RPC_UNAVAILABLE', `${what} did not answer`))

type RawLeg = Parameters<typeof toLeg>[0]

/** Every min >= max(floorOut now, own quote less maxSlippageBps, 1); a non-Ok leg fails with its status code. */
async function checkMins(client: ReadClient, m: RouterManifest, side: string, legs: Leg[], mins: readonly bigint[], maxSlip: number, blockNumber: bigint) {
  const quoted = await quoteLegs(client, m, legs, { blockNumber })
  legs.forEach((leg, i) => {
    const asset = isAddressEqual(leg.tokenIn, m.usdg.address) ? leg.tokenOut : leg.tokenIn
    if (leg.status !== 'Ok') {
      const c = statusToCode(leg.status)
      no(c === 'OK' ? 'UNKNOWN_STATUS' : c, `${side}[${i}]: the price guard refuses ${asset}`, { side, index: i, asset })
    }
    const q = quoted[i]
    if (q.quoteError || q.quoterOut === null) no('QUOTER_UNAVAILABLE', `${side}[${i}]: no own quote for ${asset}`, { side, index: i, asset })
    const own = ((q.quoterOut as bigint) * BigInt(10_000 - maxSlip)) / 10_000n
    let need = leg.floorOut > own ? leg.floorOut : own
    if (need < 1n) need = 1n
    if (mins[i] < need) no('MIN_OUT_TOO_LOW', `${side}[${i}]: min ${s(mins[i])} is below ${s(need)}`, { side, index: i, asset, minOut: s(mins[i]), required: s(need) })
  })
}

const sameSet = (a: readonly Address[], b: readonly Address[]) => {
  const x = new Set(a.map((t) => getAddress(t)))
  const y = new Set(b.map((t) => getAddress(t)))
  return x.size === y.size && a.length === x.size && b.length === y.size && [...x].every((t) => y.has(t))
}

/** the same addresses in the same order (a recipe's assets pair with its weights by index) */
const sameOrder = (a: readonly Address[], b: unknown): boolean =>
  Array.isArray(b) && a.length === b.length && a.every((x, i) => typeof b[i] === 'string' && isAddress(b[i] as string, { strict: false }) && isAddressEqual(x, b[i] as Address))
const sameNumbers = (a: readonly (number | bigint)[], b: unknown): boolean => Array.isArray(b) && a.length === b.length && a.every((x, i) => typeof b[i] === 'number' && Number(x) === b[i])

const isUint = (v: unknown): v is bigint => typeof v === 'bigint' && v >= 0n && v <= maxUint256
/** amounts given in the intent, index-aligned with `keys`: every pair (asset, amount) must match `want` exactly */
const sameAmounts = (got: readonly { asset: Address; amount: bigint }[], keys: readonly Address[], want: unknown): boolean =>
  Array.isArray(want) &&
  want.length === keys.length &&
  want.every(isUint) &&
  got.every(({ asset, amount }) => {
    const j = keys.findIndex((y) => isAddressEqual(y, asset))
    return j >= 0 && want[j] === amount
  })

/**
 * Verifies one router-stack call: quote expiry, chain, from, value, gas, allowlist and canonical encoding (the engine's
 * mint selectors: LEGACY_STACK_EXIT_ONLY), `to` pinning, intent, deadline, then online: recipe usability and
 * membership, balances, maxTradeStable, and every min against the floor and the own quote. A standalone approve needs
 * an `approve` intent (token and exact amount); inside verifyRouterBatch an approve is checked against the call it
 * pays for.
 */
export async function verifyRouterTx(t: TxLike, ctx: RouterVerifyContext): Promise<VerifiedRouterTx> {
  return verifyOne(t, ctx, undefined)
}

/** `paired`: the exact amount the batch's call pulls of the approved token (set by verifyRouterBatch only). */
async function verifyOne(t: TxLike, ctx: RouterVerifyContext, paired: bigint | undefined): Promise<VerifiedRouterTx> {
  const m = ctx.manifest
  const maxSlip = ctx.maxSlippageBps ?? 100
  const maxDeadline = BigInt(ctx.maxDeadlineSeconds ?? 900)
  if (!Number.isInteger(maxSlip) || maxSlip < 1 || maxSlip > 1000) no('ARGS_INVALID', 'maxSlippageBps must be 1..1000')
  if (ctx.quoteExpiresAt !== undefined && ctx.now > ctx.quoteExpiresAt) no('QUOTE_EXPIRED', 'the quote has expired')
  if (t.chainId !== ctx.expectedChainId || ctx.expectedChainId !== m.chainId) no('TX_CHAIN_MISMATCH', `transaction chain ${t.chainId}, manifest ${m.chainId}`)
  if (ctx.client && (await ctx.client.getChainId()) !== m.chainId) no('TX_CHAIN_MISMATCH', 'the RPC is another chain')
  if (typeof t.from !== 'string' || !isAddress(t.from, { strict: false }) || !isAddressEqual(t.from, ctx.expectedFrom)) no('TX_FROM_MISMATCH', 'the transaction is not from the expected account')
  const from = getAddress(t.from)
  if ((t.value ?? 0n) !== 0n) no('TX_VALUE_NONZERO', 'the transaction sends native value')
  if (t.gas !== undefined && (typeof t.gas !== 'bigint' || t.gas < 1n)) no('ARGS_INVALID', 'gas must be a positive bigint', { field: 'gas' })
  const { action, args } = decodeRouterTx(t)
  const to = getAddress(t.to)
  // to pinning
  if (action === 'approve') {
    const a = args as RouterArgs['approve']
    if (!isAddressEqual(to, m.usdg.address) && !m.assets.some((x) => isAddressEqual(x.address, to))) no('TX_TO_NOT_PINNED', 'approve of a token that is not USDG or a manifest asset', { target: 'token' })
    if (!isAddressEqual(a.spender, m.contracts.portfolioRouter)) no('APPROVAL_NOT_EXACT', 'the spender is not the router', { reason: 'spender' })
    if (a.amount === maxUint256) no('APPROVAL_NOT_EXACT', 'unlimited approval', { reason: 'unlimited' })
  } else if (action === 'mint' || action === 'rebalance' || action === 'redeem') {
    if (!isAddressEqual(to, m.contracts.portfolioRouter)) no('TX_TO_NOT_PINNED', `${action} must be sent to the manifest router`, { target: 'router' })
  } else if (!isAddressEqual(to, m.contracts.recipeRegistry)) no('TX_TO_NOT_PINNED', `${action} must be sent to the manifest registry`, { target: 'registry' })
  // intent
  const e = ctx.expect
  if (!e || typeof e !== 'object') no('TX_INTENT_MISMATCH', 'no expected intent given (ctx.expect)')
  if (action !== 'approve' && e.action !== action) no('TX_INTENT_MISMATCH', `the transaction is ${action}, ${e.action} was asked for`, { field: 'action' })
  const diff = (field: string, ok: boolean) => {
    if (!ok) no('TX_INTENT_MISMATCH', `${action}: ${field} differs from the request`, { field })
  }
  if (action === 'mint' && e.action === 'mint') {
    const a = args as RouterArgs['mint']
    diff('recipeId', a.recipeId === e.recipeId)
    diff('stableIn', a.stableIn === e.stableIn)
  } else if (action === 'rebalance' && e.action === 'rebalance') {
    const a = args as RouterArgs['rebalance']
    diff('fromRecipeId', a.fromRecipeId === e.fromRecipeId)
    diff('toRecipeId', a.toRecipeId === e.toRecipeId)
    diff('sells', sameSet(a.sells.map((l) => l.asset), e.sells))
    diff('buys', sameSet(a.buys.map((l) => l.asset), e.buys))
    if (e.sellAmounts !== undefined) diff('sellAmounts', sameAmounts(a.sells, e.sells, e.sellAmounts))
    if (e.maxTradeStable !== undefined) diff('maxTradeStable', isUint(e.maxTradeStable))
  } else if (action === 'redeem' && e.action === 'redeem') {
    const a = args as RouterArgs['redeem']
    diff('assets', sameSet(a.assets, e.assets))
    // the amounts are required: without them an API could inflate a sell up to the wallet's balance
    diff('amounts', sameAmounts(a.assets.map((asset, i) => ({ asset, amount: a.amounts[i] })), e.assets, e.amounts))
  } else if (action === 'createRecipe' && e.action === 'createRecipe') {
    // every field from your own user's input (never echoed from an API response)
    const a = args as RouterArgs['createRecipe']
    const g = typeof e.symbol === 'object' && e.symbol !== null && (e.symbol as { generated?: unknown }).generated === true
    if (g) diff('symbol', isGeneratedSymbol(a.symbol) && e.isPublic === false)
    else diff('symbol', typeof e.symbol === 'string' && a.symbol === e.symbol)
    diff('name', typeof e.name === 'string' && a.name === e.name)
    diff('assets', sameOrder(a.assets, e.assets))
    diff('weightsBps', sameNumbers(a.weightsBps, e.weightsBps))
    diff('isPublic', typeof e.isPublic === 'boolean' && a.isPublic === e.isPublic)
    checkGeneratedPrivate(a.symbol, a.isPublic)
    checkRouterRecipeAssets(m, a.assets, a.weightsBps, { allowEquity: ctx.allowEquity })
  } else if (action === 'publishVersion' && e.action === 'publishVersion') {
    const a = args as RouterArgs['publishVersion']
    diff('seriesId', isUint(e.seriesId) && a.seriesId === e.seriesId)
    diff('assets', sameOrder(a.assets, e.assets))
    diff('weightsBps', sameNumbers(a.weightsBps, e.weightsBps))
    checkRouterRecipeAssets(m, a.assets, a.weightsBps, { allowEquity: ctx.allowEquity })
  } else if (action === 'setVisibility' && e.action === 'setVisibility') {
    const a = args as RouterArgs['setVisibility']
    diff('seriesId', isUint(e.seriesId) && a.seriesId === e.seriesId)
    diff('isPublic', typeof e.isPublic === 'boolean' && a.isPublic === e.isPublic)
  } else if (action === 'approve') {
    const a = args as RouterArgs['approve']
    let want = paired
    if (want === undefined) {
      // a standalone approve: only against an approve intent naming the token and the exact amount
      if (e.action !== 'approve') no('APPROVAL_NOT_EXACT', `a standalone approve needs an approve intent (token, amount), not ${e.action}; or verify it with verifyRouterBatch`, { reason: 'unpaired' })
      const x = e as Extract<RouterIntent, { action: 'approve' }>
      if (typeof x.token !== 'string' || !isAddress(x.token, { strict: false }) || !isAddressEqual(x.token, a.token)) no('TX_INTENT_MISMATCH', 'approve: token differs from the request', { field: 'token' })
      want = isUint(x.amount) ? x.amount : no('TX_INTENT_MISMATCH', 'approve: amount is not a bigint', { field: 'amount' })
    }
    if (a.amount !== want) no('APPROVAL_NOT_EXACT', `approval ${s(a.amount)} is not the expected ${s(want as bigint)}`, { reason: 'amount' })
  }
  if (action === 'approve') return { action, args, request: { chainId: m.chainId, from, to, data: encodeRouterCall(action, args as never), value: 0n, ...(t.gas !== undefined ? { gas: t.gas } : {}) }, blockNumber: null, warnings: [] }
  const routed = action === 'mint' || action === 'rebalance' || action === 'redeem'
  if (routed) {
    const dl = (args as { deadline: bigint }).deadline
    if (dl <= ctx.now || dl > ctx.now + maxDeadline) no('DEADLINE_OUT_OF_RANGE', `deadline ${s(dl)} is outside (${s(ctx.now)}, ${s(ctx.now + maxDeadline)}]`, { deadline: s(dl) })
  }
  const request: SendRequest = { chainId: m.chainId, from, to, data: encodeRouterCall(action, args as never), value: 0n, ...(t.gas !== undefined ? { gas: t.gas } : {}) }
  if (!routed) return { action, args, request, blockNumber: null, warnings: [] }
  const client = ctx.client ?? no('VERIFY_NEEDS_CLIENT', `${action} can only be verified with an RPC client`)
  const run = async (blockNumber: bigint): Promise<VerifiedRouterTx> => {
    const warnings = await checkOnline(client, m, action, args, from, maxSlip, blockNumber, e.action === 'rebalance' ? e.maxTradeStable : undefined, { allowEquity: ctx.allowEquity === true, minLegStable: ctx.minLegStable, maxTradeStable: ctx.maxTradeStable })
    return { action, args, request, blockNumber, warnings }
  }
  return ctx.blockNumber !== undefined ? run(ctx.blockNumber) : withPinnedBlock(client, run)
}

const rCall = (m: RouterManifest, functionName: string, args: readonly unknown[]): ReadCall => ({ address: m.contracts.portfolioRouter, abi: routerAbi, functionName, args })
const regCall = (m: RouterManifest, functionName: string, args: readonly unknown[]): ReadCall => ({ address: m.contracts.recipeRegistry, abi: recipeRegistryAbi as unknown as Abi, functionName, args })
const balCall = (token: Address, who: Address): ReadCall => ({ address: token, abi: erc20Abi as unknown as Abi, functionName: 'balanceOf', args: [who] })

interface Limits {
  allowEquity: boolean
  minLegStable?: bigint
  maxTradeStable?: bigint
}

/** a bought asset must be a manifest asset, and not a stock token unless allowEquity */
const checkBuyAsset = (m: RouterManifest, asset: Address, side: string, i: number, lim: Limits) => {
  const x = m.assets.find((y) => isAddressEqual(y.address, asset))
  if (!x) no('ASSET_NOT_IN_CATALOG', `${side}[${i}]: ${asset} is not a manifest asset`, { side, index: i, asset })
  if (x!.equity === true && !lim.allowEquity) no('EQUITY_NOT_ALLOWED', `${side}[${i}]: ${asset} is a stock token (pass allowEquity to accept it)`, { side, index: i, asset, reason: 'equity' })
}
const optUint = (v: bigint | undefined, field: string) => {
  if (v !== undefined && !isUint(v)) no('ARGS_INVALID', `${field} must be a bigint`, { field })
}

async function checkOnline(client: ReadClient, m: RouterManifest, action: RouterAction, args: RouterArgs[RouterAction], from: Address, maxSlip: number, blockNumber: bigint, maxTradeStable: bigint | undefined, lim: Limits): Promise<RouterWarning[]> {
  const o = { blockNumber, multicall3: m.multicall3 }
  const warnings: RouterWarning[] = []
  // exits are never refused for size: a sell under the minimum leg is a warning (it may still fail the oracle floor)
  const dustSell = (side: string, i: number, asset: Address, fairOut: bigint) =>
    warnings.push({
      code: 'LEG_BELOW_MIN',
      message: `${side}[${i}] ${asset} is worth ${s(fairOut)} USDG, below the minimum leg ${s(lim.minLegStable!)}: it may fail the oracle floor; leaving it in the wallet is safe`,
      details: { side, index: i, asset, fairOut: s(fairOut), minLegStable: s(lim.minLegStable!), reason: 'below-min-leg' },
    })
  optUint(lim.minLegStable, 'minLegStable')
  optUint(lim.maxTradeStable, 'maxTradeStable')
  if (action === 'mint') {
    const a = args as RouterArgs['mint']
    const r = await readMany(client, [regCall(m, 'canUse', [a.recipeId, from]), regCall(m, 'creationAndMintPaused', []), rCall(m, 'previewMint', [a.recipeId, a.stableIn])], o)
    if (!must<boolean>(r[0], 'canUse()')) no('RECIPE_NOT_USABLE', `recipe ${s(a.recipeId)} is not usable by ${from}`)
    if (must<boolean>(r[1], 'creationAndMintPaused()')) no('CREATION_PAUSED', 'creation and minting are paused')
    const legs = must<RawLeg[]>(r[2], 'previewMint()').map(toLeg)
    if (a.minOuts.length !== legs.length) no('ARGS_INVALID', `${legs.length} recipe assets, ${a.minOuts.length} mins`, { field: 'minOuts' })
    legs.forEach((l, i) => {
      checkBuyAsset(m, l.tokenOut, 'legs', i, lim)
      if (lim.minLegStable !== undefined && l.amountIn < lim.minLegStable) no('LEG_BELOW_MIN', `legs[${i}] gets ${s(l.amountIn)} USDG, below the minimum leg ${s(lim.minLegStable)}`, { index: i, asset: l.tokenOut, minLegStable: s(lim.minLegStable) })
    })
    if (lim.maxTradeStable !== undefined && a.stableIn > lim.maxTradeStable) no('TRADE_ABOVE_MAX', `stableIn ${s(a.stableIn)} is above the maximum trade ${s(lim.maxTradeStable)}`, { maxTradeStable: s(lim.maxTradeStable) })
    await checkMins(client, m, 'minOuts', legs, a.minOuts, maxSlip, blockNumber)
    return warnings
  }
  if (action === 'redeem') {
    const a = args as RouterArgs['redeem']
    const r = await readMany(client, [...a.assets.map((x, i) => rCall(m, 'previewSell', [x, a.amounts[i]])), ...a.assets.map((x) => balCall(x, from))], o)
    const legs = a.assets.map((x, i) => toLeg(must<RawLeg>(r[i], `previewSell(${x})`)))
    a.assets.forEach((x, i) => {
      const bal = must<bigint>(r[a.assets.length + i], `balanceOf(${x})`)
      if (a.amounts[i] > bal) no('ARGS_INVALID', `redeem sells ${s(a.amounts[i])} of ${x}, the wallet holds ${s(bal)}`, { field: 'amounts', index: i, asset: x, reason: 'exceeds-balance' })
      if (legs[i].status === 'NoRoute') no('NO_ROUTE', `${x} has no route: it cannot be sold through the router`, { asset: x })
      if (lim.minLegStable !== undefined && legs[i].status === 'Ok' && legs[i].fairOut < lim.minLegStable) dustSell('assets', i, x, legs[i].fairOut)
    })
    await checkMins(client, m, 'minOuts', legs, a.minOuts, maxSlip, blockNumber)
    return warnings
  }
  const a = args as RouterArgs['rebalance']
  const calls: ReadCall[] = [
    regCall(m, 'recipeAssets', [a.fromRecipeId]),
    regCall(m, 'recipeAssets', [a.toRecipeId]),
    regCall(m, 'canUse', [a.toRecipeId, from]),
    ...a.sells.map((l) => rCall(m, 'previewSell', [l.asset, l.amount])),
    ...a.buys.map((l) => rCall(m, 'previewBuy', [l.asset, l.amount])),
    ...a.sells.map((l) => balCall(l.asset, from)),
  ]
  const r = await readMany(client, calls, o)
  const fromAssets = a.sells.length ? (must<readonly [Address[], number[]]>(r[0], 'recipeAssets(from)')[0] as Address[]) : []
  const toAssets = a.buys.length ? (must<readonly [Address[], number[]]>(r[1], 'recipeAssets(to)')[0] as Address[]) : []
  if (a.buys.length && !must<boolean>(r[2], 'canUse()')) no('RECIPE_NOT_USABLE', `recipe ${s(a.toRecipeId)} is not usable by ${from}`)
  a.sells.forEach((l, i) => {
    // a sell must be in fromRecipe; an asset delisted from it leaves through redeem
    if (!fromAssets.some((x) => isAddressEqual(x, l.asset))) no('ASSET_NOT_IN_RECIPE', `sells[${i}]: ${l.asset} is not in recipe ${s(a.fromRecipeId)}; sell it through redeem`, { side: 'sells', index: i, asset: l.asset })
    const bal = must<bigint>(r[3 + a.sells.length + a.buys.length + i], `balanceOf(${l.asset})`)
    if (l.amount > bal) no('ARGS_INVALID', `sells[${i}] sells ${s(l.amount)} of ${l.asset}, the wallet holds ${s(bal)}`, { field: 'sells', index: i, reason: 'exceeds-balance' })
  })
  a.buys.forEach((l, i) => {
    if (!toAssets.some((x) => isAddressEqual(x, l.asset))) no('ASSET_NOT_IN_RECIPE', `buys[${i}]: ${l.asset} is not in recipe ${s(a.toRecipeId)}`, { side: 'buys', index: i, asset: l.asset })
  })
  // no new money: the buys must fit within the sells' minimums (the router refuses buys beyond the proceeds)
  const spend = a.buys.reduce((x, l) => x + l.amount, 0n)
  const minsOut = a.sells.reduce((x, l) => x + l.minOut, 0n)
  if (spend > minsOut) no('NEW_MONEY_REFUSED', `the buys spend ${s(spend)} USDG, more than the sells' minimums ${s(minsOut)}`, { spend: s(spend), budget: s(minsOut) })
  const sl = a.sells.map((_, i) => toLeg(must<RawLeg>(r[3 + i], 'previewSell()')))
  const bl = a.buys.map((_, i) => toLeg(must<RawLeg>(r[3 + a.sells.length + i], 'previewBuy()')))
  a.buys.forEach((l, i) => {
    checkBuyAsset(m, l.asset, 'buys', i, lim)
    if (lim.minLegStable !== undefined && l.amount < lim.minLegStable) no('LEG_BELOW_MIN', `buys[${i}] spends ${s(l.amount)} USDG, below the minimum leg ${s(lim.minLegStable)}`, { side: 'buys', index: i, asset: l.asset })
  })
  if (lim.maxTradeStable !== undefined && spend > lim.maxTradeStable) no('TRADE_ABOVE_MAX', `the buys spend ${s(spend)} USDG, above the maximum trade ${s(lim.maxTradeStable)}`, { spend: s(spend), maxTradeStable: s(lim.maxTradeStable) })
  if (lim.minLegStable !== undefined)
    sl.forEach((l, i) => {
      if (l.status === 'Ok' && l.fairOut < lim.minLegStable!) dustSell('sells', i, a.sells[i].asset, l.fairOut)
    })
  if (maxTradeStable !== undefined) {
    // as verifyTx: the sells' value at oracle prices (previewSell fairOut) must not exceed the cap
    const traded = sl.reduce((x, l) => x + l.fairOut, 0n)
    if (traded > maxTradeStable) no('TX_INTENT_MISMATCH', `the sells trade ${s(traded)} USDG at oracle value, more than maxTradeStable ${s(maxTradeStable)}`, { field: 'maxTradeStable', traded: s(traded), maxTradeStable: s(maxTradeStable) })
  }
  await checkMins(client, m, 'sells', sl, a.sells.map((l) => l.minOut), maxSlip, blockNumber)
  await checkMins(client, m, 'buys', bl, a.buys.map((l) => l.minOut), maxSlip, blockNumber)
  return warnings
}

/**
 * Verifies an EIP-5792 batch (wallet_sendCalls) for one router call: exactly one exact approve per token the call
 * pulls (spender the router, amount the pull, to the token), in any order, followed by the call; nothing else.
 * A single registry call, or a router call alone (approvals already in place), is also accepted. All steps are checked
 * at one pinned block. Send each result's `request` in this order.
 */
export async function verifyRouterBatch(calls: readonly TxLike[], ctx: RouterVerifyContext): Promise<VerifiedRouterTx[]> {
  if (!Array.isArray(calls) || calls.length < 1 || calls.length > ROUTER_MAX_LEGS + 1) no('TX_INTENT_MISMATCH', `a batch is 1..${ROUTER_MAX_LEGS + 1} calls`, { field: 'calls' })
  const decoded = calls.map((c) => decodeRouterTx(c))
  const last = decoded[decoded.length - 1]
  if (last.action === 'approve') no('TX_INTENT_MISMATCH', 'a batch must end with the call its approvals pay for', { index: calls.length - 1 })
  decoded.slice(0, -1).forEach((d, i) => {
    if (d.action !== 'approve') no('TX_INTENT_MISMATCH', `call ${i} is ${d.action}: only approvals may precede the router call`, { index: i })
  })
  const pulls = routerPulls(ctx.manifest, last.action, last.args)
  if (calls.length > 1) {
    if (last.action !== 'mint' && last.action !== 'rebalance' && last.action !== 'redeem') no('TX_INTENT_MISMATCH', `an approve cannot pay for ${last.action}`)
    const seen = new Set<Address>()
    decoded.slice(0, -1).forEach((d, i) => {
      const a = d.args as RouterArgs['approve']
      const token = getAddress(a.token)
      if (seen.has(token)) no('APPROVAL_NOT_EXACT', `call ${i} approves ${token} twice`, { index: i, reason: 'duplicate' })
      seen.add(token)
      const want = pulls.get(token)
      if (want === undefined) no('APPROVAL_NOT_EXACT', `call ${i} approves ${token}, which the call does not pull`, { index: i, reason: 'unpaired' })
      if (a.amount !== want) no('APPROVAL_NOT_EXACT', `call ${i} approves ${s(a.amount)} of ${token}, the call pulls ${s(want as bigint)}`, { index: i, reason: 'amount' })
    })
    if (seen.size !== pulls.size) no('APPROVAL_NOT_EXACT', `the batch approves ${seen.size} of the ${pulls.size} tokens the call pulls`, { reason: 'missing' })
  }
  const run = async (blockNumber: bigint | undefined) => {
    const c = blockNumber === undefined ? ctx : { ...ctx, blockNumber }
    const out: VerifiedRouterTx[] = []
    for (let i = 0; i < calls.length; i++) {
      const d = decoded[i]
      const paired = d.action === 'approve' ? pulls.get(getAddress((d.args as RouterArgs['approve']).token)) : undefined
      out.push(await verifyOne(calls[i], c, paired))
    }
    return out
  }
  if (!ctx.client || ctx.blockNumber !== undefined) return run(ctx.blockNumber)
  return withPinnedBlock(ctx.client, (b) => run(b))
}

/** the registry reads of `read` need only the registry's address: a view of a router manifest for them */
const registryView = (m: RouterManifest): Manifest => ({ contracts: { recipeRegistry: m.contracts.recipeRegistry } }) as unknown as Manifest

/**
 * Reads through the router stack (previews at a pinned block): the legs a mint, a sell or a buy would run now; and the
 * router registry's recipes, read on your own RPC.
 */
export const routerRead = {
  /** A recipe of the router registry with its series data (an unknown id: RECIPE_NOT_FOUND). */
  async recipe(client: ReadClient, m: RouterManifest, recipeId: bigint, o: { blockNumber?: bigint } = {}): Promise<RecipeView> {
    return engineRead.recipe(client, registryView(m), recipeId, o)
  },
  /** A router recipe's assets and weights, in the registry's order (an unknown id: RECIPE_NOT_FOUND). */
  async recipeAssets(client: ReadClient, m: RouterManifest, recipeId: bigint, o: { blockNumber?: bigint } = {}): Promise<{ asset: Address; weightBps: number }[]> {
    return engineRead.recipeAssets(client, registryView(m), recipeId, o)
  },
  async previewMint(client: ReadClient, m: RouterManifest, recipeId: bigint, stableIn: bigint, o: { blockNumber?: bigint } = {}): Promise<Leg[]> {
    const [r] = await readMany(client, [rCall(m, 'previewMint', [recipeId, stableIn])], { ...o, multicall3: null })
    return must<RawLeg[]>(r, 'previewMint()').map(toLeg)
  },
  async previewSell(client: ReadClient, m: RouterManifest, asset: Address, amountIn: bigint, o: { blockNumber?: bigint } = {}): Promise<Leg> {
    const [r] = await readMany(client, [rCall(m, 'previewSell', [asset, amountIn])], { ...o, multicall3: null })
    return toLeg(must<RawLeg>(r, 'previewSell()'))
  },
  async previewBuy(client: ReadClient, m: RouterManifest, asset: Address, stableIn: bigint, o: { blockNumber?: bigint } = {}): Promise<Leg> {
    const [r] = await readMany(client, [rCall(m, 'previewBuy', [asset, stableIn])], { ...o, multicall3: null })
    return toLeg(must<RawLeg>(r, 'previewBuy()'))
  },
}

/** Uniswap periphery's PeripheryImmutableState (QuoterV2 and SwapRouter02 both expose it) */
const peripheryAbi = parseAbi(['function factory() view returns (address)'])
const kindOf = (k: string) => stringToHex(k, { size: 32 }).toLowerCase()

interface Binding {
  binding: string
  call: ReadCall
  ok: (v: unknown) => boolean
}

/**
 * Cross-checks every binding of a router manifest on chain (one block): eth_chainId; router.registry/oracle/stable;
 * registry.engine (the router), registry.oracle/stable; oracle.factory (the registry); USDG decimals;
 * registry.isAdapter and adapter.kind per adapter; a uniswap-v3 adapter's QuoterV2 quotes on the same factory as the
 * adapter's SwapRouter02 (quoter.factory == router().factory); a uniswap-v4 adapter's poolManager and its V4Quoter's
 * poolManager; per manifest asset router.inUniverse, router.isEquity == equity and decimals; a Multicall3, when the
 * manifest names one, answers aggregate3. MANIFEST_MISMATCH with details.bindings (all that failed) and
 * details.binding (the first). Not checked: the asset symbols (display only) and that the list is the whole universe
 * (an asset left out of the manifest is never quoted).
 */
export async function assertRouterManifestOnChain(client: ReadClient, m: RouterManifest, o: { blockNumber?: bigint } = {}): Promise<void> {
  const chainId = await client.getChainId()
  if (chainId !== m.chainId) throw new NexouraSdkError('MANIFEST_MISMATCH', `the RPC is chain ${chainId}, the router manifest ${m.chainId}`, { binding: 'chainId', bindings: ['chainId'] })
  const { recipeRegistry: registry, portfolioRouter: router, chainlinkOracle: oracle } = m.contracts
  const eq = (a: Address) => (v: unknown) => typeof v === 'string' && isAddress(v, { strict: false }) && isAddressEqual(v as Address, a)
  const call = (address: Address, abi: unknown, functionName: string, args: unknown[] = []): ReadCall => ({ address, abi: abi as Abi, functionName, args })
  const checks: Binding[] = [
    { binding: 'router.registry', call: call(router, portfolioRouterAbi, 'registry'), ok: eq(registry) },
    { binding: 'router.oracle', call: call(router, portfolioRouterAbi, 'oracle'), ok: eq(oracle) },
    { binding: 'router.stable', call: call(router, portfolioRouterAbi, 'stable'), ok: eq(m.usdg.address) },
    { binding: 'registry.engine', call: call(registry, recipeRegistryAbi, 'engine'), ok: eq(router) },
    { binding: 'registry.oracle', call: call(registry, recipeRegistryAbi, 'oracle'), ok: eq(oracle) },
    { binding: 'registry.stable', call: call(registry, recipeRegistryAbi, 'stable'), ok: eq(m.usdg.address) },
    { binding: 'oracle.factory', call: call(oracle, chainlinkOracleAbi, 'factory'), ok: eq(registry) },
    { binding: 'usdg.decimals', call: call(m.usdg.address, erc20Abi, 'decimals'), ok: (v) => Number(v) === m.usdg.decimals },
    ...m.adapters.map((a) => ({ binding: `registry.isAdapter(${getAddress(a.address)})`, call: call(registry, recipeRegistryAbi, 'isAdapter', [a.address]), ok: (v: unknown) => v === true })),
    ...m.adapters.flatMap((a): Binding[] => {
      const at = getAddress(a.address)
      const kind = (want: string) => (v: unknown) => typeof v === 'string' && v.toLowerCase() === kindOf(want)
      if (a.kind === 'uniswap-v4')
        return [
          { binding: `adapter.kind(${at})`, call: call(at, uniswapV4AdapterAbi, 'kind'), ok: kind('UNISWAP_V4') },
          { binding: `adapter.poolManager(${at})`, call: call(at, uniswapV4AdapterAbi, 'poolManager'), ok: eq(a.poolManager) },
          { binding: `v4Quoter.poolManager(${getAddress(a.quoter)})`, call: call(a.quoter, v4QuoterAbi, 'poolManager'), ok: eq(a.poolManager) },
        ]
      return [{ binding: `adapter.kind(${at})`, call: call(at, uniswapV3AdapterAbi, 'kind'), ok: kind('UNISWAP_V3') }]
    }),
    ...m.assets.flatMap((x): Binding[] => {
      const at = getAddress(x.address)
      return [
        { binding: `router.inUniverse(${at})`, call: call(router, portfolioRouterAbi, 'inUniverse', [at]), ok: (v) => v === true },
        { binding: `router.isEquity(${at})`, call: call(router, portfolioRouterAbi, 'isEquity', [at]), ok: (v) => v === x.equity },
        { binding: `asset.decimals(${at})`, call: call(at, erc20Abi, 'decimals'), ok: (v) => Number(v) === x.decimals },
      ]
    }),
  ]
  if (m.multicall3) {
    // a Multicall3 that answers: one aggregate3 of router.registry() must return the registry
    const want = encodeFunctionResult({ abi: routerAbi, functionName: 'registry', result: registry }).toLowerCase()
    const probe = [{ target: router, allowFailure: false, callData: encodeFunctionData({ abi: routerAbi, functionName: 'registry', args: [] }) }]
    checks.push({
      binding: 'multicall3',
      call: call(m.multicall3, multicall3Abi, 'aggregate3', [probe]),
      ok: (v) => Array.isArray(v) && v.length === 1 && (v[0] as { success?: unknown }).success === true && String((v[0] as { returnData?: unknown }).returnData).toLowerCase() === want,
    })
  }
  // a uniswap-v3 adapter: its SwapRouter02 and the manifest's QuoterV2 must quote on one factory
  const v3 = m.adapters.filter((a) => a.kind === 'uniswap-v3')
  const pre = v3.flatMap((a) => [call(a.address, uniswapV3AdapterAbi, 'router'), call(a.quoter, peripheryAbi, 'factory')])
  const results = await readMany(client, [...checks.map((c) => c.call), ...pre], { blockNumber: o.blockNumber, multicall3: null })
  const failed = checks.filter((c, i) => !results[i].ok || !c.ok(results[i].result))
  const base = checks.length
  const second: { binding: string; call: ReadCall; quoterFactory: unknown }[] = []
  v3.forEach((a, i) => {
    const r = results[base + 2 * i]
    const q = results[base + 2 * i + 1]
    const binding = `quoter.factory(${getAddress(a.quoter)}) == adapter.router().factory`
    if (!r.ok || !q.ok || typeof r.result !== 'string' || typeof q.result !== 'string') failed.push({ binding, call: pre[0], ok: () => false })
    else second.push({ binding, call: call(r.result as Address, peripheryAbi, 'factory'), quoterFactory: q.result })
  })
  if (second.length) {
    const r2 = await readMany(client, second.map((x) => x.call), { blockNumber: o.blockNumber, multicall3: null })
    second.forEach((x, i) => {
      if (!r2[i].ok || typeof r2[i].result !== 'string' || !isAddressEqual(r2[i].result as Address, x.quoterFactory as Address)) failed.push({ binding: x.binding, call: x.call, ok: () => false })
    })
  }
  if (failed.length) {
    const bindings = failed.map((f) => f.binding)
    throw new NexouraSdkError('MANIFEST_MISMATCH', `the chain does not match the router manifest: ${bindings.join(', ')}`, { binding: bindings[0], bindings })
  }
}
