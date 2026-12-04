// On-chain readers of the portfolio stack. Everything is read from the partner's own RPC, at one block when given
// (`blockNumber`), batched through Multicall3 when the manifest has one. Portfolio identity always comes from the
// canonical engine's portfolioOf, never from a clone's own getters.
import { getAddress, isAddressEqual, zeroAddress, type Abi, type Address, type Hex } from 'viem'
import { read as readOne, readMany, tryRead, type ReadCall, type ReadResult } from './call.js'
import { NexouraSdkError, statusName, statusToCode, type StatusCode } from './error-codes.js'
import { chainlinkOracleAbi, erc20Abi, portfolioAbi, portfolioEngineAbi, recipeRegistryAbi } from './generated/abis.js'
import { APPLY_WINDOW_SECONDS, pendingKeysFor, type ConfigContract, type PendingKind } from './keys.js'
import type { Leg, Manifest, ReadClient, Status } from './types.js'

export interface ReadOpts {
  /** pin every read of this call to one block */
  blockNumber?: bigint
  /** false: never batch through Multicall3 (default: batch when the manifest has one) */
  multicall?: boolean
}

const mc = (m: Manifest, o: ReadOpts) => (o.multicall === false ? null : m.multicall3)
const engineCall = (m: Manifest, functionName: string, args: unknown[] = []): ReadCall => ({
  address: m.contracts.portfolioEngine,
  abi: portfolioEngineAbi as unknown as Abi,
  functionName,
  args,
})
const registryCall = (m: Manifest, functionName: string, args: unknown[] = []): ReadCall => ({
  address: m.contracts.recipeRegistry,
  abi: recipeRegistryAbi as unknown as Abi,
  functionName,
  args,
})
const blockOf = (o: ReadOpts) => (o.blockNumber !== undefined ? { blockNumber: o.blockNumber } : {})

/** A fresh block number for pinning (never the client's cached one). */
export const latestBlock = (client: ReadClient): Promise<bigint> => client.getBlockNumber({ cacheTime: 0 })

const PRUNED = /missing trie node|header not found|state (is )?not available|pruned|unknown block|historical state/i

/** Whether an error says the node no longer has the state of the pinned block (P14). */
export function isPrunedState(e: unknown): boolean {
  let cur: unknown = e
  for (let i = 0; i < 12 && cur && typeof cur === 'object'; i++) {
    const o = cur as { message?: unknown; details?: unknown; shortMessage?: unknown; cause?: unknown }
    for (const s of [o.message, o.details, o.shortMessage]) if (typeof s === 'string' && PRUNED.test(s)) return true
    cur = o.cause
  }
  return false
}

/**
 * Runs `fn` with one fresh pinned block. If the node has pruned that block's state, retries once at a new block,
 * then fails UPSTREAM_RPC_UNAVAILABLE. Never mixes blocks within one call of `fn` (P14).
 */
export async function withPinnedBlock<T>(client: ReadClient, fn: (blockNumber: bigint) => Promise<T>): Promise<T> {
  try {
    return await fn(await latestBlock(client))
  } catch (e) {
    if (!isPrunedState(e)) throw e
  }
  try {
    return await fn(await latestBlock(client))
  } catch (e) {
    if (isPrunedState(e)) throw new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', 'the RPC dropped the state of the pinned block twice', undefined, { cause: e })
    throw e
  }
}

type RawLeg = { tokenIn: Address; tokenOut: Address; amountIn: bigint; fairOut: bigint; floorOut: bigint; adapter: Address; path: Hex; status: number }

export const toLeg = (l: RawLeg): Leg => ({
  tokenIn: getAddress(l.tokenIn),
  tokenOut: getAddress(l.tokenOut),
  amountIn: l.amountIn,
  fairOut: l.fairOut,
  floorOut: l.floorOut,
  adapter: getAddress(l.adapter),
  path: l.path,
  status: statusName(l.status),
})

