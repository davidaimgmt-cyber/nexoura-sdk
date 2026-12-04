// Pure builders for the eleven allowlisted selectors: local argument checks first (the same rules the
// contracts enforce where they are checkable offline), then the ABI encoding. Every result has value 0n (I-A2) and no
// non-redeem min is 0 (I-A3).
import {
  concatHex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  getContractAddress,
  isAddress,
  keccak256,
  maxUint256,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { allowedByAction, type AllowedFunction } from './allowlist.js'
import { fail } from './error-codes.js'
import type { Action, ActionArgs, Manifest, SwapLeg, TxRequest } from './types.js'

/** RecipeRegistry.MAX_ASSETS (RecipeRegistry.sol) */
export const MAX_ASSETS = 10
/** Portfolio.MAX_BATCH (Portfolio.sol) */
export const MAX_BATCH = 32
/** gas floors (P2): redeem forwards LEG_GAS per sold leg, withdrawBatch READ_GAS + TRANSFER_GAS per token */
export const REDEEM_GAS_PER_LEG = 1_030_000n
export const WITHDRAW_BATCH_GAS_PER_TOKEN = 430_000n
export const GAS_FLOOR_BASE = 300_000n

const SALT = /^0x[0-9a-fA-F]{64}$/
const SYMBOL = /^NXR-[A-Z0-9]{2,8}$/
const NAME = /^[A-Za-z0-9 -]{1,32}$/

const args = (field: string, message: string, extra: Record<string, unknown> = {}): never =>
  fail('ARGS_INVALID', `${field}: ${message}`, { field, ...extra })

const address = (v: unknown, field: string): Address => {
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) return args(field, 'not an address')
  const a = getAddress(v)
  return a === zeroAddress ? args(field, 'the zero address') : a
}

const uint = (v: unknown, field: string, min = 0n): bigint => {
  if (typeof v !== 'bigint') return args(field, 'not a bigint')
  if (v < min || v > maxUint256) return args(field, `out of range (min ${min})`)
  return v
}

const salt = (v: unknown): Hex => (typeof v === 'string' && SALT.test(v) ? (v.toLowerCase() as Hex) : args('salt', 'not 32 bytes of hex'))

const list = <T>(v: unknown, field: string, min: number, max: number): readonly T[] => {
  if (!Array.isArray(v)) return args(field, 'not an array')
  if (v.length < min || v.length > max) return args(field, `length ${v.length} outside ${min}..${max}`)
  return v as T[]
}

/** mint and createPortfolioAndMint: every min > 0 (the engine refuses MinOutZero) */
const mintMins = (v: unknown): bigint[] =>
  list<bigint>(v, 'minOuts', 1, MAX_ASSETS).map((x, i) => {
    const m = uint(x, `minOuts[${i}]`)
    return m === 0n ? fail('MIN_OUT_TOO_LOW', `minOuts[${i}] is 0`, { index: i }) : m
  })

const swapLegs = (v: unknown, field: string, m: Manifest, isSell: boolean): SwapLeg[] =>
  list<SwapLeg>(v, field, 0, MAX_BATCH).map((l, i) => {
    const asset = address(l?.asset, `${field}[${i}].asset`)
    if (isSell && asset === getAddress(m.usdg.address)) args(`${field}[${i}].asset`, 'USDG is never sold')
    const minOut = uint(l?.minOut, `${field}[${i}].minOut`)
    if (minOut === 0n) fail('MIN_OUT_TOO_LOW', `${field}[${i}].minOut is 0`, { field, index: i })
    return { asset, amountIn: uint(l?.amountIn, `${field}[${i}].amountIn`, 1n), minOut }
  })

/** Mirrors RecipeRegistry._checkAssets / BasketLib.validateWeights where checkable offline (feeds and routes are not). */
function recipeAssets(m: Manifest, assets: unknown, weights: unknown): { assets: Address[]; weightsBps: number[] } {
  const a = list<unknown>(assets, 'assets', 1, MAX_ASSETS).map((x, i) => address(x, `assets[${i}]`))
  const seen = new Set<string>()
  for (const [i, x] of a.entries()) {
    if (x === getAddress(m.usdg.address)) args(`assets[${i}]`, 'USDG is never a recipe asset')
    if (seen.has(x)) args(`assets[${i}]`, 'duplicate asset')
    seen.add(x)
  }
  const w = list<unknown>(weights, 'weightsBps', a.length, a.length).map((x, i) =>
    typeof x === 'number' && Number.isInteger(x) && x >= 100 && x <= 10_000 ? x : args(`weightsBps[${i}]`, 'not an integer in 100..10000'),
  )
  const sum = w.reduce((s, x) => s + x, 0)
  if (sum !== 10_000) args('weightsBps', `sum ${sum} is not 10000`)
  return { assets: a, weightsBps: w }
}

