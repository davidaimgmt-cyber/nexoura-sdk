// The one error-code catalogue of the partner engine: SDK-only codes, codes mapped from contract reverts
// and price statuses, and the HTTP codes the partner API (features B1/B2) will return. The backend's copy is generated
// from this file (the Nexoura backend) and drift-tested.
import { STATUS, type Status } from './types.js'

interface CodeInfo {
  /** HTTP status the partner API answers with; null for codes that never leave the SDK */
  readonly http: number | null
  /** raised by the SDK only (never by a contract) */
  readonly sdkOnly: boolean
  readonly message: string
}

const c = (http: number | null, sdkOnly: boolean, message: string): CodeInfo => ({ http, sdkOnly, message })

export const ERROR_CODES = {
  // ---- price guard statuses (IPortfolioEngine.Status, 1:1 except Ok) ----
  NO_FEED: c(422, false, 'The asset has no oracle feed.'),
  PRICE_STALE: c(422, false, 'The asset price is older than its feed allows (market closed or feed not updated).'),
  PRICE_INVALID: c(422, false, 'The oracle refused the price (bounds, round, sequencer).'),
  ORACLE_PAUSED: c(422, false, 'The stock token reports oraclePaused.'),
  MULTIPLIER_PENDING: c(422, false, 'A stock token multiplier change is scheduled and not yet effective.'),
  FEED_BEHIND_MULTIPLIER: c(422, false, 'The feed has not updated since the last multiplier change.'),
  EQUITY_READ_FAILED: c(422, false, 'A stock token read failed (fail closed).'),
  NO_ROUTE: c(422, false, 'The asset has no route on an allowlisted adapter.'),
  UNKNOWN_STATUS: c(null, true, 'A price status outside the known enum.'),
  // ---- contract reverts ----
  RECIPE_NOT_USABLE: c(422, false, 'The recipe is delisted, or private to another creator.'),
  RECIPE_NOT_FOUND: c(404, false, 'No such recipe or series.'),
  CREATION_PAUSED: c(422, false, 'New portfolios and mints are paused.'),
  CREATION_CLOSED: c(422, false, 'Recipe creation is open to the owner only.'),
  SWAPS_PAUSED: c(422, false, 'Swaps are paused; withdraw in kind instead.'),
  NEW_MONEY_REFUSED: c(422, false, 'This rebalance may spend no more USDG than its own sells return.'),
  DEADLINE_EXPIRED: c(422, false, 'The transaction deadline passed.'),
  MIN_OUT_ZERO: c(422, false, 'A swap leg has a zero minimum.'),
  LEG_ZERO: c(422, false, 'A swap leg rounds to zero.'),
  LEG_OUTSIDE_ORACLE_BOUND: c(422, false, 'The pool would fill a leg below the oracle floor.'),
  LEG_SWAP_FAILED: c(422, false, 'A swap leg failed in the adapter. Through the router a failing or gas-burning leg reverts the whole call: leave that asset out and send again.'),
  NOT_PORTFOLIO_OWNER: c(422, false, 'The caller does not own this portfolio.'),
  PORTFOLIO_EXISTS: c(409, false, 'A portfolio already exists for this owner and salt.'),
  ASSET_NOT_IN_RECIPE: c(422, false, 'A leg names an asset outside its recipe. An asset no longer in the recipe (delisted) leaves through the router\'s redeem, which takes any routed asset.'),
  ASSET_NOT_IN_UNIVERSE: c(422, false, 'A sell leg names an asset outside the universe (or USDG).'),
  RECIPE_IDENTITY_INVALID: c(422, false, 'The recipe symbol, name, assets or weights are refused.'),
  NOT_AUTHORIZED: c(403, false, 'The caller lacks the role for this call.'),
  ADMIN_ONLY: c(403, false, 'An owner or timelock function; partners never call it.'),
  ARGS_INVALID: c(400, false, 'An argument is out of range or malformed.'),
  TOKEN_TRANSFER_FAILED: c(422, false, 'A token transfer failed (balance, allowance or the token itself).'),
  OUT_OF_GAS_FOR_LEG: c(422, false, 'Not enough gas for a full leg or transfer: send more gas.'),
  REENTRANT: c(409, false, 'The engine or portfolio is mid-operation.'),
  UNKNOWN_REVERT: c(422, false, 'The call reverted with data the SDK does not know.'),
  // ---- SDK verification ----
  TX_NOT_ALLOWLISTED: c(null, true, 'The selector is not an allowlisted function.'),
  LEGACY_STACK_EXIT_ONLY: c(409, false, 'The engine stack is exit-only: mint, create and switch through the router; old portfolios only redeem and withdraw.'),
  TX_NON_CANONICAL_ENCODING: c(null, true, 'The calldata does not re-encode to the same bytes.'),
  TX_TO_NOT_PINNED: c(null, true, 'The target is not the manifest contract or a canonical portfolio of the sender.'),
  TX_VALUE_NONZERO: c(null, true, 'The transaction sends native value.'),
  TX_CHAIN_MISMATCH: c(null, true, 'The transaction is for another chain.'),
  TX_FROM_MISMATCH: c(null, true, 'The transaction is from another account.'),
  TX_INTENT_MISMATCH: c(null, true, 'The transaction does not do what was asked.'),
  APPROVAL_NOT_EXACT: c(null, true, 'The approval is not exactly the amount the paired call pulls, to the engine or the router.'),
  DEADLINE_OUT_OF_RANGE: c(null, true, 'The deadline is in the past or too far ahead.'),
  MIN_OUT_TOO_LOW: c(null, true, 'A minimum is below the oracle floor or the own-quote tolerance.'),
  GAS_BELOW_FLOOR: c(null, true, 'The gas limit is below the floor this call needs.'),
  QUOTE_EXPIRED: c(null, true, 'The quote has expired: quote again.'),
  VERIFY_NEEDS_CLIENT: c(null, true, 'This transaction can only be verified with an RPC client.'),
  MANIFEST_MISMATCH: c(null, true, 'The manifest does not match the chain.'),
  MANIFEST_SIGNATURE_INVALID: c(null, true, 'The manifest is not signed by a pinned signer.'),
  MANIFEST_INVALID: c(null, true, 'The manifest or deployments file is malformed.'),
  QUOTE_SIGNATURE_INVALID: c(null, true, 'The quote is not signed by the pinned quote signer (or a signed field changed).'),
  // ---- reads and quotes ----
  NETWORK_NOT_CONFIGURED: c(503, false, 'No portfolio stack is configured for this chain.'),
  QUOTER_UNAVAILABLE: c(503, false, 'The quoter could not quote a leg.'),
  UPSTREAM_RPC_UNAVAILABLE: c(503, false, 'The RPC did not answer.'),
  VALUATION_UNAVAILABLE: c(503, false, 'valuation() failed; holdings only.'),
  APPROVAL_FAILED: c(422, false, 'The USDG approval reverted.'),
  // ---- partner API (features B1 / B2; one catalogue) ----
  INPUT_INVALID: c(400, false, 'The request is malformed.'),
  NOT_FOUND: c(404, false, 'No such route.'),
  PAYLOAD_TOO_LARGE: c(413, false, 'The request body is too large.'),
  UNAUTHENTICATED: c(401, false, 'A valid API key is required.'),
  SCOPE_MISSING: c(403, false, 'The API key lacks the scope for this route.'),
  TENANT_INACTIVE: c(403, false, 'The tenant is suspended.'),
  PLAN_NOT_LIVE: c(403, false, "A live key needs a live plan: the tenant's plan is a sandbox plan."),
  NETWORK_NOT_ENABLED_FOR_KEY: c(403, false, 'This API key is not enabled for the chain.'),
  ASSET_NOT_ALLOWED_FOR_TENANT: c(403, false, 'The tenant does not offer this asset.'),
  RECIPE_NOT_ALLOWED_FOR_TENANT: c(403, false, 'The tenant does not offer this recipe.'),
  USER_RECIPES_DISABLED: c(403, false, 'The tenant does not allow user recipes.'),
  ASSET_NOT_IN_CATALOG: c(422, false, 'The asset is not a catalog asset on this chain.'),
  RECIPE_SHAPE_INVALID: c(422, false, 'The recipe shape is refused (asset count, duplicates, weights).'),
  SYMBOL_UNAVAILABLE: c(409, false, 'The recipe symbol is taken, reserved or a brand symbol.'),
  LEG_BELOW_MIN: c(422, false, 'A leg is below the minimum leg size.'),
  TRADE_ABOVE_MAX: c(422, false, 'The trade is above the maximum trade size.'),
  EQUITY_NOT_ALLOWED: c(null, true, 'A stock token is bought, and the verification did not allow stock tokens.'),
  RECIPE_CREATION_NOT_VERIFIED: c(null, true, 'The recipe creation receipt does not match the request.'),
  PORTFOLIO_NOT_FOUND: c(404, false, 'Not a portfolio of the canonical engine.'),
  POSITION_NOT_FOUND: c(404, false, 'The owner has no router event naming this recipe.'),
  DATA_LIMIT_EXCEEDED: c(422, false, 'The request needs more events or positions than one call may read.'),
  PENDING_CONFIG_CHANGE: c(409, false, 'A timelocked configuration change touching this action is pending.'),
  IDEMPOTENCY_MISMATCH: c(422, false, 'The Idempotency-Key was used with another request.'),
  IDEMPOTENCY_IN_PROGRESS: c(409, false, 'A quote with this Idempotency-Key and body is still being built; retry after retry-after.'),
  SIMULATION_REVERTED: c(422, false, 'The simulated transaction reverted.'),
  RATE_LIMITED: c(429, false, 'Too many requests.'),
  QUOTA_EXCEEDED: c(429, false, 'The monthly quota is used up.'),
  USAGE_METER_BUSY: c(503, false, 'Usage metering is busy; retry after retry-after.'),
  INDEXER_BEHIND: c(503, false, 'The read model is not available.'),
  INTERNAL: c(500, false, 'Internal error.'),
} as const satisfies Record<string, CodeInfo>

