// Build-your-own fund on the router stack: the user picks catalog assets and weights, creates a recipe from their own
// wallet, then mints it. Offline checks (identity rules, recipe shape, minimum leg, maximum trade), symbol generation,
// the verification of a mined recipe creation, and the on-chain check of a recipe offered for reuse.
//   1  validateCustomRecipe(pick, { catalog, limits })   every problem at once, the same codes as the API
//   2  verifyRouterTx(createRecipe, { expect: the pick })  the creation call, field by field
//   3  verifyRecipeCreated(receipt, ...)                 the only source of the new recipe id
//      (or checkRecipeReuse(...) for a recipe the user already has)
//   4  verifyRouterBatch(approve + mint, { minLegStable, maxTradeStable })
// Never mint into a recipe id you did not get from step 3 or a checked reuse: not a predicted id, not an API value,
// not a webhook payload.
import { decodeEventLog, getAddress, isAddress, isAddressEqual, stringToBytes, type Abi, type Address, type Hex } from 'viem'
import { readMany, type ReadCall } from './call.js'
import { fail, NexouraSdkError, type ErrorCode } from './error-codes.js'
import { recipeRegistryAbi } from './generated/abis.js'
import type { RouterManifest } from './router-manifest.js'
import type { ReadClient } from './types.js'

// ------------------------------------------------------------------ identity (the registry's symbol and name rules)

export type RecipeSymbolReason = 'length' | 'charset' | 'hyphen' | 'prefix'
export type RecipeNameReason = 'length' | 'charset' | 'space'

const enc = (s: string): Uint8Array => stringToBytes(String(s ?? ''))

/**
 * The registry's symbol rules: [A-Z0-9-], 3 to 12 bytes, no leading, trailing or double hyphen. The skeleton drops the
 * hyphens and maps 0 -> O, 1 -> I, 5 -> S, 8 -> B: two recipes cannot share one, and a reserved skeleton covers every
 * spelling of it.
 */
export function checkRecipeSymbol(symbol: string): { ok: boolean; skeleton: string | null; reason?: RecipeSymbolReason } {
  const s = enc(symbol)
  const n = s.length
  if (n < 3 || n > 12) return { ok: false, skeleton: null, reason: 'length' }
  let skel = ''
  let prevHyphen = false
  for (let i = 0; i < n; i++) {
    let c = s[i]!
    if (c === 0x2d) {
      if (i === 0 || i === n - 1 || prevHyphen) return { ok: false, skeleton: null, reason: 'hyphen' }
      prevHyphen = true
      continue
    }
    prevHyphen = false
    if (c === 0x30) c = 0x4f
    else if (c === 0x31) c = 0x49
    else if (c === 0x35) c = 0x53
    else if (c === 0x38) c = 0x42
    else if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x32 && c <= 0x39))) return { ok: false, skeleton: null, reason: 'charset' }
    skel += String.fromCharCode(c)
  }
  return { ok: true, skeleton: skel }
}

/** The skeleton of a symbol, or null when it breaks the rules. */
export const recipeSymbolSkeleton = (symbol: string): string | null => checkRecipeSymbol(symbol).skeleton

/** A valid symbol that is NXR- followed by 2 to 8 of [A-Z0-9] (every creator must use one). */
export function recipeSymbolPrefixOk(symbol: string): boolean {
  const c = checkRecipeSymbol(symbol)
  if (!c.ok || c.skeleton === null) return false
  const n = enc(symbol).length
  return n >= 6 && String(symbol).startsWith('NXR-') && c.skeleton.length === n - 1
}

/** The suffix skeleton (after NXR) starts with NXR or contains NEXOURA: owner only. */
export function recipeSymbolBrand(symbol: string): boolean {
  if (!recipeSymbolPrefixOk(symbol)) return false
  const suffix = recipeSymbolSkeleton(symbol)!.slice(3)
  return suffix.startsWith('NXR') || suffix.includes('NEXOURA')
}

/**
 * The registry's name rules: [A-Za-z0-9 -], 1 to 32 bytes, no leading, trailing or double space. `brand`: the name
 * (case-insensitive, 0 -> O, 1 -> I) contains NXR, contains NEXOURA once spaces and hyphens are removed, or spells NXR
 * across whole words: owner only.
 */