function identity(symbol: unknown, name: unknown): { symbol: string; name: string } {
  if (typeof symbol !== 'string' || !SYMBOL.test(symbol)) args('symbol', 'not NXR- followed by 2 to 8 of A-Z 0-9')
  if (typeof name !== 'string' || !NAME.test(name) || name.startsWith(' ') || name.endsWith(' ') || name.includes('  '))
    args('name', '1 to 32 of A-Z a-z 0-9 space hyphen, no leading, trailing or double space')
  return { symbol: symbol as string, name: name as string }
}

/** Positional arguments of each allowlisted function. */
function positional<A extends Action>(action: A, a: ActionArgs[A]): readonly unknown[] {
  const x = a as ActionArgs[Action] & Record<string, unknown>
  switch (action) {
    case 'approve':
      return [x.spender, x.amount]
    case 'createPortfolio':
      return [x.recipeId, x.salt]
    case 'createPortfolioAndMint':
      return [x.recipeId, x.salt, x.stableIn, x.minOuts, x.deadline]
    case 'mint':
      return [x.portfolio, x.stableIn, x.minOuts, x.deadline]
    case 'redeem':
      return [x.minOuts, x.deadline]
    case 'withdraw':
      return [x.token, x.amount]
    case 'withdrawBatch':
      return [x.tokens]
    case 'rebalance':
      return [x.targetRecipeId, x.sells, x.buys, x.deadline]
    case 'createRecipe':
      return [x.symbol, x.name, x.assets, x.weightsBps, x.isPublic]
    case 'publishVersion':
      return [x.seriesId, x.assets, x.weightsBps]
    case 'setVisibility':
      return [x.seriesId, x.isPublic]
  }
  throw new Error(`unknown action ${String(action)}`)
}

/** ABI-encodes an allowlisted call (no policy checks: builders and verifyTx's re-encoding use it). */
export function encodeAction<A extends Action>(action: A, a: ActionArgs[A]): Hex {
  const e = allowedByAction(action)
  return encodeFunctionData({ abi: [e.abi], functionName: e.abi.name, args: positional(action, a) as unknown[] })
}

/**
 * Decodes allowlisted calldata into named arguments. `to` supplies the portfolio for the portfolio-target actions
 * (their calldata does not name it). Throws on malformed data.
 */
export function decodeAction(e: AllowedFunction, data: Hex, to: Address): ActionArgs[Action] {
  const { args: p } = decodeFunctionData({ abi: [e.abi], data }) as { args: readonly unknown[] }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- positional ABI values, typed per action below
  const v = p as readonly any[]
  const portfolio = getAddress(to)
  const legs = (ls: readonly { asset: Address; amountIn: bigint; minOut: bigint }[]) =>
    ls.map((l) => ({ asset: getAddress(l.asset), amountIn: l.amountIn, minOut: l.minOut }))
  switch (e.action) {
    case 'approve':
      return { spender: getAddress(v[0]), amount: v[1] }
    case 'createPortfolio':
      return { recipeId: v[0], salt: v[1] }
    case 'createPortfolioAndMint':
      return { recipeId: v[0], salt: v[1], stableIn: v[2], minOuts: [...v[3]], deadline: v[4] }
    case 'mint':
      return { portfolio: getAddress(v[0]), stableIn: v[1], minOuts: [...v[2]], deadline: v[3] }
    case 'redeem':
      return { portfolio, minOuts: [...v[0]], deadline: v[1] }
    case 'withdraw':
      return { portfolio, token: getAddress(v[0]), amount: v[1] }
    case 'withdrawBatch':
      return { portfolio, tokens: (v[0] as Address[]).map((t) => getAddress(t)) }
    case 'rebalance':
      return { portfolio, targetRecipeId: v[0], sells: legs(v[1]), buys: legs(v[2]), deadline: v[3] }
    case 'createRecipe':
      return { symbol: v[0], name: v[1], assets: (v[2] as Address[]).map((t) => getAddress(t)), weightsBps: [...v[3]], isPublic: v[4] }
    case 'publishVersion':
      return { seriesId: v[0], assets: (v[1] as Address[]).map((t) => getAddress(t)), weightsBps: [...v[2]] }
    case 'setVisibility':
      return { seriesId: v[0], isPublic: v[1] }
  }
}