const must = <T>(r: ReadResult, what: string): T => {
  if (r.ok) return r.result as T
  throw new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', `${what} failed`, r.data ? { data: r.data } : undefined)
}

export interface RecipeView {
  recipeId: bigint
  seriesId: bigint
  version: number
  creator: Address
  isPublic: boolean
  delisted: boolean
  symbol: string
  name: string
  assets: { address: Address; weightBps: number }[]
}

type RawRecipe = {
  recipeId: bigint
  seriesId: bigint
  version: number
  creator: Address
  isPublic: boolean
  delisted: boolean
  symbol: string
  name: string
  assets: readonly Address[]
  weightsBps: readonly number[]
}

const toRecipe = (r: RawRecipe): RecipeView => ({
  recipeId: r.recipeId,
  seriesId: r.seriesId,
  version: Number(r.version),
  creator: getAddress(r.creator),
  isPublic: r.isPublic,
  delisted: r.delisted,
  symbol: r.symbol,
  name: r.name,
  assets: r.assets.map((a, i) => ({ address: getAddress(a), weightBps: Number(r.weightsBps[i]) })),
})

export interface Position {
  token: Address
  balance: bigint
  /** in the current recipe (holdings()); false for leftovers and donations of universe assets */
  inRecipe: boolean
  isUsdg: boolean
  symbol: string | null
  decimals: number | null
}

export interface PortfolioView {
  portfolio: Address
  owner: Address
  initialRecipeId: bigint
  recipeId: bigint
  /** holdings() (recipe assets, then USDG), then universe assets outside the recipe with a non-zero balance (P4) */
  positions: Position[]
  valuation: { tokens: Address[]; valuesE18: bigint[]; status: Status[]; totalOkE18: bigint; complete: boolean } | null
  valuationError?: 'VALUATION_UNAVAILABLE'
  blockNumber: bigint | null
}

export interface AssetStatusView {
  asset: Address
  status: Status
  statusCode: StatusCode
  priceE18: bigint
  updatedAt: bigint
}

export interface PendingChange {
  contract: ConfigContract
  address: Address
  key: Hex
  kind: PendingKind
  asset: Address | null
  adapter: Address | null
  /** unix seconds from which the owner can apply it */
  eta: bigint
  /** the contract's change kind (uint8) and the ABI-encoded new value */
  changeKind: number
  data: Hex
  /** eta + 14 days for the registry and the engine; null for the oracle (never expires) */
  expiresAt: bigint | null
  state: 'pending' | 'ready' | 'expired'
}

export interface Flags {
  creationAndMintPaused: boolean
  swapsPaused: boolean
  creationOpen: boolean
  feeConfig: { recipient: Address; mintBps: number; redeemBps: number }
  maxLegSlippageBps: number
}

