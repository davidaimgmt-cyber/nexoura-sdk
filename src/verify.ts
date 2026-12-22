// verifyTx / verifySteps: verifies any transaction, whoever built it, before the user signs.
// Checks run in a fixed order and stop at the first failure. Online checks read the partner's own RPC through
// `client`; without one, only transactions with no portfolio target and no minimums pass (P9: fail closed).
import { getAddress, isAddressEqual, isAddress, maxUint256, type Address, type Hex } from 'viem'
import { allowedBySelector, type AllowedFunction, type Target } from './allowlist.js'
import { decodeAction, encodeAction, gasFloor, predictPortfolio } from './build.js'
import { NexouraSdkError, statusToCode, type ErrorCode, type WarningCode } from './error-codes.js'
import { quoteLegs } from './quote.js'
import { read, withPinnedBlock } from './read.js'
import type { Action, ActionArgs, Intent, Leg, Manifest, ReadClient, SendRequest, TxLike } from './types.js'
import { readMany, tryRead, type ReadCall, type ReadResult } from './call.js'
import { erc20Abi, portfolioAbi, recipeRegistryAbi } from './generated/abis.js'
import { BUNDLED_ROUTER_MANIFESTS } from './generated/manifests.js'
import type { Abi } from 'viem'

export const DEFAULT_MAX_SLIPPAGE_BPS = 100
export const DEFAULT_MAX_DEADLINE_SECONDS = 900

export interface VerifyContext {
  manifest: Manifest
  /** the partner's own RPC; required for portfolio targets and every transaction with minimums */
  client?: ReadClient
  expectedFrom: Address
  expectedChainId: number
  /** unix seconds */
  now: bigint
  /** a quote's expiry (unix seconds); verification fails after it */
  quoteExpiresAt?: bigint
  /** each min must be >= the own quote less this (default 100 bps) */
  maxSlippageBps?: number
  /** the deadline must be within now + this (default 900 s) */
  maxDeadlineSeconds?: number
  /** what was asked for (P1); mandatory for every action except approve */
  expect?: Intent
  /** the exact approve amount (verifySteps sets it from the paired action's stableIn) */
  approveAmount?: bigint
  /** pin the online reads to this block (default: a fresh block) */
  blockNumber?: bigint
  /**
   * SDK 0.3.0 (feature portfolio-router): the engine stack is exit-only, so createPortfolio, createPortfolioAndMint
   * and mint are refused (LEGACY_STACK_EXIT_ONLY); old portfolios still redeem, withdraw and rebalance. On by default
   * for every chain with a bundled router manifest; set it to force the rule (or false to keep the 0.2 behaviour
   * where no router is bundled).
   */
  legacyExitOnly?: boolean
}

const LEGACY_MINTS: ReadonlySet<Action> = new Set(['createPortfolio', 'createPortfolioAndMint', 'mint'])

export interface VerifiedTx {
  action: Action
  target: Target
  args: ActionArgs[Action]
  /**
   * The only request to send: chainId, from, to, the canonical calldata, value 0 and the gas limit,
   * rebuilt from the verified fields. Every other field of the input (type, nonce, fees, accessList,
   * authorizationList, input, ...) is dropped; never send the original object.
   */
  request: SendRequest
  /**
   * The portfolio this transaction acts on: the target of a portfolio call, mint's portfolio, or for
   * createPortfolio / createPortfolioAndMint the address predicted from the verified owner and salt; else null.
   */
  portfolio: Address | null
  warnings: WarningCode[]
  /** the gas floor of a redeem or withdrawBatch, else null */
  gasFloor: bigint | null
  /** the block the online checks read, or null offline */
  blockNumber: bigint | null
}

const OFFLINE_OK: ReadonlySet<Action> = new Set(['approve', 'createPortfolio', 'createRecipe', 'publishVersion', 'setVisibility'])
const HAS_DEADLINE: ReadonlySet<Action> = new Set(['createPortfolioAndMint', 'mint', 'redeem', 'rebalance'])