export function checkRecipeName(name: string): { ok: boolean; brand: boolean; reason?: RecipeNameReason } {
  const s = enc(name)
  const n = s.length
  if (n === 0 || n > 32) return { ok: false, brand: false, reason: 'length' }
  let up = ''
  let packed = ''
  const starts = new Set<number>()
  const ends = new Set<number>()
  let prevSpace = false
  let prevSep = true
  for (let i = 0; i < n; i++) {
    let c = s[i]!
    if (c === 0x20) {
      if (i === 0 || i === n - 1 || prevSpace) return { ok: false, brand: false, reason: 'space' }
      prevSpace = true
    } else {
      prevSpace = false
      if (c >= 0x61 && c <= 0x7a) c -= 32
      else if (c === 0x30) c = 0x4f
      else if (c === 0x31) c = 0x49
      else if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x32 && c <= 0x39) || c === 0x2d)) return { ok: false, brand: false, reason: 'charset' }
    }
    up += String.fromCharCode(c)
    if (c === 0x20 || c === 0x2d) {
      if (!prevSep) ends.add(packed.length - 1)
      prevSep = true
    } else {
      if (prevSep) starts.add(packed.length)
      packed += String.fromCharCode(c)
      prevSep = false
    }
  }
  if (!prevSep) ends.add(packed.length - 1)
  let wordsNXR = false
  for (let j = packed.indexOf('NXR'); j >= 0 && !wordsNXR; j = packed.indexOf('NXR', j + 1)) wordsNXR = starts.has(j) && ends.has(j + 2)
  return { ok: true, brand: up.includes('NXR') || packed.includes('NEXOURA') || wordsNXR }
}

// ------------------------------------------------------------------ generated symbols

/** 32 characters whose skeleton is themselves (no 0, 1, 5 or 8): a generated symbol is its own skeleton. */
export const GENERATED_SYMBOL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234679'
/** The shape of a generated symbol. Accepted for private recipes only; a public recipe needs a symbol of your own. */
export const GENERATED_SYMBOL = /^NXR-U[A-Z234679]{7}$/

export const isGeneratedSymbol = (symbol: unknown): boolean => typeof symbol === 'string' && GENERATED_SYMBOL.test(symbol)

const defaultRandom = (n: number): Uint8Array => {
  const c = (globalThis as { crypto?: { getRandomValues?: (a: Uint8Array) => Uint8Array } }).crypto
  if (!c?.getRandomValues) return fail('ARGS_INVALID', 'no cryptographic random source: pass one', { field: 'random' })
  return c.getRandomValues(new Uint8Array(n))
}

/**
 * NXR-U plus 7 characters drawn from a cryptographic random source (uniform: 32 characters, 5 bits per byte). Never
 * derived from an address, a time or a counter. A collision with an existing or reserved symbol is possible, though
 * rare: check it (seriesBySymbol, isReservedSymbol) and draw again.
 */
export function generateRecipeSymbol(random: (n: number) => Uint8Array = defaultRandom): string {
  const b = random(7)
  if (!(b instanceof Uint8Array) || b.length !== 7) return fail('ARGS_INVALID', 'the random source must return 7 bytes', { field: 'random' })
  let out = 'NXR-U'
  for (const x of b) out += GENERATED_SYMBOL_ALPHABET[x & 31]
  return out
}

// ------------------------------------------------------------------ limits

export interface CustomLimits {
  maxAssets: number
  minWeightBps: number
  weightStepBps: number
  weightSumBps: number
  /** the smallest USDG amount (base units) a buy leg may get, and the smallest oracle value of a sell leg */
  minLegStable: bigint
  /** the largest USDG amount (base units) of one mint, or of a rebalance's buys */
  maxTradeStable: bigint
  stableDecimals: number
}

/**
 * The defaults: the registry's shape rules, 1 USDG per leg (a fee or a rounding of one base unit per hop is a large
 * share of a smaller leg, which then fails the 1 % oracle floor and wastes the user's gas), 10,000 USDG per trade.
 */
