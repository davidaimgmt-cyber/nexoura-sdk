// decodeError: revert data -> catalogue code. Mapped by 4-byte selector, never by name: the stack has name
// collisions with different signatures (RecipeNotUsable(uint256) on Portfolio vs (uint256,address) on the engine;
// the registry's NoFeed(address) / NoRoute(address) errors vs the Status members). REVERT_CODES is typed over every
// signature in the generated table, so a new contract error without a mapping is a compile error.
import { decodeErrorResult, type Abi, type Hex } from 'viem'
import { NexouraSdkError, statusToCode, type ErrorCode } from './error-codes.js'
import { POOLED_ERRORS, PORTFOLIO_ERRORS, type PortfolioErrorSignature } from './generated/errors.js'

export * from './error-codes.js'

export const REVERT_CODES: Readonly<Record<PortfolioErrorSignature, ErrorCode>> = Object.freeze({
  'AdapterNotAllowed(address)': 'NO_ROUTE',
  'AlreadyInitialized()': 'ADMIN_ONLY',
  'AmountTooLarge()': 'LEG_SWAP_FAILED', // UniswapV4Adapter (SDK 0.2.0): a failed v4 leg
  'AnswerOutOfBounds(address,int256,int256,int256)': 'PRICE_INVALID',
  'AssetNotDelivered(address,uint256,uint256)': 'TOKEN_TRANSFER_FAILED',
  'ChangeExpired(bytes32,uint256)': 'ADMIN_ONLY',
  'ChangeNotReady(bytes32,uint256)': 'ADMIN_ONLY',
  'CloneArgumentsTooLong()': 'INTERNAL',
  'CloneMismatch(address,address)': 'INTERNAL',
  'ConfigDelayTooLong(uint256)': 'ADMIN_ONLY',
  'ConfigDelayTooShort(uint256)': 'ADMIN_ONLY',
  'Create2EmptyBytecode()': 'INTERNAL',
  'CreationAndMintPaused()': 'CREATION_PAUSED',
  'CreationClosed()': 'CREATION_CLOSED',
  'DeadlineExpired(uint256)': 'DEADLINE_EXPIRED',
  'DuplicateAsset(address)': 'RECIPE_IDENTITY_INVALID',
  'EquityAlreadySet(address)': 'ADMIN_ONLY',
  'ExactOutputUnsupported()': 'LEG_SWAP_FAILED', // UniswapV4Adapter (SDK 0.2.0): a failed v4 leg
  'ExcessiveInput()': 'LEG_SWAP_FAILED',
  'FailedDeployment()': 'PORTFOLIO_EXISTS',
  'FeedNotSet(address)': 'NO_FEED',
  'FeesNotZero(uint16,uint16)': 'ADMIN_ONLY', // PortfolioRouter constructor (SDK 0.3.0)
  'FeedTimestampInFuture(address,uint256)': 'PRICE_INVALID',
  'FeeTooHigh(uint16)': 'ADMIN_ONLY',
  'GuardianIsOwner()': 'ADMIN_ONLY',
  'InsufficientBalance(uint256,uint256)': 'INTERNAL',
  'InsufficientOutput()': 'LEG_OUTSIDE_ORACLE_BOUND',
  'InvalidAddress(address)': 'ARGS_INVALID',
  'InvalidAnswer(address,int256)': 'PRICE_INVALID',
  'InvalidAsset(address)': 'RECIPE_IDENTITY_INVALID',
  'InvalidFeedConfig(address)': 'ADMIN_ONLY',
  'InvalidName(string)': 'RECIPE_IDENTITY_INVALID',
  'InvalidPath()': 'LEG_SWAP_FAILED',
  'InvalidRoute(address)': 'ADMIN_ONLY',
  'InvalidSymbol(string)': 'RECIPE_IDENTITY_INVALID',
  'LegBelowOracleBound(address,uint256)': 'LEG_OUTSIDE_ORACLE_BOUND',
  'LegSwapFailed(address,bytes)': 'LEG_SWAP_FAILED',
  'LegZero(uint256)': 'LEG_ZERO',
  'LengthMismatch()': 'ARGS_INVALID',
  'MinOutZero(uint256)': 'MIN_OUT_ZERO',
  'NameReserved(string)': 'RECIPE_IDENTITY_INVALID',
  'NewMoneyRefused(uint256,uint256)': 'NEW_MONEY_REFUSED',
  'NoAssets()': 'RECIPE_IDENTITY_INVALID',
  'NoLegs()': 'ARGS_INVALID', // PortfolioRouter (SDK 0.3.0)
  'NoFeed(address)': 'ASSET_NOT_IN_UNIVERSE',
  'NoPendingChange(bytes32)': 'ADMIN_ONLY',
  'NoRoute(address)': 'ASSET_NOT_IN_UNIVERSE',
  'NotAClone()': 'NOT_AUTHORIZED',
  'NotAnAdapter(address)': 'ADMIN_ONLY',
  'NotCreator(uint256,address)': 'NOT_AUTHORIZED',
  'NotInitialized()': 'ADMIN_ONLY',
  'NotInRecipe(address)': 'ASSET_NOT_IN_RECIPE',
  'NotInRecipe(uint256,address)': 'ASSET_NOT_IN_RECIPE', // PortfolioRouter rebalance: sell a delisted asset through redeem
  'NotInUniverse(address)': 'ASSET_NOT_IN_UNIVERSE',
  'NotOwner(address)': 'NOT_PORTFOLIO_OWNER',
  'NotPoolManager()': 'LEG_SWAP_FAILED', // UniswapV4Adapter (SDK 0.2.0): a failed v4 leg
  'NotPortfolio(address)': 'PORTFOLIO_NOT_FOUND',
  'NotPortfolioOwner(address)': 'NOT_PORTFOLIO_OWNER',
  'NotSelf()': 'NOT_AUTHORIZED',
  'OracleStale(address,uint256,uint256)': 'PRICE_STALE',
  'OutOfGasForLeg()': 'OUT_OF_GAS_FOR_LEG',
  'OutOfGasForTransfer()': 'OUT_OF_GAS_FOR_LEG',
  'OwnableInvalidOwner(address)': 'ADMIN_ONLY',
  'OwnableUnauthorizedAccount(address)': 'NOT_AUTHORIZED',
  'PartialFill(uint256,uint256)': 'LEG_SWAP_FAILED', // UniswapV4Adapter (SDK 0.2.0): a failed v4 leg
  'PortfolioExists(address)': 'PORTFOLIO_EXISTS',
  'PriceGuard(address,uint8)': 'PRICE_INVALID', // replaced by the status's own code in decodeError
  'ReceivedMismatch(address,uint256,uint256)': 'TOKEN_TRANSFER_FAILED',
  'RecipeNotUsable(uint256,address)': 'RECIPE_NOT_USABLE',
  'RecipeNotUsable(uint256)': 'RECIPE_NOT_USABLE',
  'ReentrancyGuardReentrantCall()': 'REENTRANT',
  'ReentrantView()': 'REENTRANT',
  'RenounceDisabled()': 'ADMIN_ONLY',
  'RoundIncomplete(address)': 'PRICE_INVALID',
  'RouteNotSet(address)': 'NO_ROUTE',
  'SafeERC20FailedOperation(address)': 'TOKEN_TRANSFER_FAILED',
  'SequencerDown()': 'PRICE_INVALID',
  'SequencerGracePeriod(uint256)': 'PRICE_INVALID',
  'SettleMismatch(uint256,uint256)': 'LEG_SWAP_FAILED', // UniswapV4Adapter (SDK 0.2.0): a failed v4 leg
  'SlippageTooHigh(uint16)': 'ADMIN_ONLY',
  'SpentMismatch(address,uint256,uint256)': 'TOKEN_TRANSFER_FAILED',
  'SwapsPaused()': 'SWAPS_PAUSED',
  'SymbolNeedsPrefix(string)': 'RECIPE_IDENTITY_INVALID',
  'SymbolReserved(string)': 'RECIPE_IDENTITY_INVALID',
  'SymbolTaken(string,uint256)': 'RECIPE_IDENTITY_INVALID',
  'TooManyAssets(uint256)': 'RECIPE_IDENTITY_INVALID',
  'TooManyLegs(uint256)': 'ARGS_INVALID', // PortfolioRouter (SDK 0.3.0): at most MAX_LEGS per side
  'TooManyTokens(uint256)': 'ARGS_INVALID',
  'TransferAmountMismatch(address,uint256,uint256)': 'TOKEN_TRANSFER_FAILED',
  'UnexpectedCallback()': 'LEG_SWAP_FAILED', // UniswapV4Adapter (SDK 0.2.0): a failed v4 leg
  'UnknownRecipe(uint256)': 'RECIPE_NOT_FOUND',
  'UnknownSeries(uint256)': 'RECIPE_NOT_FOUND',
  'UnsupportedDecimals(address,uint8)': 'RECIPE_IDENTITY_INVALID',
  'WeightsSumInvalid(uint256)': 'RECIPE_IDENTITY_INVALID',
  'WeightTooLow(uint256,uint256)': 'RECIPE_IDENTITY_INVALID',
  'WrongRegistry(address)': 'ADMIN_ONLY',
  'ZeroAmount()': 'ARGS_INVALID',
})