const no = (code: ErrorCode, message: string, details?: Record<string, unknown>): never => {
  throw new NexouraSdkError(code, message, details)
}

const s = (x: bigint) => x.toString()

/** Decodes against the allowlist and re-encodes byte for byte (TX_NOT_ALLOWLISTED, TX_NON_CANONICAL_ENCODING). */
export function decodeTx(tx: Pick<TxLike, 'to' | 'data'>): { entry: AllowedFunction; action: Action; args: ActionArgs[Action] } {
  const data = typeof tx.data === 'string' ? tx.data : ''
  if (!/^0x([0-9a-fA-F]{2})*$/.test(data) || data.length < 10) return no('TX_NOT_ALLOWLISTED', 'no function selector')
  const entry = allowedBySelector(data.slice(0, 10).toLowerCase() as Hex)
  if (!entry) return no('TX_NOT_ALLOWLISTED', `selector ${data.slice(0, 10)} is not allowlisted`, { selector: data.slice(0, 10).toLowerCase() })
  if (typeof tx.to !== 'string' || !isAddress(tx.to, { strict: false })) return no('TX_TO_NOT_PINNED', 'to is not an address')
  let args: ActionArgs[Action]
  try {
    args = decodeAction(entry, data as Hex, tx.to)
  } catch {
    return no('TX_NON_CANONICAL_ENCODING', `${entry.action}: calldata does not decode`)
  }
  let again: Hex
  try {
    again = encodeAction(entry.action, args as never)
  } catch {
    return no('TX_NON_CANONICAL_ENCODING', `${entry.action}: calldata does not re-encode`)
  }
  if (again !== data.toLowerCase()) return no('TX_NON_CANONICAL_ENCODING', `${entry.action}: calldata is not the canonical encoding (trailing bytes, dirty bits or odd offsets)`)
  return { entry, action: entry.action, args }
}

const sameAddr = (a: Address, b: Address) => isAddressEqual(a, b)
const sameList = (a: readonly Address[], b: readonly Address[]) => a.length === b.length && a.every((x, i) => sameAddr(x, b[i]))
const sameNums = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((x, i) => Number(x) === Number(b[i]))
const sameSet = (a: readonly Address[], b: readonly Address[]) => {
  const x = new Set(a.map((t) => getAddress(t)))
  const y = new Set(b.map((t) => getAddress(t)))
  return x.size === y.size && [...x].every((t) => y.has(t))
}

type FieldKind = 'uint' | 'address' | 'addresses' | 'weights' | 'bool' | 'string' | 'salt'

/**
 * The fields of each intent: required ones must be present with the right runtime type, optional ones
 * are checked when given (undefined counts as absent), any other field is refused. JS callers get the same checks as
 * typed ones.
 */
const INTENT_FIELDS: Record<Exclude<Action, 'approve'>, { required: Record<string, FieldKind>; optional: Record<string, FieldKind> }> = {
  createPortfolio: { required: { recipeId: 'uint' }, optional: { salt: 'salt' } },
  createPortfolioAndMint: { required: { recipeId: 'uint', stableIn: 'uint' }, optional: { salt: 'salt' } },
  mint: { required: { portfolio: 'address', stableIn: 'uint' }, optional: {} },
  redeem: { required: { portfolio: 'address' }, optional: { keepInKind: 'addresses' } },
  withdraw: { required: { portfolio: 'address', token: 'address', amount: 'uint' }, optional: {} },
  withdrawBatch: { required: { portfolio: 'address' }, optional: { tokens: 'addresses' } },
  rebalance: { required: { portfolio: 'address', targetRecipeId: 'uint' }, optional: { maxTradeStable: 'uint' } },
  createRecipe: { required: { symbol: 'string', name: 'string', assets: 'addresses', weightsBps: 'weights', isPublic: 'bool' }, optional: {} },
  publishVersion: { required: { seriesId: 'uint', assets: 'addresses', weightsBps: 'weights' }, optional: {} },
  setVisibility: { required: { seriesId: 'uint', isPublic: 'bool' }, optional: {} },
}