export const CUSTOM_LIMITS: Readonly<CustomLimits> = Object.freeze({
  maxAssets: 10,
  minWeightBps: 100,
  weightStepBps: 1,
  weightSumBps: 10_000,
  minLegStable: 1_000_000n,
  maxTradeStable: 10_000_000_000n,
  stableDecimals: 6,
})

/**
 * The limits with a narrower override: an override can only raise the minimum leg and lower the maximum trade, never
 * the reverse.
 */
export function narrowLimits(base: CustomLimits, o?: { minLegStable?: bigint | null; maxTradeStable?: bigint | null } | null): CustomLimits {
  const out = { ...base }
  if (o?.minLegStable != null && o.minLegStable > out.minLegStable) out.minLegStable = o.minLegStable
  if (o?.maxTradeStable != null && o.maxTradeStable < out.maxTradeStable) out.maxTradeStable = o.maxTradeStable
  return out
}

/** USDG per leg as the router splits it: each leg rounded down by its weight, the remainder to the last leg. */
export function splitStable(stableIn: bigint, weightsBps: readonly number[]): bigint[] {
  let used = 0n
  return weightsBps.map((w, i) => {
    const amt = i === weightsBps.length - 1 ? stableIn - used : (stableIn * BigInt(w)) / 10_000n
    used += amt
    return amt
  })
}

/** The smallest stableIn that gives every leg at least minLegStable (0 for no weights). */
export function minStableInFor(weightsBps: readonly number[], minLegStable: bigint): bigint {
  let need = 0n
  for (const w of weightsBps) {
    if (!(Number.isInteger(w) && w > 0)) continue
    const x = (minLegStable * 10_000n + BigInt(w) - 1n) / BigInt(w)
    if (x > need) need = x
  }
  return need
}

// ------------------------------------------------------------------ validation

export interface CustomPick {
  assets: readonly string[]
  weightsBps: readonly number[]
  stableIn?: bigint
  symbol?: string
  name?: string
  isPublic?: boolean
}

export interface CustomProblem {
  code: ErrorCode
  field: string
  index?: number
  reason?: string
  message: string
}

export interface CustomValidation {
  ok: boolean
  problems: CustomProblem[]
  /** the smallest stableIn that meets the minimum leg (decimal base units), null when the weights are invalid */
  minStableIn: bigint | null
  /** the USDG each leg gets at `stableIn` (empty without one, or with invalid weights) */
  legs: { asset: Address; weightBps: number; stableIn: bigint }[]
}

/** The assets a catalog may hold: router manifest assets that are not equity. */
export function catalogAssets(m: Pick<RouterManifest, 'assets'>): Address[] {
  return m.assets.filter((a) => a.equity !== true).map((a) => getAddress(a.address))
}

/**
 * Offline checks of a pick, every problem at once (the API's /custom/validate gives the same codes, plus the chain's
 * answer on the symbol). `catalog`: the assets the user may pick (catalogAssets of a manifest you trust, possibly
 * narrowed); anything else is ASSET_NOT_IN_CATALOG.
 */