function tx<A extends Action>(m: Manifest, from: Address, to: Address, action: A, a: ActionArgs[A]): TxRequest<A> {
  return { chainId: m.chainId, from: address(from, 'from'), to: getAddress(to), data: encodeAction(action, a), value: 0n, action, args: a }
}

/** Builders: pure, offline, one per allowlisted selector. */
export const build = {
  /** USDG.approve(engine, amount): exactly the paired stableIn, never max (APPROVAL_NOT_EXACT). */
  approve(m: Manifest, from: Address, amount: bigint): TxRequest<'approve'> {
    const v = uint(amount, 'amount', 1n)
    if (v === maxUint256) fail('APPROVAL_NOT_EXACT', 'an unlimited approval is never built', { amount: v.toString() })
    return tx(m, from, m.usdg.address, 'approve', { spender: getAddress(m.contracts.portfolioEngine), amount: v })
  },
  createPortfolio(m: Manifest, from: Address, a: { recipeId: bigint; salt: Hex }): TxRequest<'createPortfolio'> {
    return tx(m, from, m.contracts.portfolioEngine, 'createPortfolio', { recipeId: uint(a.recipeId, 'recipeId', 1n), salt: salt(a.salt) })
  },
  createPortfolioAndMint(
    m: Manifest,
    from: Address,
    a: { recipeId: bigint; salt: Hex; stableIn: bigint; minOuts: readonly bigint[]; deadline: bigint },
  ): TxRequest<'createPortfolioAndMint'> {
    return tx(m, from, m.contracts.portfolioEngine, 'createPortfolioAndMint', {
      recipeId: uint(a.recipeId, 'recipeId', 1n),
      salt: salt(a.salt),
      stableIn: uint(a.stableIn, 'stableIn', 1n),
      minOuts: mintMins(a.minOuts),
      deadline: uint(a.deadline, 'deadline', 1n),
    })
  },
  mint(m: Manifest, from: Address, a: { portfolio: Address; stableIn: bigint; minOuts: readonly bigint[]; deadline: bigint }): TxRequest<'mint'> {
    return tx(m, from, m.contracts.portfolioEngine, 'mint', {
      portfolio: address(a.portfolio, 'portfolio'),
      stableIn: uint(a.stableIn, 'stableIn', 1n),
      minOuts: mintMins(a.minOuts),
      deadline: uint(a.deadline, 'deadline', 1n),
    })
  },
  /** redeem: a 0 min keeps that asset in kind (the only place a 0 min is legal). */
  redeem(m: Manifest, from: Address, a: { portfolio: Address; minOuts: readonly bigint[]; deadline: bigint }): TxRequest<'redeem'> {
    const portfolio = address(a.portfolio, 'portfolio')
    const minOuts = list<bigint>(a.minOuts, 'minOuts', 1, MAX_ASSETS).map((x, i) => uint(x, `minOuts[${i}]`))
    return tx(m, from, portfolio, 'redeem', { portfolio, minOuts, deadline: uint(a.deadline, 'deadline', 1n) })
  },
  withdraw(m: Manifest, from: Address, a: { portfolio: Address; token: Address; amount: bigint }): TxRequest<'withdraw'> {
    const portfolio = address(a.portfolio, 'portfolio')
    return tx(m, from, portfolio, 'withdraw', { portfolio, token: address(a.token, 'token'), amount: uint(a.amount, 'amount', 1n) })
  },
  withdrawBatch(m: Manifest, from: Address, a: { portfolio: Address; tokens: readonly Address[] }): TxRequest<'withdrawBatch'> {
    const portfolio = address(a.portfolio, 'portfolio')
    const tokens = list<Address>(a.tokens, 'tokens', 1, MAX_BATCH).map((t, i) => address(t, `tokens[${i}]`))
    if (new Set(tokens).size !== tokens.length) args('tokens', 'duplicate token')
    return tx(m, from, portfolio, 'withdrawBatch', { portfolio, tokens })
  },
  /** rebalance: sells of any held universe asset (never USDG), buys of target assets; every min > 0; each asset once. */
  rebalance(
    m: Manifest,
    from: Address,
    a: { portfolio: Address; targetRecipeId: bigint; sells: readonly SwapLeg[]; buys: readonly SwapLeg[]; deadline: bigint },
  ): TxRequest<'rebalance'> {
    const portfolio = address(a.portfolio, 'portfolio')
    const sells = swapLegs(a.sells, 'sells', m, true)
    const buys = swapLegs(a.buys, 'buys', m, false)
    // each asset at most once per side, never both sold and bought (verifyTx refuses the same)
    for (const [side, legs] of [['sells', sells], ['buys', buys]] as const)
      if (new Set(legs.map((l) => l.asset)).size !== legs.length) args(side, 'an asset is listed twice')
    const sold = new Set(sells.map((l) => l.asset))
    for (const [i, l] of buys.entries()) if (sold.has(l.asset)) args(`buys[${i}].asset`, 'also sold in this rebalance')
    return tx(m, from, portfolio, 'rebalance', {
      portfolio,
      targetRecipeId: uint(a.targetRecipeId, 'targetRecipeId', 1n),
      sells,
      buys,
      deadline: uint(a.deadline, 'deadline', 1n),
    })
  },
  createRecipe(
    m: Manifest,
    from: Address,
    a: { symbol: string; name: string; assets: readonly Address[]; weightsBps: readonly number[]; isPublic: boolean },
  ): TxRequest<'createRecipe'> {
    if (typeof a.isPublic !== 'boolean') args('isPublic', 'not a boolean')
    return tx(m, from, m.contracts.recipeRegistry, 'createRecipe', {
      ...identity(a.symbol, a.name),
      ...recipeAssets(m, a.assets, a.weightsBps),
      isPublic: a.isPublic,
    })
  },
  publishVersion(m: Manifest, from: Address, a: { seriesId: bigint; assets: readonly Address[]; weightsBps: readonly number[] }): TxRequest<'publishVersion'> {
    return tx(m, from, m.contracts.recipeRegistry, 'publishVersion', {
      seriesId: uint(a.seriesId, 'seriesId', 1n),
      ...recipeAssets(m, a.assets, a.weightsBps),
    })
  },
  setVisibility(m: Manifest, from: Address, a: { seriesId: bigint; isPublic: boolean }): TxRequest<'setVisibility'> {
    if (typeof a.isPublic !== 'boolean') args('isPublic', 'not a boolean')
    return tx(m, from, m.contracts.recipeRegistry, 'setVisibility', { seriesId: uint(a.seriesId, 'seriesId', 1n), isPublic: a.isPublic })
  },
} as const