export interface DecodedError {
  code: ErrorCode
  /** the error's name when known (also for pooled-only errors, Error and Panic) */
  name: string | null
  signature: string | null
  /** decoded arguments by name (bigints kept as bigint) */
  args: Record<string, unknown> | null
  /** asset (PriceGuard, LegSwapFailed, ...), reason (identity errors, Error(string), Panic) */
  details: Record<string, unknown>
  /** LegSwapFailed's inner reason, decoded */
  inner?: DecodedError
  data: Hex
}

const ERROR_STRING = '0x08c379a0'
const PANIC = '0x4e487b71'
const BY_SELECTOR = new Map<string, (typeof PORTFOLIO_ERRORS)[number]>(PORTFOLIO_ERRORS.map((e) => [e.selector, e]))
const POOLED = new Map<string, (typeof POOLED_ERRORS)[number]>(POOLED_ERRORS.map((e) => [e.selector, e]))
const HEX = /^0x([0-9a-fA-F]{2})*$/

const unknown = (data: Hex, name: string | null = null, details: Record<string, unknown> = {}): DecodedError => ({
  code: 'UNKNOWN_REVERT',
  name,
  signature: null,
  args: null,
  details,
  data,
})

/** Revert data -> catalogue code, by selector. Never throws. */
export function decodeError(data: Hex | null | undefined, depth = 0): DecodedError {
  if (typeof data !== 'string' || !HEX.test(data) || data.length < 10) return unknown((typeof data === 'string' && HEX.test(data) ? data : '0x') as Hex)
  const raw = data.toLowerCase() as Hex
  const selector = raw.slice(0, 10)
  if (selector === ERROR_STRING || selector === PANIC) {
    try {
      const r = decodeErrorResult({ data: raw })
      const reason = selector === PANIC ? `panic 0x${(r.args[0] as bigint).toString(16)}` : String(r.args[0])
      return unknown(raw, r.errorName, { reason })
    } catch {
      return unknown(raw)
    }
  }
  const e = BY_SELECTOR.get(selector)
  if (!e) return unknown(raw, POOLED.get(selector)?.name ?? null)
  let named: Record<string, unknown>
  try {
    const r = decodeErrorResult({ abi: [e.abi] as unknown as Abi, data: raw })
    named = {}
    e.abi.inputs.forEach((p, i) => (named[p.name || `arg${i}`] = (r.args as readonly unknown[])[i]))
  } catch {
    return { ...unknown(raw, e.name), signature: e.signature }
  }
  let code: ErrorCode = REVERT_CODES[e.signature]
  const details: Record<string, unknown> = {}
  if (typeof named.asset === 'string') details.asset = named.asset
  let inner: DecodedError | undefined
  if (e.signature === 'PriceGuard(address,uint8)') {
    const s = statusToCode(Number(named.status))
    code = s === 'OK' ? 'UNKNOWN_STATUS' : s
  } else if (e.signature === 'LegSwapFailed(address,bytes)' && depth < 3) {
    inner = decodeError(named.reason as Hex, depth + 1)
  }
  if (code === 'RECIPE_IDENTITY_INVALID') details.reason = e.name
  return { code, name: e.name, signature: e.signature, args: named, details, ...(inner ? { inner } : {}), data: raw }
}

/** The revert data inside a thrown RPC/viem error, or null (walks .cause and .data). */
export function revertDataOf(e: unknown): Hex | null {
  let cur: unknown = e
  for (let i = 0; i < 12 && cur && typeof cur === 'object'; i++) {
    const o = cur as { data?: unknown; cause?: unknown }
    if (typeof o.data === 'string' && HEX.test(o.data) && o.data.length >= 10) return o.data as Hex
    if (o.data && typeof o.data === 'object') {
      const d = (o.data as { data?: unknown }).data
      if (typeof d === 'string' && HEX.test(d) && d.length >= 10) return d as Hex
    }
    cur = o.cause
  }
  return null
}

/** A NexouraSdkError for a reverted call: the decoded code, with the decoded error in details. */
export function revertError(e: unknown, what: string): NexouraSdkError {
  const data = revertDataOf(e)
  if (!data) return new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', `${what}: the RPC call failed`, undefined, { cause: e })
  const d = decodeError(data)
  return new NexouraSdkError(d.code, `${what}: reverted ${d.name ?? 'with unknown data'}`, { ...d.details, revert: d.name, data }, { cause: e })
}