export function validateCustomRecipe(pick: CustomPick, o: { catalog: readonly Address[]; limits?: CustomLimits }): CustomValidation {
  const L = o.limits ?? CUSTOM_LIMITS
  const problems: CustomProblem[] = []
  const add = (code: ErrorCode, field: string, message: string, extra: { index?: number; reason?: string } = {}) => problems.push({ code, field, message, ...extra })
  const assets = Array.isArray(pick.assets) ? pick.assets : []
  const weights = Array.isArray(pick.weightsBps) ? pick.weightsBps : []
  const shape = (reason: string, field: string, message: string, index?: number) => add('RECIPE_SHAPE_INVALID', field, message, { reason, ...(index !== undefined ? { index } : {}) })
  if (!assets.length) shape('no-assets', 'assets', 'Pick at least one asset.')
  if (assets.length > L.maxAssets) shape('too-many', 'assets', `Pick at most ${L.maxAssets} assets.`)
  if (weights.length !== assets.length) shape('length', 'weightsBps', 'Give one weight per asset.')
  const seen = new Set<string>()
  const catalog = new Set(o.catalog.map((a) => getAddress(a)))
  const clean: Address[] = []
  assets.forEach((a, i) => {
    if (typeof a !== 'string' || !isAddress(a, { strict: false })) return shape('address', `assets[${i}]`, 'Not an address.', i)
    const k = getAddress(a)
    clean.push(k)
    if (seen.has(k)) shape('duplicate', `assets[${i}]`, `${k} is picked twice.`, i)
    seen.add(k)
    if (!catalog.has(k)) add('ASSET_NOT_IN_CATALOG', `assets[${i}]`, `${k} is not a catalog asset on this chain.`, { index: i })
  })
  let sum = 0
  let weightsOk = weights.length === assets.length && weights.length > 0
  weights.forEach((w, i) => {
    if (!Number.isInteger(w) || w < L.minWeightBps || w > L.weightSumBps || (w - L.minWeightBps) % L.weightStepBps !== 0) {
      weightsOk = false
      shape('weight-low', `weightsBps[${i}]`, `Each weight is a whole number of bps from ${L.minWeightBps} to ${L.weightSumBps}.`, i)
    } else sum += w
  })
  if (weightsOk && sum !== L.weightSumBps) {
    weightsOk = false
    shape('weight-sum', 'weightsBps', `The weights sum to ${sum} bps; they must sum to ${L.weightSumBps}.`)
  }
  // identity: a public recipe needs a symbol of its own; a generated symbol is for private recipes only
  if (pick.symbol !== undefined) {
    const sym = String(pick.symbol)
    if (!recipeSymbolPrefixOk(sym)) add('RECIPE_IDENTITY_INVALID', 'symbol', 'A symbol is NXR- followed by 2 to 8 of A-Z and 0-9.', { reason: 'symbol-format' })
    else if (recipeSymbolBrand(sym)) add('SYMBOL_UNAVAILABLE', 'symbol', 'This symbol is reserved for the operator.', { reason: 'brand' })
    else if (pick.isPublic === true && isGeneratedSymbol(sym)) add('RECIPE_IDENTITY_INVALID', 'symbol', 'A generated symbol (NXR-U...) is for private recipes only: give a public recipe a symbol of your own.', { reason: 'generated-public' })
  } else if (pick.isPublic === true) add('RECIPE_IDENTITY_INVALID', 'symbol', 'A public recipe needs a symbol of your own.', { reason: 'symbol-required' })
  if (pick.name !== undefined) {
    const n = checkRecipeName(String(pick.name))
    if (!n.ok) add('RECIPE_IDENTITY_INVALID', 'name', 'A name is 1 to 32 of A-Z, a-z, 0-9, space and hyphen, with single spaces between words.', { reason: 'name-format' })
    else if (n.brand) add('RECIPE_IDENTITY_INVALID', 'name', 'This name uses the operator brand.', { reason: 'name-brand' })
  }
  const minStableIn = weightsOk ? minStableInFor(weights, L.minLegStable) : null
  let legs: CustomValidation['legs'] = []
  if (pick.stableIn !== undefined) {
    const x = pick.stableIn
    if (typeof x !== 'bigint' || x <= 0n) add('RECIPE_SHAPE_INVALID', 'stableIn', 'stableIn is a positive amount of USDG base units.', { reason: 'stable-in' })
    else {
      if (x > L.maxTradeStable) add('TRADE_ABOVE_MAX', 'stableIn', `At most ${L.maxTradeStable} USDG base units per trade.`)
      if (weightsOk && clean.length === weights.length) {
        const amounts = splitStable(x, weights)
        legs = clean.map((asset, i) => ({ asset, weightBps: weights[i]!, stableIn: amounts[i]! }))
        if (amounts.some((a) => a < L.minLegStable)) add('LEG_BELOW_MIN', 'stableIn', `Every leg needs at least ${L.minLegStable} USDG base units: put in at least ${minStableIn}.`)
      }
    }
  }
  return { ok: problems.length === 0, problems, minStableIn, legs }
}

// ------------------------------------------------------------------ the mined creation