export type ErrorCode = keyof typeof ERROR_CODES

/**
 * Warnings attached to results (never thrown). The partner API (feature B2) adds LEG_SKIPPED (a rebalance leg that
 * cannot be quoted safely is left out), SALT_GENERATED (the server chose the salt: a re-quote predicts another
 * portfolio address), GAS_NOT_ESTIMATED (a step whose gas comes from the fallback table, e.g. before the approval
 * is mined) and DEADLINE_CAPPED (deadlineSeconds above the chain's cap, min(900, the timelock delay), was shortened);
 * its pending-change warnings use the PENDING_CONFIG_CHANGE code, and an exit whose pending changes could not be read
 * carries UPSTREAM_RPC_UNAVAILABLE as a warning.
 */
export const WARNING_CODES = ['FLOOR_DOMINATES', 'GAS_NOT_SET', 'LEG_KEPT_IN_KIND', 'LEG_SKIPPED', 'SALT_GENERATED', 'GAS_NOT_ESTIMATED', 'DEADLINE_CAPPED'] as const
export type WarningCode = (typeof WARNING_CODES)[number]

/** Every error the SDK throws. `details` carries decimal strings or addresses, never secrets. */
export class NexouraSdkError extends Error {
  readonly code: ErrorCode
  readonly details: Record<string, unknown> | undefined
  constructor(code: ErrorCode, message?: string, details?: Record<string, unknown>, options?: { cause?: unknown }) {
    super(message ?? ERROR_CODES[code].message, options)
    this.name = 'NexouraSdkError'
    this.code = code
    this.details = details
  }
}

