// Per-leg quotes (QuoterV2 for uniswap-v3 legs, the V4Quoter for uniswap-v4 legs, one batch) and safe per-leg minimums. computeMins is pure and the
// only place a minimum is derived: max(floor(q * (1e4 - slip) / 1e4), floorOut, 1), never 0 except an explicit keep.
import { getAddress, isAddressEqual, type Abi, type Address } from 'viem'
import { readMany } from './call.js'
import { NexouraSdkError, statusToCode, type ErrorCode, type WarningCode } from './error-codes.js'
import { quoterV2Abi, v4QuoterAbi } from './generated/abis.js'
import type { Leg, Manifest, ManifestAdapter, ReadClient } from './types.js'
import { validateV4Path } from './v4.js'

const UINT128_MAX = (1n << 128n) - 1n

export const DEFAULT_SLIPPAGE_BPS = 50
export const MIN_SLIPPAGE_BPS = 1
export const MAX_SLIPPAGE_BPS = 1000

export interface LegQuote {
  leg: Leg
  /** QuoterV2 quoteExactInput(leg.path, leg.amountIn) for a uniswap-v3 leg, V4Quoter quoteExactInput({tokenIn,
   *  [PathKey], amountIn}) for a uniswap-v4 leg, at the previews' block; null when not quoted */
  quoterOut: bigint | null
  quoteError?: 'QUOTER_UNAVAILABLE'
}

export type MinResult =
  | { ok: true; minOut: bigint; minSource: 'quote' | 'floor'; quoterOut: bigint; warnings: WarningCode[] }
  | { ok: false; code: ErrorCode; keptInKind: boolean; minOut: bigint | null; warnings: WarningCode[] }

/** The manifest adapter a leg routes through, or null. */
export function adapterFor(m: Pick<Manifest, 'adapters'>, adapter: Address): ManifestAdapter | null {
  return m.adapters.find((x) => isAddressEqual(x.address, adapter)) ?? null
}

/** The quoter for a leg: keyed by the leg's adapter (QuoterV2 for uniswap-v3, the V4Quoter for uniswap-v4). */
export function quoterFor(m: Pick<Manifest, 'adapters'>, adapter: Address): Address | null {
  const a = adapterFor(m, adapter)
  return a ? getAddress(a.quoter) : null
}

/** The quoter call for one leg, or null when it cannot be quoted (unknown adapter, a v4 path the adapter refuses, an
 *  amount over uint128). */
function quoteCall(m: Pick<Manifest, 'adapters'>, leg: Leg): { address: Address; abi: Abi; functionName: string; args: unknown[] } | null {
  const a = adapterFor(m, leg.adapter)
  if (!a) return null
  if (a.kind === 'uniswap-v3') return { address: getAddress(a.quoter), abi: quoterV2Abi as unknown as Abi, functionName: 'quoteExactInput', args: [leg.path, leg.amountIn] }
  if (leg.amountIn > UINT128_MAX) return null
  let k
  try {
    k = validateV4Path(leg.tokenIn, leg.tokenOut, leg.path)
  } catch {
    return null
  }
  return {
    address: getAddress(a.quoter),
    abi: v4QuoterAbi as unknown as Abi,
    functionName: 'quoteExactInput',
    args: [{ exactCurrency: leg.tokenIn, path: [k], exactAmount: leg.amountIn }],
  }
}

/**
 * Quotes every Ok leg with amountIn > 0 at `blockNumber` (pin it to the previews' block). A leg whose adapter has no
 * known quoter, or whose quote reverts, gets quoteError QUOTER_UNAVAILABLE; non-Ok and empty legs are not quoted.
 */
export async function quoteLegs(
  client: ReadClient,
  m: Pick<Manifest, 'adapters' | 'multicall3'>,
  legs: readonly Leg[],
  o: { blockNumber?: bigint; multicall?: boolean } = {},
): Promise<LegQuote[]> {
  const out: LegQuote[] = legs.map((leg) => ({ leg, quoterOut: null }))
  const todo: { i: number; call: NonNullable<ReturnType<typeof quoteCall>> }[] = []
  legs.forEach((leg, i) => {
    if (leg.status !== 'Ok' || leg.amountIn === 0n) return
    const c = quoteCall(m, leg)
    if (!c) out[i].quoteError = 'QUOTER_UNAVAILABLE'
    else todo.push({ i, call: c })
  })
  const r = await readMany(
    client,
    todo.map(({ call }) => call),
    { ...(o.blockNumber !== undefined ? { blockNumber: o.blockNumber } : {}), multicall3: o.multicall === false ? null : m.multicall3 },
  )
  todo.forEach(({ i }, k) => {
    const x = r[k]
    if (x.ok) out[i].quoterOut = (x.result as readonly [bigint, ...unknown[]])[0]
    else out[i].quoteError = 'QUOTER_UNAVAILABLE'
  })
  return out
}