/** A transaction receipt as viem returns it (only these fields are read). `from` and `to` are never trusted. */
export interface ReceiptLike {
  status: 'success' | 'reverted' | string
  blockNumber: bigint
  transactionHash?: Hex
  logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[]
}

export interface RecipeCreatedExpect {
  symbol: string
  name: string
  assets: readonly Address[]
  weightsBps: readonly number[]
  isPublic: boolean
}

const registryAbi = recipeRegistryAbi as unknown as Abi
const notVerified = (field: string, message: string, extra: Record<string, unknown> = {}): never => {
  throw new NexouraSdkError('RECIPE_CREATION_NOT_VERIFIED', message, { field, ...extra })
}
const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => isAddress(x, { strict: false }) && isAddress(b[i]!, { strict: false }) && isAddressEqual(x as Address, b[i] as Address))
const sameNums = (a: readonly (number | bigint)[], b: readonly (number | bigint)[]) => a.length === b.length && a.every((x, i) => Number(x) === Number(b[i]))

/**
 * The new recipe's id from a mined creation, bound to the manifest's registry, the creator and every field you asked
 * for. Only logs emitted by the manifest's registry count, and exactly one RecipeCreated must be among them: version 1,
 * creator == expectedFrom, symbol, name, assets (in order), weights and visibility equal to `expect`. The receipt's
 * `from` and `to` are not used, so a smart account (a Safe, an ERC-4337 account, an EIP-7702 batch) works the same.
 * `client` (required, your own RPC): its chain must be the manifest's, and the registry is read at the receipt's block
 * (getRecipe) and must agree.
 */
export async function verifyRecipeCreated(
  receipt: ReceiptLike,
  ctx: { manifest: RouterManifest; expectedFrom: Address; expect: RecipeCreatedExpect; client: ReadClient },
): Promise<{ recipeId: bigint; seriesId: bigint; blockNumber: bigint }> {
  const m = ctx.manifest
  // the chain binding is required: the same registry address can exist on another chain (a local fork, a testnet)
  if (!ctx.client || typeof ctx.client.getChainId !== 'function' || typeof ctx.client.call !== 'function') return fail('VERIFY_NEEDS_CLIENT', 'verifyRecipeCreated needs your own RPC client of the manifest chain', { field: 'client' })
  if (!receipt || typeof receipt !== 'object' || !Array.isArray(receipt.logs)) return notVerified('receipt', 'not a receipt')
  if (receipt.status !== 'success') return notVerified('status', 'the creation did not succeed')
  if (typeof receipt.blockNumber !== 'bigint') return notVerified('blockNumber', 'the receipt has no block number')
  const e = ctx.expect
  if (!e || typeof e !== 'object') return notVerified('expect', 'no expected recipe given')
  const found: { recipeId: bigint; seriesId: bigint; version: number; creator: Address; symbol: string; name: string; assets: readonly Address[]; weightsBps: readonly number[]; isPublic: boolean }[] = []
  for (const log of receipt.logs) {
    if (typeof log?.address !== 'string' || !isAddress(log.address, { strict: false }) || !isAddressEqual(log.address as Address, m.contracts.recipeRegistry)) continue
    let d: { eventName: string; args: Record<string, unknown> }
    try {
      d = decodeEventLog({ abi: registryAbi, topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true }) as unknown as typeof d
    } catch {
      continue
    }
    if (d.eventName !== 'RecipeCreated') continue
    const a = d.args
    found.push({
      recipeId: a.recipeId as bigint,
      seriesId: a.seriesId as bigint,
      version: Number(a.version),
      creator: getAddress(a.creator as Address),
      symbol: a.symbol as string,
      name: a.name as string,
      assets: (a.assets as Address[]).map((x) => getAddress(x)),
      weightsBps: (a.weightsBps as readonly (number | bigint)[]).map(Number),
      isPublic: a.isPublic === true,
    })
  }
  if (found.length !== 1) return notVerified('logs', `expected exactly one RecipeCreated from the registry, found ${found.length}`, { count: found.length })
  const r = found[0]!
  if (!isAddress(ctx.expectedFrom, { strict: false }) || !isAddressEqual(r.creator, ctx.expectedFrom)) notVerified('creator', 'the recipe was created by another account')
  if (r.version !== 1) notVerified('version', `version ${r.version}: not a new recipe`)
  if (r.symbol !== e.symbol) notVerified('symbol', 'the symbol differs from the request')
  if (r.name !== e.name) notVerified('name', 'the name differs from the request')
  if (!sameList(r.assets, e.assets)) notVerified('assets', 'the assets differ from the request')
  if (!sameNums(r.weightsBps, e.weightsBps)) notVerified('weightsBps', 'the weights differ from the request')
  if (r.isPublic !== e.isPublic) notVerified('isPublic', 'the visibility differs from the request')
  {
    if ((await ctx.client.getChainId()) !== m.chainId) fail('TX_CHAIN_MISMATCH', 'the RPC is another chain than the manifest')
    const [g] = await readMany(ctx.client, [regCall(m, 'getRecipe', [r.recipeId])], { blockNumber: receipt.blockNumber, multicall3: null })
    if (!g?.ok) return notVerified('chain', 'the registry did not answer getRecipe at the receipt block')
    const info = g.result as { creator: Address; symbol: string; name: string; assets: readonly Address[]; weightsBps: readonly (number | bigint)[]; isPublic: boolean; version: number | bigint }
    if (!isAddressEqual(info.creator, r.creator) || info.symbol !== r.symbol || info.name !== r.name || !sameList(info.assets, r.assets) || !sameNums(info.weightsBps, r.weightsBps) || info.isPublic !== r.isPublic || Number(info.version) !== 1)
      notVerified('chain', 'the registry on this chain does not hold the recipe the receipt names')
  }
  return { recipeId: r.recipeId, seriesId: r.seriesId, blockNumber: receipt.blockNumber }
}