const isKind = (k: FieldKind, v: unknown): boolean => {
  switch (k) {
    case 'uint':
      return typeof v === 'bigint' && v >= 0n
    case 'address':
      return typeof v === 'string' && isAddress(v, { strict: false })
    case 'addresses':
      return Array.isArray(v) && v.every((x) => typeof x === 'string' && isAddress(x, { strict: false }))
    case 'weights':
      return Array.isArray(v) && v.every((x) => typeof x === 'number' && Number.isInteger(x))
    case 'bool':
      return typeof v === 'boolean'
    case 'string':
      return typeof v === 'string'
    case 'salt':
      return typeof v === 'string' && /^0x[0-9a-fA-F]{64}$/.test(v)
  }
}

/** The intent's shape (L-6): a known action, every required field with its type, no unknown field. */
function checkIntentShape(expect: unknown): Intent {
  if (!expect || typeof expect !== 'object') return no('TX_INTENT_MISMATCH', 'the expected intent is not an object', { field: 'action' })
  const e = expect as Record<string, unknown>
  // own properties only: an inherited name (`toString`, `__proto__`, `constructor`) is neither an action nor a field
  const spec = typeof e.action === 'string' && e.action !== 'approve' && Object.hasOwn(INTENT_FIELDS, e.action) ? INTENT_FIELDS[e.action as Exclude<Action, 'approve'>] : undefined
  if (!spec) return no('TX_INTENT_MISMATCH', `the expected intent has no known action (${String(e.action)})`, { field: 'action' })
  for (const [f, k] of Object.entries(spec.required)) if (!isKind(k, e[f])) no('TX_INTENT_MISMATCH', `${String(e.action)}: the expected intent's ${f} is missing or not a ${k}`, { field: f, reason: 'intent-field' })
  for (const [f, v] of Object.entries(e)) {
    if (f === 'action' || Object.hasOwn(spec.required, f)) continue
    if (!Object.hasOwn(spec.optional, f)) no('TX_INTENT_MISMATCH', `${String(e.action)}: unknown intent field ${f}`, { field: f, reason: 'intent-field' })
    if (v !== undefined && !isKind(spec.optional[f], v)) no('TX_INTENT_MISMATCH', `${String(e.action)}: the expected intent's ${f} is not a ${spec.optional[f]}`, { field: f, reason: 'intent-field' })
  }
  return expect as Intent
}

/** P1: the decoded transaction does what `expect` asked for (TX_INTENT_MISMATCH names the first differing field). */
function checkIntent(action: Action, a: ActionArgs[Action], expect: Intent | undefined): void {
  if (action === 'approve') return
  if (!expect) return no('TX_INTENT_MISMATCH', `${action}: no expected intent given (ctx.expect)`)
  const intent = checkIntentShape(expect)
  if (intent.action !== action) return no('TX_INTENT_MISMATCH', `the transaction is ${action}, ${intent.action} was asked for`, { field: 'action' })
  const diff = (field: string, ok: boolean) => {
    if (!ok) no('TX_INTENT_MISMATCH', `${action}: ${field} differs from the request`, { field })
  }
  const x = a as Record<string, unknown>
  const e = intent as Record<string, unknown>
  const spec = INTENT_FIELDS[action]
  // every required field is compared; optional ones when given (keepInKind and maxTradeStable are checked online)
  for (const f of [...Object.keys(spec.required), ...Object.keys(spec.optional)]) {
    if (e[f] === undefined || f === 'keepInKind' || f === 'maxTradeStable') continue
    const k = spec.required[f] ?? spec.optional[f]
    if (k === 'address') diff(f, sameAddr(x[f] as Address, e[f] as Address))
    else if (k === 'salt') diff(f, String(x[f]).toLowerCase() === String(e[f]).toLowerCase())
    else if (k === 'weights') diff(f, sameNums(x[f] as number[], e[f] as number[]))
    else if (k === 'addresses') diff(f, f === 'tokens' ? sameSet(x[f] as Address[], e[f] as Address[]) : sameList(x[f] as Address[], e[f] as Address[]))
    else diff(f, x[f] === e[f])
  }
}

