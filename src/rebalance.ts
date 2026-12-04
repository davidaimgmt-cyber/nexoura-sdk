// Rebalance and switch sizing: pure planRebalance (sells and desired buys), pure boundBuys
// (scales the buys into the budget), and quoteRebalance, which runs both against the chain at one pinned block.
// The budget rule mirrors Portfolio.rebalance (Portfolio.sol): buys never
// exceed this call's sell minimums, plus the USDG already held only when no gate applies.
import { getAddress, isAddressEqual, type Address } from 'viem'
import { NexouraSdkError, statusToCode, type ErrorCode } from './error-codes.js'
import { computeMins, DEFAULT_SLIPPAGE_BPS, quoteLegs, type LegQuote, type MinResult } from './quote.js'
import { read, withPinnedBlock, type ReadOpts } from './read.js'
import type { Leg, Manifest, ReadClient, Status, SwapLeg } from './types.js'

/** 1 USDG (6 decimals): legs below this are dropped */
export const DEFAULT_DUST_STABLE = 1_000_000n

export interface PlanPosition {
  asset: Address
  balance: bigint
  /** previewSell(asset, balance).fairOut: the USDG value at oracle prices */
  fairOut: bigint
  status: Status
  /** engine.inUniverse(asset): a sell leg needs it */
  inUniverse: boolean
}

export interface PlanInput {
  /** every held non-USDG token (balance > 0), and the target recipe's assets (balance may be 0) */
  positions: readonly PlanPosition[]
  targetWeights: readonly { asset: Address; weightBps: number }[]
  /** Portfolio.rebalance's netZero: !canUse(target, owner) || creationAndMintPaused */
  gateApplies: boolean
  heldUsdg: bigint
  dustStable?: bigint
}

export interface Skipped {
  asset: Address
  code: ErrorCode | 'LEG_ZERO'
  reason: 'status' | 'not-in-universe' | 'dust' | 'quote'
}

export interface Plan {
  sells: { asset: Address; amountIn: bigint }[]
  desiredBuys: { asset: Address; stableIn: bigint }[]
  skipped: Skipped[]
  /** V: the value the targets are computed on (USDG units) */
  valueStable: bigint
  targets: { asset: Address; weightBps: number; targetStable: bigint; currentStable: bigint | null }[]
}

const sellable = (p: PlanPosition) => p.inUniverse && p.status === 'Ok' && p.balance > 0n

const codeOf = (p: PlanPosition): ErrorCode => {
  if (!p.inUniverse) return 'ASSET_NOT_IN_UNIVERSE'
  const c = statusToCode(p.status)
  return c === 'OK' ? 'UNKNOWN_STATUS' : c
}

/**
 * Sells and desired buys that move a portfolio to `targetWeights` (pure, deterministic). V = the sellable universe
 * positions' fairOut, plus heldUsdg only without the gate; T_j = floor(V * w_j / 1e4). A target asset more than dust
 * over target sells floor(bal * (C - T) / C); one more than dust under target wants T - C of USDG. A position outside
 * the target is sold in full when sellable, else reported skipped with its code. USDG is never sold; nothing but
 * target assets is bought.
 */