const regCall = (m: RouterManifest, functionName: string, args: readonly unknown[]): ReadCall => ({ address: m.contracts.recipeRegistry, abi: registryAbi, functionName, args })

/**
 * Checks on chain a recipe offered for reuse (an untrusted hint, such as the API's existingRecipeId) before you mint
 * into it: created by `from`, the same assets and weights as the pick (as pairs, in any order), not delisted, and
 * usable by `from`. Returns the id; throws RECIPE_NOT_USABLE otherwise.
 */
export async function checkRecipeReuse(
  client: ReadClient,
  m: RouterManifest,
  recipeId: bigint,
  pick: { from: Address; assets: readonly Address[]; weightsBps: readonly number[] },
  o: { blockNumber?: bigint } = {},
): Promise<bigint> {
  if (typeof recipeId !== 'bigint' || recipeId < 1n) return fail('ARGS_INVALID', 'recipeId must be a positive bigint', { field: 'recipeId' })
  if ((await client.getChainId()) !== m.chainId) return fail('TX_CHAIN_MISMATCH', 'the RPC is another chain than the manifest')
  const [g, u] = await readMany(client, [regCall(m, 'getRecipe', [recipeId]), regCall(m, 'canUse', [recipeId, pick.from])], { ...o, multicall3: m.multicall3 })
  if (!g?.ok || !u?.ok) return fail('UPSTREAM_RPC_UNAVAILABLE', 'the registry did not answer')
  const info = g.result as { creator: Address; assets: readonly Address[]; weightsBps: readonly (number | bigint)[]; delisted: boolean }
  const no = (reason: string, message: string): never => fail('RECIPE_NOT_USABLE', message, { recipeId: recipeId.toString(), reason })
  if (!isAddressEqual(info.creator, pick.from)) no('creator', 'the recipe was created by another account')
  const key = (as: readonly string[], ws: readonly (number | bigint)[]) =>
    as
      .map((a, i) => `${getAddress(a as Address)}:${Number(ws[i])}`)
      .sort()
      .join(',')
  if (info.assets.length !== pick.assets.length || key(info.assets, info.weightsBps) !== key(pick.assets, pick.weightsBps)) no('shape', 'the recipe holds other assets or weights than the pick')
  if (info.delisted) no('delisted', 'the recipe is delisted')
  if (u.result !== true) no('can-use', 'the recipe is not usable by this account')
  return recipeId
}