const required = (leg: Leg, q: bigint, maxSlip: number): bigint => {
  const own = (q * BigInt(10_000 - maxSlip)) / 10_000n
  let r = leg.floorOut > own ? leg.floorOut : own
  if (r < 1n) r = 1n
  return r
}

/** Every min >= max(floorOut now, own quote less maxSlippageBps, 1) (MIN_OUT_TOO_LOW); a non-Ok leg fails with its code. */
async function checkMins(
  client: ReadClient,
  m: Manifest,
  side: string,
  legs: Leg[],
  mins: readonly bigint[],
  maxSlip: number,
  blockNumber: bigint,
  skip: (i: number) => 'check' | 'skip',
): Promise<void> {
  const quoted = await quoteLegs(client, m, legs.map((l, i) => (skip(i) === 'check' ? l : { ...l, amountIn: 0n })), { blockNumber })
  legs.forEach((leg, i) => {
    if (skip(i) === 'skip') return
    const asset = isAddressEqual(leg.tokenIn, m.usdg.address) ? leg.tokenOut : leg.tokenIn
    if (leg.status !== 'Ok') {
      const c = statusToCode(leg.status)
      no(c === 'OK' ? 'UNKNOWN_STATUS' : c, `${side}[${i}]: the price guard refuses ${asset}`, { side, index: i, asset })
    }
    const q = quoted[i]
    if (q.quoteError || q.quoterOut === null) no('QUOTER_UNAVAILABLE', `${side}[${i}]: no own quote for ${asset}`, { side, index: i, asset })
    const need = required(leg, q.quoterOut as bigint, maxSlip)
    if (mins[i] < need)
      no('MIN_OUT_TOO_LOW', `${side}[${i}]: min ${s(mins[i])} is below ${s(need)}`, { side, index: i, asset, minOut: s(mins[i]), required: s(need), floorOut: s(leg.floorOut), quoterOut: s(q.quoterOut as bigint) })
  })
}

/** P9: a portfolio target must be a canonical portfolio of `from` (engine.portfolioOf, never the clone's getters). */
async function checkPortfolio(client: ReadClient, m: Manifest, portfolio: Address, from: Address, blockNumber: bigint, field: string): Promise<void> {
  const info = await read.portfolioOf(client, m, portfolio, { blockNumber })
  if (!info) no('TX_TO_NOT_PINNED', `${field} ${portfolio} is not a portfolio of the canonical engine`, { field, reason: 'not-canonical' })
  else if (!isAddressEqual(info.owner, from)) no('TX_TO_NOT_PINNED', `${field} ${portfolio} belongs to another owner`, { field, reason: 'owner-mismatch' })
}

const mustRead = <T>(r: ReadResult, what: string): T => {
  if (!r.ok) no('UPSTREAM_RPC_UNAVAILABLE', `${what} did not answer`)
  return (r as { result: T }).result
}

/**
 * The rebalance's shape against the portfolio at the pinned block: each asset at most once per side,
 * none both sold and bought (churn), no sell above the live balance, the buys within the same budget quoteRebalance
 * uses (sum of the sell minimums, plus held USDG only when no gate applies: Portfolio.rebalance's netZero), and, when
 * the intent sets maxTradeStable, the sells' oracle value (previewSell fairOut) within it.
 */