export const fail = (code: ErrorCode, message?: string, details?: Record<string, unknown>): never => {
  throw new NexouraSdkError(code, message, details)
}

/** Status name -> code, 1:1 with IPortfolioEngine.Status. */
export const STATUS_CODES = {
  Ok: 'OK',
  NoFeed: 'NO_FEED',
  Stale: 'PRICE_STALE',
  InvalidPrice: 'PRICE_INVALID',
  OraclePaused: 'ORACLE_PAUSED',
  MultiplierPending: 'MULTIPLIER_PENDING',
  FeedBehindMultiplier: 'FEED_BEHIND_MULTIPLIER',
  EquityReadFailed: 'EQUITY_READ_FAILED',
  NoRoute: 'NO_ROUTE',
} as const satisfies Record<Status, string>

export type StatusCode = (typeof STATUS_CODES)[Status] | 'UNKNOWN_STATUS'

/** A Status name or its enum index -> its code; an index outside the enum gives UNKNOWN_STATUS. */
export function statusToCode(s: Status | number | bigint): StatusCode {
  if (typeof s === 'string') return STATUS_CODES[s] ?? 'UNKNOWN_STATUS'
  const i = Number(s)
  const name = Number.isInteger(i) && i >= 0 && i < STATUS.length ? STATUS[i] : undefined
  return name ? STATUS_CODES[name] : 'UNKNOWN_STATUS'
}

/** The status name of an enum index (throws ARGS_INVALID outside the enum). */
export function statusName(i: number | bigint): Status {
  const n = Number(i)
  const name = Number.isInteger(n) && n >= 0 && n < STATUS.length ? STATUS[n] : undefined
  if (!name) throw new NexouraSdkError('UNKNOWN_STATUS', `status ${String(i)} is outside IPortfolioEngine.Status`)
  return name
}