export function planRebalance(i: PlanInput): Plan {
  const dust = i.dustStable ?? DEFAULT_DUST_STABLE
  if (dust < 0n) throw new NexouraSdkError('ARGS_INVALID', 'dustStable < 0')
  const weights = i.targetWeights.map((w) => ({ asset: getAddress(w.asset), weightBps: w.weightBps }))
  if (!weights.length || new Set(weights.map((w) => w.asset)).size !== weights.length)
    throw new NexouraSdkError('ARGS_INVALID', 'targetWeights must list distinct assets')
  if (weights.some((w) => !Number.isInteger(w.weightBps) || w.weightBps < 1) || weights.reduce((s, w) => s + w.weightBps, 0) !== 10_000)
    throw new NexouraSdkError('ARGS_INVALID', 'targetWeights must be positive integers summing to 10000')
  const byAsset = new Map<Address, PlanPosition>()
  for (const p of i.positions) {
    const a = getAddress(p.asset)
    if (byAsset.has(a)) throw new NexouraSdkError('ARGS_INVALID', `position ${a} listed twice`)
    if (p.balance < 0n || p.fairOut < 0n) throw new NexouraSdkError('ARGS_INVALID', `position ${a} is negative`)
    byAsset.set(a, { ...p, asset: a })
  }
  const target = new Set(weights.map((w) => w.asset))
  let V = i.gateApplies ? 0n : i.heldUsdg
  for (const p of byAsset.values()) if (sellable(p)) V += p.fairOut
  const plan: Plan = { sells: [], desiredBuys: [], skipped: [], valueStable: V, targets: [] }
  for (const w of weights) {
    const p = byAsset.get(w.asset)
    const T = (V * BigInt(w.weightBps)) / 10_000n
    if (p && p.status !== 'Ok') {
      // unpriceable: neither sold nor bought (a buy would fail the price guard); its share stays as USDG
      plan.skipped.push({ asset: w.asset, code: codeOf(p), reason: 'status' })
      plan.targets.push({ asset: w.asset, weightBps: w.weightBps, targetStable: T, currentStable: null })
      continue
    }
    const C = p && p.balance > 0n ? p.fairOut : 0n
    plan.targets.push({ asset: w.asset, weightBps: w.weightBps, targetStable: T, currentStable: C })
    if (C > T + dust) {
      if (p && sellable(p)) {
        const amountIn = (p.balance * (C - T)) / C
        if (amountIn > 0n) plan.sells.push({ asset: w.asset, amountIn })
      } else if (p) plan.skipped.push({ asset: w.asset, code: codeOf(p), reason: p.inUniverse ? 'status' : 'not-in-universe' })
    } else if (T > C + dust) plan.desiredBuys.push({ asset: w.asset, stableIn: T - C })
  }
  for (const p of byAsset.values()) {
    if (target.has(p.asset) || p.balance === 0n) continue
    if (!sellable(p)) plan.skipped.push({ asset: p.asset, code: codeOf(p), reason: p.inUniverse ? 'status' : 'not-in-universe' })
    else if (p.fairOut < dust) plan.skipped.push({ asset: p.asset, code: 'LEG_ZERO', reason: 'dust' })
    else plan.sells.push({ asset: p.asset, amountIn: p.balance })
  }
  return plan
}

/**
 * Scales the desired buys into `budget` (pure): unchanged when they fit, otherwise pro rata, rounded down; then drops
 * every buy under `dustStable`. The result always sums to at most `budget`.
 */
export function boundBuys(desired: readonly { asset: Address; stableIn: bigint }[], budget: bigint, dustStable: bigint = DEFAULT_DUST_STABLE): { asset: Address; stableIn: bigint }[] {
  if (budget <= 0n) return []
  const total = desired.reduce((s, d) => s + d.stableIn, 0n)
  const scaled = total <= budget ? desired.map((d) => ({ ...d })) : desired.map((d) => ({ asset: d.asset, stableIn: (d.stableIn * budget) / total }))
  return scaled.filter((d) => d.stableIn > 0n && d.stableIn >= dustStable)
}

export interface RebalanceQuote {
  blockNumber: bigint
  portfolio: Address
  owner: Address
  currentRecipeId: bigint
  targetRecipeId: bigint
  gateApplies: boolean
  heldUsdg: bigint
  /** what the buys may spend: sum of the sell minimums + (gate ? 0 : heldUsdg) */
  budget: bigint
  sells: SwapLeg[]
  buys: SwapLeg[]
  sellLegs: { quote: LegQuote; min: MinResult }[]
  buyLegs: { quote: LegQuote; min: MinResult }[]
  skipped: Skipped[]
  valueStable: bigint
}

/**
 * Sizes and quotes a rebalance (or a switch when targetRecipeId differs) of `portfolio` at one pinned block: reads the
 * extended holdings (P4), the target recipe, canUse and the pause; plans; quotes the sells; bounds the buys by the
 * sells' minimums (+ held USDG without the gate); quotes the buys. Legs that cannot be quoted safely are dropped and
 * reported in `skipped`.
 */