async function checkRebalance(client: ReadClient, m: Manifest, a: ActionArgs['rebalance'], from: Address, sellLegs: readonly Leg[], expect: Intent | undefined, blockNumber: bigint): Promise<void> {
  const once = (side: 'sells' | 'buys', legs: ActionArgs['rebalance']['sells']) => {
    const seen = new Set<Address>()
    legs.forEach((l, i) => {
      const asset = getAddress(l.asset)
      if (seen.has(asset)) no('ARGS_INVALID', `${side}[${i}]: ${asset} is listed twice`, { field: side, index: i, asset, reason: 'duplicate' })
      seen.add(asset)
    })
    return seen
  }
  const sold = once('sells', a.sells)
  once('buys', a.buys).forEach((asset) => {
    if (sold.has(asset)) no('TX_INTENT_MISMATCH', `the rebalance sells and buys ${asset}`, { field: 'buys', asset, reason: 'churn' })
  })
  const calls: ReadCall[] = [
    { address: m.contracts.recipeRegistry, abi: recipeRegistryAbi as unknown as Abi, functionName: 'canUse', args: [a.targetRecipeId, from] },
    { address: m.contracts.recipeRegistry, abi: recipeRegistryAbi as unknown as Abi, functionName: 'creationAndMintPaused' },
    { address: m.usdg.address, abi: erc20Abi as unknown as Abi, functionName: 'balanceOf', args: [a.portfolio] },
    ...a.sells.map((l): ReadCall => ({ address: l.asset, abi: erc20Abi as unknown as Abi, functionName: 'balanceOf', args: [a.portfolio] })),
  ]
  const r = await readMany(client, calls, { blockNumber, multicall3: m.multicall3 })
  const usable = mustRead<boolean>(r[0], 'canUse()')
  const paused = mustRead<boolean>(r[1], 'creationAndMintPaused()')
  const heldUsdg = mustRead<bigint>(r[2], 'USDG balanceOf(portfolio)')
  a.sells.forEach((l, i) => {
    const bal = mustRead<bigint>(r[3 + i], `balanceOf(portfolio) of ${l.asset}`)
    if (l.amountIn > bal) no('ARGS_INVALID', `sells[${i}] sells ${s(l.amountIn)} of ${l.asset}, the portfolio holds ${s(bal)}`, { field: 'sells', index: i, asset: l.asset, amountIn: s(l.amountIn), balance: s(bal), reason: 'exceeds-balance' })
  })
  const gate = !usable || paused
  const minsOut = a.sells.reduce((t, l) => t + l.minOut, 0n)
  const budget = minsOut + (gate ? 0n : heldUsdg)
  const spend = a.buys.reduce((t, l) => t + l.amountIn, 0n)
  if (spend > budget)
    no(gate ? 'NEW_MONEY_REFUSED' : 'ARGS_INVALID', `the buys spend ${s(spend)} USDG, more than the sells' minimums ${s(minsOut)}${gate ? ' (gate: no held USDG)' : ` plus held USDG ${s(heldUsdg)}`}`, {
      field: 'buys',
      spend: s(spend),
      budget: s(budget),
      gate,
      reason: 'budget',
    })
  const cap = expect?.action === 'rebalance' ? expect.maxTradeStable : undefined
  if (cap !== undefined) {
    const traded = sellLegs.reduce((t, l) => t + l.fairOut, 0n)
    if (traded > cap) no('TX_INTENT_MISMATCH', `the sells trade ${s(traded)} USDG at oracle value, more than maxTradeStable ${s(cap)}`, { field: 'maxTradeStable', traded: s(traded), maxTradeStable: s(cap) })
  }
}

/**
 * Verifies one transaction (in this order): quote expiry, chain, from, value, allowlist and canonical encoding,
 * `to` pinning, intent, approval, deadline, minimums and the rebalance shape (online), gas floor. Throws
 * NexouraSdkError with the first failing code; otherwise returns the decoded action and `request`, the only object to
 * hand to the wallet.
 */