/**
 * The least gas a redeem or withdrawBatch needs (P2), or null for other actions: redeem n x 1,030,000 + 300,000 with n
 * the legs it sells (non-zero mins), withdrawBatch n x 430,000 + 300,000 with n the tokens.
 */
export function gasFloor(action: Action, a: ActionArgs[Action]): bigint | null {
  if (action === 'redeem') {
    const n = BigInt((a as ActionArgs['redeem']).minOuts.filter((x) => x > 0n).length)
    return n * REDEEM_GAS_PER_LEG + GAS_FLOOR_BASE
  }
  if (action === 'withdrawBatch') return BigInt((a as ActionArgs['withdrawBatch']).tokens.length) * WITHDRAW_BATCH_GAS_PER_TOKEN + GAS_FLOOR_BASE
  return null
}

/**
 * The address engine.createPortfolio(..., salt) gives `owner` (PortfolioEngine.sol): CREATE2 from
 * the engine over keccak256(abi.encode(owner, salt)) with OZ 5.4 Clones' clone-with-immutable-args init code, the only
 * argument the 20-byte owner.
 */
export function predictPortfolio(m: Pick<Manifest, 'contracts'>, owner: Address, s: Hex): Address {
  const o = address(owner, 'owner')
  const impl = address(m.contracts.portfolioImplementation, 'portfolioImplementation')
  const initCode = concatHex(['0x61', '0x0041', '0x3d81600a3d39f3363d3d373d3d3d363d73', impl, '0x5af43d82803e903d91602b57fd5bf3', o])
  const create2Salt = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [o, salt(s)]))
  return getContractAddress({ opcode: 'CREATE2', from: getAddress(m.contracts.portfolioEngine), salt: create2Salt, bytecode: initCode })
}

interface WebCrypto {
  getRandomValues<T extends Uint8Array>(a: T): T
}

/**
 * A random 32-byte salt from the platform's Web Crypto (Node >= 20, browsers). `prefix4` (4 bytes) is an attribution
 * label only: anyone can choose any salt.
 */
export function randomSalt(prefix4?: Hex): Hex {
  const c = (globalThis as unknown as { crypto?: WebCrypto }).crypto
  if (!c?.getRandomValues) throw new Error('randomSalt: no Web Crypto in this runtime')
  const b = c.getRandomValues(new Uint8Array(32))
  if (prefix4 !== undefined) {
    if (!/^0x[0-9a-fA-F]{8}$/.test(prefix4)) args('prefix4', 'not 4 bytes of hex')
    for (let i = 0; i < 4; i++) b[i] = parseInt(prefix4.slice(2 + i * 2, 4 + i * 2), 16)
  }
  return toHex(b)
}