export async function quoteRebalance(
  client: ReadClient,
  m: Manifest,
  p: { portfolio: Address; owner: Address; targetRecipeId: bigint; slippageBps?: number; dustStable?: bigint; blockNumber?: bigint },
  o: Omit<ReadOpts, 'blockNumber'> = {},
): Promise<RebalanceQuote> {
  const run = async (blockNumber: bigint): Promise<RebalanceQuote> => {
    const ro: ReadOpts = { ...o, blockNumber }
    const slippage = p.slippageBps ?? DEFAULT_SLIPPAGE_BPS
    const dust = p.dustStable ?? DEFAULT_DUST_STABLE
    const view = await read.portfolio(client, m, p.portfolio, ro)
    if (!view) throw new NexouraSdkError('PORTFOLIO_NOT_FOUND', 'not a portfolio of the canonical engine', { portfolio: p.portfolio })
    if (!isAddressEqual(view.owner, p.owner)) throw new NexouraSdkError('NOT_PORTFOLIO_OWNER', 'the portfolio belongs to another owner', { portfolio: view.portfolio })
    const [weights, usable, flags] = await Promise.all([
      read.recipeAssets(client, m, p.targetRecipeId, ro),
      read.canUse(client, m, p.targetRecipeId, view.owner, ro),
      read.flags(client, m, ro),
    ])
    if (p.targetRecipeId !== view.recipeId && !usable)
      throw new NexouraSdkError('RECIPE_NOT_USABLE', 'the target recipe is delisted or private to another creator', { recipeId: p.targetRecipeId.toString() })
    const gateApplies = !usable || flags.creationAndMintPaused
    const usdg = getAddress(m.usdg.address)
    const heldUsdg = view.positions.find((x) => x.isUsdg)?.balance ?? 0n
    const held = view.positions.filter((x) => !x.isUsdg && x.balance > 0n)
    const heldSet = new Set(held.map((x) => x.token))
    const unheldTargets = weights.map((w) => w.asset).filter((a) => !heldSet.has(a) && a !== usdg)
    const [sellPreviews, universe, targetStatus] = await Promise.all([
      read.previewLegs(client, m, held.map((x) => ({ side: 'sell' as const, asset: x.token, amountIn: x.balance })), ro),
      read.inUniverse(client, m, held.map((x) => x.token), ro),
      read.assetStatus(client, m, unheldTargets, ro),
    ])
    const positions: PlanPosition[] = [
      ...held.map((x, k) => ({ asset: x.token, balance: x.balance, fairOut: sellPreviews[k].fairOut, status: sellPreviews[k].status, inUniverse: universe[k] })),
      ...targetStatus.map((s) => ({ asset: s.asset, balance: 0n, fairOut: 0n, status: s.status, inUniverse: true })),
    ]
    const plan = planRebalance({ positions, targetWeights: weights.map((w) => ({ asset: w.asset, weightBps: w.weightBps })), gateApplies, heldUsdg, dustStable: dust })
    const skipped = [...plan.skipped]
    const legSet = async (side: 'sell' | 'buy', items: { asset: Address; amountIn: bigint }[]) => {
      const legs: Leg[] = await read.previewLegs(client, m, items.map((x) => ({ side, ...x })), ro)
      const quotes = await quoteLegs(client, m, legs, ro)
      const mins = computeMins(quotes, slippage)
      const kept: { quote: LegQuote; min: MinResult }[] = []
      const swap: SwapLeg[] = []
      items.forEach((x, k) => {
        const r = mins[k]
        if (r.ok) {
          kept.push({ quote: quotes[k], min: r })
          swap.push({ asset: x.asset, amountIn: x.amountIn, minOut: r.minOut })
        } else skipped.push({ asset: x.asset, code: r.code, reason: 'quote' })
      })
      return { kept, swap }
    }
    const sells = await legSet('sell', plan.sells)
    const budget = sells.swap.reduce((s, l) => s + l.minOut, 0n) + (gateApplies ? 0n : heldUsdg)
    const bounded = boundBuys(plan.desiredBuys, budget, dust)
    const buys = await legSet('buy', bounded.map((b) => ({ asset: b.asset, amountIn: b.stableIn })))
    return {
      blockNumber,
      portfolio: view.portfolio,
      owner: view.owner,
      currentRecipeId: view.recipeId,
      targetRecipeId: p.targetRecipeId,
      gateApplies,
      heldUsdg,
      budget,
      sells: sells.swap,
      buys: buys.swap,
      sellLegs: sells.kept,
      buyLegs: buys.kept,
      skipped,
      valueStable: plan.valueStable,
    }
  }
  return p.blockNumber !== undefined ? run(p.blockNumber) : withPinnedBlock(client, run)
}