export async function verifyTx(tx: TxLike, ctx: VerifyContext): Promise<VerifiedTx> {
  const m = ctx.manifest
  const maxSlip = ctx.maxSlippageBps ?? DEFAULT_MAX_SLIPPAGE_BPS
  const maxDeadline = BigInt(ctx.maxDeadlineSeconds ?? DEFAULT_MAX_DEADLINE_SECONDS)
  if (!Number.isInteger(maxSlip) || maxSlip < 1 || maxSlip > 1000) no('ARGS_INVALID', 'maxSlippageBps must be 1..1000')
  if (maxDeadline < 1n) no('ARGS_INVALID', 'maxDeadlineSeconds must be positive')
  // 1. quote expiry
  if (ctx.quoteExpiresAt !== undefined && ctx.now > ctx.quoteExpiresAt) no('QUOTE_EXPIRED', 'the quote has expired', { expiresAt: s(ctx.quoteExpiresAt) })
  // 2. chain
  if (tx.chainId !== ctx.expectedChainId || ctx.expectedChainId !== m.chainId)
    no('TX_CHAIN_MISMATCH', `transaction chain ${tx.chainId}, expected ${ctx.expectedChainId}, manifest ${m.chainId}`)
  if (ctx.client) {
    const rpc = await ctx.client.getChainId()
    if (rpc !== m.chainId) no('TX_CHAIN_MISMATCH', `the RPC is chain ${rpc}, the manifest ${m.chainId}`)
  }
  // 3. from
  if (typeof tx.from !== 'string' || !isAddress(tx.from, { strict: false }) || !isAddressEqual(tx.from, ctx.expectedFrom))
    no('TX_FROM_MISMATCH', 'the transaction is not from the expected account')
  const from = getAddress(tx.from)
  // 4. value
  if ((tx.value ?? 0n) !== 0n) no('TX_VALUE_NONZERO', 'the transaction sends native value')
  if (tx.gas !== undefined && (typeof tx.gas !== 'bigint' || tx.gas < 1n)) no('ARGS_INVALID', 'gas must be a positive bigint', { field: 'gas' })
  // 5. allowlist, canonical encoding
  const { entry, action, args } = decodeTx(tx)
  if (LEGACY_MINTS.has(action) && (ctx.legacyExitOnly ?? BUNDLED_ROUTER_MANIFESTS[m.chainId] !== undefined))
    no('LEGACY_STACK_EXIT_ONLY', `${action}: the engine stack is exit-only; mint through the router`, { action })
  // 6. to pinned
  const to = getAddress(tx.to)
  const pinned: Record<Exclude<Target, 'portfolio'>, Address> = { usdg: m.usdg.address, engine: m.contracts.portfolioEngine, registry: m.contracts.recipeRegistry }
  if (entry.target !== 'portfolio' && !isAddressEqual(to, pinned[entry.target]))
    no('TX_TO_NOT_PINNED', `${action} must be sent to the manifest ${entry.target}`, { target: entry.target })
  const client = ctx.client
  if (!client && !OFFLINE_OK.has(action)) no('VERIFY_NEEDS_CLIENT', `${action} can only be verified with an RPC client`)
  const verify = async (blockNumber: bigint | null): Promise<VerifiedTx> => {
    const warnings: WarningCode[] = []
    if (client && blockNumber !== null) {
      if (entry.target === 'portfolio') await checkPortfolio(client, m, to, from, blockNumber, 'to')
      if (action === 'mint') await checkPortfolio(client, m, (args as ActionArgs['mint']).portfolio, from, blockNumber, 'portfolio')
    }
    // 7. intent
    checkIntent(action, args, ctx.expect)
    // 8. approval
    if (action === 'approve') {
      const a = args as ActionArgs['approve']
      const e = ctx.expect === undefined ? undefined : checkIntentShape(ctx.expect)
      if (e && e.action !== 'createPortfolioAndMint' && e.action !== 'mint') no('TX_INTENT_MISMATCH', `an approve is not part of ${e.action}`, { field: 'action' })
      const paired = e && (e.action === 'createPortfolioAndMint' || e.action === 'mint') ? e.stableIn : undefined
      if (ctx.approveAmount !== undefined && paired !== undefined && ctx.approveAmount !== paired)
        no('TX_INTENT_MISMATCH', 'the paired stableIn differs from the request', { field: 'stableIn' })
      const want = ctx.approveAmount ?? paired
      if (!isAddressEqual(a.spender, m.contracts.portfolioEngine)) no('APPROVAL_NOT_EXACT', 'the spender is not the engine', { reason: 'spender' })
      if (a.amount === maxUint256) no('APPROVAL_NOT_EXACT', 'unlimited approval', { reason: 'unlimited' })
      if (want === undefined) no('APPROVAL_NOT_EXACT', 'no paired stableIn to check the approval against', { reason: 'unpaired' })
      if (a.amount !== want) no('APPROVAL_NOT_EXACT', `approval ${s(a.amount)} is not the paired stableIn ${s(want as bigint)}`, { reason: 'amount' })
    }
    // 9. deadline
    if (HAS_DEADLINE.has(action)) {
      const dl = (args as { deadline: bigint }).deadline
      if (dl <= ctx.now || dl > ctx.now + maxDeadline)
        no('DEADLINE_OUT_OF_RANGE', `deadline ${s(dl)} is outside (${s(ctx.now)}, ${s(ctx.now + maxDeadline)}]`, { deadline: s(dl) })
    }
    // 10. minimums and the rebalance shape (online)
    if (client && blockNumber !== null) {
      const ro = { blockNumber }
      if (action === 'createPortfolioAndMint' || action === 'mint') {
        const a = args as ActionArgs['mint'] & ActionArgs['createPortfolioAndMint']
        let recipeId = a.recipeId
        if (action === 'mint') {
          const r = await tryRead<bigint>(client, { address: a.portfolio, abi: portfolioAbi as unknown as Abi, functionName: 'recipeId' }, ro)
          if (!r.ok) no('UPSTREAM_RPC_UNAVAILABLE', 'recipeId() of the portfolio did not answer')
          recipeId = (r as { result: bigint }).result
        }
        const { legs } = await read.previewMint(client, m, recipeId, a.stableIn, ro)
        if (a.minOuts.length !== legs.length) no('ARGS_INVALID', `${legs.length} recipe assets, ${a.minOuts.length} mins`, { field: 'minOuts' })
        await checkMins(client, m, 'minOuts', legs, a.minOuts, maxSlip, blockNumber, () => 'check')
      } else if (action === 'redeem') {
        const a = args as ActionArgs['redeem']
        const { legs } = await read.previewRedeem(client, m, a.portfolio, ro)
        if (a.minOuts.length !== legs.length) no('ARGS_INVALID', `${legs.length} recipe assets, ${a.minOuts.length} mins`, { field: 'minOuts' })
        const keep = new Set((ctx.expect?.action === 'redeem' ? (ctx.expect.keepInKind ?? []) : []).map((x) => getAddress(x)))
        legs.forEach((leg, i) => {
          const asset = getAddress(leg.tokenIn)
          if (keep.has(asset) && a.minOuts[i] !== 0n) no('TX_INTENT_MISMATCH', `minOuts[${i}] sells ${asset}, which was to be kept in kind`, { field: 'keepInKind', index: i, asset })
          if (!keep.has(asset) && a.minOuts[i] === 0n && leg.status === 'Ok' && leg.amountIn > 0n)
            no('MIN_OUT_TOO_LOW', `minOuts[${i}] is 0 for ${asset}, which can be sold and was not to be kept`, { side: 'minOuts', index: i, asset, minOut: '0' })
          // L-1: a min on a leg the price guard refuses now is unbounded by any quote; if the status turns Ok before the
          // transaction lands, the leg would sell at the engine floor. Its min must be 0 (kept in kind), or quote again.
          if (a.minOuts[i] !== 0n && leg.amountIn > 0n && leg.status !== 'Ok') {
            const c = statusToCode(leg.status)
            no(c === 'OK' ? 'UNKNOWN_STATUS' : c, `minOuts[${i}] sells ${asset}, which the price guard refuses now (${leg.status}): set its min to 0 (kept in kind) or quote again`, { side: 'minOuts', index: i, asset, minOut: s(a.minOuts[i]) })
          }
        })
        await checkMins(client, m, 'minOuts', legs, a.minOuts, maxSlip, blockNumber, (i) => (a.minOuts[i] === 0n || legs[i].amountIn === 0n ? 'skip' : 'check'))
      } else if (action === 'rebalance') {
        const a = args as ActionArgs['rebalance']
        const items = [...a.sells.map((l) => ({ side: 'sell' as const, asset: l.asset, amountIn: l.amountIn })), ...a.buys.map((l) => ({ side: 'buy' as const, asset: l.asset, amountIn: l.amountIn }))]
        const legs = await read.previewLegs(client, m, items, ro)
        const n = a.sells.length
        await checkRebalance(client, m, a, from, legs.slice(0, n), ctx.expect, blockNumber)
        await checkMins(client, m, 'sells', legs.slice(0, n), a.sells.map((l) => l.minOut), maxSlip, blockNumber, () => 'check')
        await checkMins(client, m, 'buys', legs.slice(n), a.buys.map((l) => l.minOut), maxSlip, blockNumber, () => 'check')
      }
    }
    // 11. gas
    const floor = gasFloor(action, args)
    if (floor !== null) {
      if (tx.gas === undefined) warnings.push('GAS_NOT_SET')
      else if (tx.gas < floor) no('GAS_BELOW_FLOOR', `gas ${s(tx.gas)} is below the floor ${s(floor)}`, { gas: s(tx.gas), floor: s(floor) })
    }
    // I-1: the request is rebuilt from verified fields only
    const request: SendRequest = { chainId: m.chainId, from, to, data: encodeAction(action, args as never), value: 0n, ...(tx.gas !== undefined ? { gas: tx.gas } : {}) }
    return { action, target: entry.target, args, request, portfolio: actedOn(m, action, args, entry.target, to, from), warnings, gasFloor: floor, blockNumber }
  }
  if (!client) return verify(null)
  return ctx.blockNumber !== undefined ? verify(ctx.blockNumber) : withPinnedBlock(client, verify)
}