export function checkSlippage(slippageBps: number): void {
  if (!Number.isInteger(slippageBps) || slippageBps < MIN_SLIPPAGE_BPS || slippageBps > MAX_SLIPPAGE_BPS)
    throw new NexouraSdkError('ARGS_INVALID', `slippageBps must be an integer in ${MIN_SLIPPAGE_BPS}..${MAX_SLIPPAGE_BPS}`, { slippageBps })
}

/**
 * Per-leg minimums (pure). A leg that cannot be quoted safely fails with its code: a non-Ok status (its status code),
 * no quote (QUOTER_UNAVAILABLE), q < floorOut (LEG_OUTSIDE_ORACLE_BOUND), q == 0 or an empty leg (LEG_ZERO). Otherwise
 * minOut = max(floor(q * (1e4 - slippageBps) / 1e4), floorOut, 1), so max(floorOut, 1) <= minOut <= q, with
 * FLOOR_DOMINATES when the oracle floor is above the quote-derived min. `keepOnFailure` (redeem only) turns every failure
 * into a kept leg with min 0 (LEG_KEPT_IN_KIND).
 */
export function computeMins(quotes: readonly LegQuote[], slippageBps = DEFAULT_SLIPPAGE_BPS, o: { keepOnFailure?: boolean } = {}): MinResult[] {
  checkSlippage(slippageBps)
  const s = BigInt(slippageBps)
  const failed = (code: ErrorCode): MinResult =>
    o.keepOnFailure
      ? { ok: false, code, keptInKind: true, minOut: 0n, warnings: ['LEG_KEPT_IN_KIND'] }
      : { ok: false, code, keptInKind: false, minOut: null, warnings: [] }
  return quotes.map(({ leg, quoterOut, quoteError }) => {
    if (leg.amountIn === 0n) return failed('LEG_ZERO')
    if (leg.status !== 'Ok') {
      const c = statusToCode(leg.status)
      return failed(c === 'OK' ? 'UNKNOWN_STATUS' : c)
    }
    if (quoteError || quoterOut === null) return failed('QUOTER_UNAVAILABLE')
    if (quoterOut < leg.floorOut) return failed('LEG_OUTSIDE_ORACLE_BOUND')
    if (quoterOut === 0n) return failed('LEG_ZERO')
    const userMin = (quoterOut * (10_000n - s)) / 10_000n
    const floorDominates = leg.floorOut > userMin
    let minOut = floorDominates ? leg.floorOut : userMin
    if (minOut < 1n) minOut = 1n
    return { ok: true, minOut, minSource: floorDominates ? 'floor' : 'quote', quoterOut, warnings: floorDominates ? ['FLOOR_DOMINATES'] : [] }
  })
}

/** The asset a leg trades against USDG: tokenOut for a buy, tokenIn for a sell. */
export const legAsset = (leg: Leg, usdg: Address): Address => (isAddressEqual(leg.tokenIn, usdg) ? leg.tokenOut : leg.tokenIn)

/**
 * The minimums of computeMins (0 for kept legs), or a NexouraSdkError for the first leg that failed, with its index
 * and, given the legs and USDG, its asset.
 */
export function requireMins(results: readonly MinResult[], o: { legs?: readonly Leg[]; usdg?: Address } = {}): bigint[] {
  return results.map((r, i) => {
    if (r.ok) return r.minOut
    if (r.keptInKind) return 0n
    const leg = o.legs?.[i]
    const asset = leg && o.usdg ? legAsset(leg, o.usdg) : undefined
    throw new NexouraSdkError(r.code, `leg ${i} cannot be quoted safely: ${r.code}`, { index: i, ...(asset ? { asset } : {}) })
  })
}