export const read = {
  /** A recipe with its series data (UnknownRecipe -> RECIPE_NOT_FOUND). */
  async recipe(client: ReadClient, m: Manifest, recipeId: bigint, o: ReadOpts = {}): Promise<RecipeView> {
    return toRecipe(await readOne<RawRecipe>(client, registryCall(m, 'getRecipe', [recipeId]), blockOf(o)))
  },

  /** Recipes [fromId, fromId + limit), limit <= 100. */
  async recipes(client: ReadClient, m: Manifest, p: { fromId: bigint; limit: number }, o: ReadOpts = {}): Promise<RecipeView[]> {
    if (!Number.isInteger(p.limit) || p.limit < 1 || p.limit > 100) throw new NexouraSdkError('ARGS_INVALID', 'limit must be 1..100')
    const page = await readOne<readonly RawRecipe[]>(client, registryCall(m, 'getRecipes', [p.fromId, BigInt(p.limit)]), blockOf(o))
    return page.map(toRecipe)
  },

  /** The newest version of a series and its recipe id. */
  async latestVersion(client: ReadClient, m: Manifest, seriesId: bigint, o: ReadOpts = {}): Promise<{ version: number; recipeId: bigint }> {
    const [version, recipeId] = await readOne<readonly [number, bigint]>(client, registryCall(m, 'latestVersion', [seriesId]), blockOf(o))
    return { version: Number(version), recipeId }
  },

  async recipeAssets(client: ReadClient, m: Manifest, recipeId: bigint, o: ReadOpts = {}): Promise<{ asset: Address; weightBps: number }[]> {
    const [assets, w] = await readOne<readonly [readonly Address[], readonly number[]]>(client, registryCall(m, 'recipeAssets', [recipeId]), blockOf(o))
    return assets.map((a, i) => ({ asset: getAddress(a), weightBps: Number(w[i]) }))
  },

  async canUse(client: ReadClient, m: Manifest, recipeId: bigint, account: Address, o: ReadOpts = {}): Promise<boolean> {
    return readOne<boolean>(client, registryCall(m, 'canUse', [recipeId, account]), blockOf(o))
  },

  /** Owner and initial recipe from the canonical engine; null when `portfolio` is not one of its portfolios. */
  async portfolioOf(client: ReadClient, m: Manifest, portfolio: Address, o: ReadOpts = {}): Promise<{ owner: Address; initialRecipeId: bigint } | null> {
    const [owner, initialRecipeId] = await readOne<readonly [Address, bigint]>(client, engineCall(m, 'portfolioOf', [portfolio]), blockOf(o))
    return isAddressEqual(owner, zeroAddress) ? null : { owner: getAddress(owner), initialRecipeId }
  },

  /**
   * A canonical portfolio's positions (holdings() plus universe balances outside the recipe) and valuation(), or null
   * when the canonical engine does not know it. valuation() runs as its own eth_call with an explicit gas; a failure
   * leaves valuation null with VALUATION_UNAVAILABLE.
   */
  async portfolio(client: ReadClient, m: Manifest, portfolio: Address, o: ReadOpts & { valuationGas?: bigint } = {}): Promise<PortfolioView | null> {
    const p = getAddress(portfolio)
    const info = await read.portfolioOf(client, m, p, o)
    if (!info) return null
    const usdg = getAddress(m.usdg.address)
    const universe = m.assets.map((a) => getAddress(a.address))
    const calls: ReadCall[] = [
      { address: p, abi: portfolioAbi as unknown as Abi, functionName: 'recipeId' },
      { address: p, abi: portfolioAbi as unknown as Abi, functionName: 'holdings' },
      ...universe.map((t): ReadCall => ({ address: t, abi: erc20Abi as unknown as Abi, functionName: 'balanceOf', args: [p] })),
    ]
    const r = await readMany(client, calls, { ...blockOf(o), multicall3: mc(m, o) })
    const recipeId = must<bigint>(r[0], 'recipeId()')
    const [tokens, balances] = must<readonly [readonly Address[], readonly bigint[]]>(r[1], 'holdings()')
    const meta = new Map(m.assets.map((a) => [getAddress(a.address), a]))
    const positions: Position[] = tokens.map((t, i) => {
      const token = getAddress(t)
      const isUsdg = token === usdg
      const a = meta.get(token)
      return {
        token,
        balance: balances[i],
        inRecipe: !isUsdg,
        isUsdg,
        symbol: isUsdg ? m.usdg.symbol : (a?.symbol ?? null),
        decimals: isUsdg ? m.usdg.decimals : (a?.decimals ?? null),
      }
    })
    const listed = new Set(positions.map((x) => x.token))
    universe.forEach((t, i) => {
      if (listed.has(t)) return
      const b = r[2 + i]
      const balance = b.ok ? (b.result as bigint) : 0n
      if (balance === 0n) return
      const a = meta.get(t)
      positions.push({ token: t, balance, inRecipe: false, isUsdg: false, symbol: a?.symbol ?? null, decimals: a?.decimals ?? null })
    })
    const n = BigInt(tokens.length)
    const gas = o.valuationGas ?? (n * 700_000n + 500_000n > 30_000_000n ? 30_000_000n : n * 700_000n + 500_000n)
    const v = await tryRead<readonly [readonly Address[], readonly bigint[], readonly number[], bigint, boolean]>(
      client,
      { address: p, abi: portfolioAbi as unknown as Abi, functionName: 'valuation' },
      { ...blockOf(o), gas },
    ).catch(() => ({ ok: false as const, data: null }))
    const view: PortfolioView = { portfolio: p, owner: info.owner, initialRecipeId: info.initialRecipeId, recipeId, positions, valuation: null, blockNumber: o.blockNumber ?? null }
    if (v.ok) {
      const [vt, values, status, totalOkE18, complete] = v.result
      view.valuation = { tokens: vt.map((t) => getAddress(t)), valuesE18: [...values], status: status.map((s) => statusName(s)), totalOkE18, complete }
    } else view.valuationError = 'VALUATION_UNAVAILABLE'
    return view
  },

  /** engine.assetStatus per asset (the price guard: Ok, Stale, OraclePaused, ...). */
  async assetStatus(client: ReadClient, m: Manifest, assets: readonly Address[], o: ReadOpts = {}): Promise<AssetStatusView[]> {
    const r = await readMany(client, assets.map((a) => engineCall(m, 'assetStatus', [a])), { ...blockOf(o), multicall3: mc(m, o) })
    return assets.map((a, i) => {
      const [s, priceE18, updatedAt] = must<readonly [number, bigint, bigint]>(r[i], `assetStatus(${a})`)
      const status = statusName(s)
      return { asset: getAddress(a), status, statusCode: statusToCode(status), priceE18, updatedAt }
    })
  },

  /** engine.inUniverse per asset (a feed and a route on an allowlisted adapter). */
  async inUniverse(client: ReadClient, m: Manifest, assets: readonly Address[], o: ReadOpts = {}): Promise<boolean[]> {
    const r = await readMany(client, assets.map((a) => engineCall(m, 'inUniverse', [a])), { ...blockOf(o), multicall3: mc(m, o) })
    return r.map((x, i) => must<boolean>(x, `inUniverse(${assets[i]})`))
  },

  /**
   * Queued timelock changes that can affect `assets` (default: the manifest universe) and the stack-wide keys.
   * Only keys with a non-zero eta are returned. Registry and engine changes expire 14 days after eta; the oracle's never.
   */
  async pendingChanges(
    client: ReadClient,
    m: Manifest,
    p: { now: bigint; assets?: readonly Address[]; adapters?: readonly Address[] },
    o: ReadOpts = {},
  ): Promise<PendingChange[]> {
    const keys = pendingKeysFor(m, p.assets ?? m.assets.map((a) => a.address), p.adapters)
    const abiOf = { oracle: chainlinkOracleAbi, engine: portfolioEngineAbi, registry: recipeRegistryAbi } as const
    const r = await readMany(
      client,
      keys.map((k): ReadCall => ({ address: k.address, abi: abiOf[k.contract] as unknown as Abi, functionName: 'pendingChange', args: [k.key] })),
      { ...blockOf(o), multicall3: mc(m, o) },
    )
    const out: PendingChange[] = []
    keys.forEach((k, i) => {
      const [eta, changeKind, data] = must<readonly [bigint, number, Hex]>(r[i], `pendingChange(${k.key})`)
      if (eta === 0n) return
      const expiresAt = k.contract === 'oracle' ? null : eta + APPLY_WINDOW_SECONDS
      const state = p.now < eta ? 'pending' : expiresAt !== null && p.now > expiresAt ? 'expired' : 'ready'
      out.push({ ...k, eta, changeKind: Number(changeKind), data, expiresAt, state })
    })
    return out
  },

  /** USDG allowance of `owner` to the engine. */
  async allowance(client: ReadClient, m: Manifest, owner: Address, o: ReadOpts = {}): Promise<bigint> {
    return readOne<bigint>(client, { address: m.usdg.address, abi: erc20Abi as unknown as Abi, functionName: 'allowance', args: [owner, m.contracts.portfolioEngine] }, blockOf(o))
  },

  async balance(client: ReadClient, token: Address, owner: Address, o: ReadOpts = {}): Promise<bigint> {
    return readOne<bigint>(client, { address: token, abi: erc20Abi as unknown as Abi, functionName: 'balanceOf', args: [owner] }, blockOf(o))
  },

  /** Pauses, the creation gate, fees and the per-leg slippage (one batch). */
  async flags(client: ReadClient, m: Manifest, o: ReadOpts = {}): Promise<Flags> {
    const r = await readMany(
      client,
      [registryCall(m, 'creationAndMintPaused'), registryCall(m, 'swapsPaused'), registryCall(m, 'creationOpen'), registryCall(m, 'feeConfig'), engineCall(m, 'maxLegSlippageBps')],
      { ...blockOf(o), multicall3: mc(m, o) },
    )
    const [recipient, mintBps, redeemBps] = must<readonly [Address, number, number]>(r[3], 'feeConfig()')
    return {
      creationAndMintPaused: must<boolean>(r[0], 'creationAndMintPaused()'),
      swapsPaused: must<boolean>(r[1], 'swapsPaused()'),
      creationOpen: must<boolean>(r[2], 'creationOpen()'),
      feeConfig: { recipient: getAddress(recipient), mintBps: Number(mintBps), redeemBps: Number(redeemBps) },
      maxLegSlippageBps: Number(must<number>(r[4], 'maxLegSlippageBps()')),
    }
  },

  /** engine.previewMint: the fee (read, never assumed) and one buy leg per recipe asset. */
  async previewMint(client: ReadClient, m: Manifest, recipeId: bigint, stableIn: bigint, o: ReadOpts = {}): Promise<{ fee: bigint; legs: Leg[] }> {
    const [fee, legs] = await readOne<readonly [bigint, readonly RawLeg[]]>(client, engineCall(m, 'previewMint', [recipeId, stableIn]), blockOf(o))
    return { fee, legs: legs.map(toLeg) }
  },

  /** engine.previewRedeem: one sell leg per current recipe asset (whole balance) and the redeem fee. */
  async previewRedeem(client: ReadClient, m: Manifest, portfolio: Address, o: ReadOpts = {}): Promise<{ legs: Leg[]; feeBps: number }> {
    const [legs, feeBps] = await readOne<readonly [readonly RawLeg[], bigint]>(client, engineCall(m, 'previewRedeem', [portfolio]), blockOf(o))
    return { legs: legs.map(toLeg), feeBps: Number(feeBps) }
  },

  async previewSell(client: ReadClient, m: Manifest, asset: Address, amountIn: bigint, o: ReadOpts = {}): Promise<Leg> {
    return toLeg(await readOne<RawLeg>(client, engineCall(m, 'previewSell', [asset, amountIn]), blockOf(o)))
  },

  async previewBuy(client: ReadClient, m: Manifest, asset: Address, stableIn: bigint, o: ReadOpts = {}): Promise<Leg> {
    return toLeg(await readOne<RawLeg>(client, engineCall(m, 'previewBuy', [asset, stableIn]), blockOf(o)))
  },

  /** previewSell / previewBuy for many legs in one batch. */
  async previewLegs(client: ReadClient, m: Manifest, legs: readonly { side: 'sell' | 'buy'; asset: Address; amountIn: bigint }[], o: ReadOpts = {}): Promise<Leg[]> {
    const r = await readMany(
      client,
      legs.map((l) => engineCall(m, l.side === 'sell' ? 'previewSell' : 'previewBuy', [l.asset, l.amountIn])),
      { ...blockOf(o), multicall3: mc(m, o) },
    )
    return r.map((x, i) => toLeg(must<RawLeg>(x, `preview ${legs[i].side} ${legs[i].asset}`)))
  },
} as const