/** I-5: the portfolio a verified transaction acts on, or creates (predicted from the verified owner and salt). */
function actedOn(m: Manifest, action: Action, args: ActionArgs[Action], target: Target, to: Address, from: Address): Address | null {
  if (action === 'createPortfolio' || action === 'createPortfolioAndMint') return predictPortfolio(m, from, (args as ActionArgs['createPortfolio']).salt)
  if (action === 'mint') return (args as ActionArgs['mint']).portfolio
  return target === 'portfolio' ? to : null
}

/**
 * Verifies the steps of one intent: exactly `[action]`, or `[approve, action]` where the action is
 * createPortfolioAndMint or mint and the approve equals its stableIn (one paid action per call, never
 * repeated). Both steps are checked at one pinned block. Send each result's `request`, in order.
 */
export async function verifySteps(steps: readonly TxLike[], ctx: VerifyContext): Promise<VerifiedTx[]> {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 2)
    no('TX_INTENT_MISMATCH', 'steps must be [action] or [approve, action]', { field: 'steps', steps: Array.isArray(steps) ? steps.length : null })
  const decoded = steps.map((t) => decodeTx(t))
  if (steps.length === 1 && decoded[0].action === 'approve') no('TX_INTENT_MISMATCH', 'an approve must be followed by the mint it pays for', { index: 0 })
  if (steps.length === 2) {
    if (decoded[0].action !== 'approve') no('TX_INTENT_MISMATCH', `two steps must be an approve then the action, not ${decoded[0].action} first`, { index: 0 })
    const n = decoded[1].action
    if (n !== 'createPortfolioAndMint' && n !== 'mint') no('TX_INTENT_MISMATCH', `an approve cannot pay for ${n}`, { index: 0 })
  }
  const run = async (blockNumber: bigint | undefined): Promise<VerifiedTx[]> => {
    const c = blockNumber === undefined ? ctx : { ...ctx, blockNumber }
    if (steps.length === 1) return [await verifyTx(steps[0], c)]
    const approveAmount = (decoded[1].args as ActionArgs['mint']).stableIn
    return [await verifyTx(steps[0], { ...c, approveAmount }), await verifyTx(steps[1], c)]
  }
  if (!ctx.client || ctx.blockNumber !== undefined) return run(ctx.blockNumber)
  return withPinnedBlock(ctx.client, (b) => run(b))
}
