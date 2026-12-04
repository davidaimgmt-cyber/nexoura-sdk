// Wire types of the partner engine REST API (/v1/engine; features B1 partner-engine-access and B2
// partner-engine-quotes): the one source for the backend's response schemas (the backend checks each zod schema against
// these at compile time) and for partner clients. Types only, no runtime code.
//
// Every on-chain integer (amounts, prices, ids, block numbers, unix times) is a decimal string (`Dec`); bps,
// decimals and versions are numbers. Nothing here is a trust root: build and verify transactions with this package
// and your own RPC, never from these responses' addresses.
import type { ErrorCode, StatusCode, WarningCode } from './error-codes.js'
import type { ConfigContract, PendingKind } from './keys.js'
import type { Action, Address, Hex, Manifest, Status } from './types.js'

/** A non-negative integer as a decimal string. */
export type Dec = string

/** Every non-2xx engine answer. `code` is from ERROR_CODES and the HTTP status is the code's. */
export interface EngineProblem {
  error: { code: ErrorCode; message: string; details: Record<string, unknown>; requestId: string }
}

/** GET /v1/engine/manifest: informational. Compare manifestHash with manifestHash(getManifest(chainId)). */
export interface EngineManifestResponse {
  chainId: number
  manifest: Manifest
  /** keccak256 of the canonical manifest JSON (manifestHash) */
  manifestHash: Hex
  /** bundled: the SDK's own manifest; file: a local chain's deployments file (31337 only, never in production) */
  source: 'bundled' | 'file'
  /**
   * the address that signs quote steps (EIP-712, verifyQuoteSignatures) when the server signs, else null. Pin it
   * from a trusted channel, never from this response alone.
   */
  quoteSigner: Address | null
}

export interface EnginePendingChange {
  contract: ConfigContract
  address: Address
  key: Hex
  kind: PendingKind
  asset: Address | null
  adapter: Address | null
  /** unix seconds from which the owner can apply it */
  eta: Dec
  /** eta + 14 days for the registry and the engine; null for the oracle (never expires) */
  expiresAt: Dec | null
  state: 'pending' | 'ready' | 'expired'
  changeKind: number
  data: Hex
}

export interface EngineAsset {
  address: Address
  symbol: string
  decimals: number
  equity: boolean
  status: Status
  statusCode: StatusCode
  /** the oracle price, 1e18 per whole token */
  priceE18: Dec
  /** unix seconds of the oracle answer */
  updatedAt: Dec
  /** whole seconds since updatedAt (indicative, server clock) */
  staleSeconds: number
  /** the tenant's engine policy offers it for new money (exits are never refused) */
  allowedForTenant: boolean
  /** queued changes touching this asset (feed, route, equity) */
  pendingChanges: EnginePendingChange[]
}

/** GET /v1/engine/assets: the chain's universe with live status. */
export interface EngineAssetsResponse {
  chainId: number
  items: EngineAsset[]
  /** stack-wide queued changes (fees, fee recipient, max leg slippage, adapters, creation gate) */
  pendingChanges: EnginePendingChange[]
}

/** How far the read model has indexed. */
export interface EngineIndexedTo {
  latest: Dec
  safe: Dec
}

export interface EngineRecipeAsset {
  address: Address
  /** from the manifest universe; null for an asset outside it */
  symbol: string | null
  decimals: number | null
  weightBps: number
  /** the tenant's engine policy offers this asset for new money */
  allowedForTenant: boolean
}

export interface EngineRecipeVersionRef {
  version: number
  recipeId: Dec
}

/** One recipe in a listing (from the read model). */
export interface EngineRecipeListItem {
  recipeId: Dec
  seriesId: Dec
  version: number
  symbol: string
  name: string
  creator: Address
  isPublic: boolean
  delisted: boolean
  assets: EngineRecipeAsset[]
  /** the series' newest indexed version */
  latestVersion: number
  /** set when a newer version of the series exists (the recipe stays pinned) */
  newerVersion: EngineRecipeVersionRef | null
  /** model: one of the tenant's model recipes (listed first, pinned by id); public: a public recipe; own: `owner` created it */
  source: 'model' | 'public' | 'own'
  /** the tenant's label of a model recipe, else null */
  label: string | null
  /** at or below the read model's safe cursor */
  confirmed: boolean
}

/** GET /v1/engine/recipes */
export interface EngineRecipesPage {
  chainId: number
  items: EngineRecipeListItem[]
  nextCursor: string | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}

export interface EngineRecipeAssetStatus extends EngineRecipeAsset {
  status: Status
  statusCode: StatusCode
}

/** GET /v1/engine/recipes/{recipeId}: read on chain. */
export interface EngineRecipe {
  chainId: number
  recipeId: Dec
  seriesId: Dec
  version: number
  symbol: string
  name: string
  creator: Address
  isPublic: boolean
  delisted: boolean
  assets: EngineRecipeAssetStatus[]
  latestVersion: number
  newerVersion: EngineRecipeVersionRef | null
  /**
   * a mint into this recipe would pass the recipe, pause, price and tenant policy checks right now (for `owner` when
   * given)
   */
  usableForNewMoney: boolean
  /**
   * why not, as catalogue codes (RECIPE_NOT_USABLE, CREATION_PAUSED, SWAPS_PAUSED, price status codes,
   * RECIPE_NOT_ALLOWED_FOR_TENANT, ASSET_NOT_ALLOWED_FOR_TENANT)
   */
  reasons: ErrorCode[]
  /** the tenant's engine policy lets new money into this recipe (model, public, or the owner's own) */
  allowedForTenant: boolean
}

export interface EngineOwnerPortfolio {
  portfolio: Address
  initialRecipeId: Dec
  currentRecipeId: Dec
  salt: Hex
  createdBlock: Dec
  txHash: Hex
  confirmed: boolean
}

/** GET /v1/engine/owners/{owner}/portfolios: oldest first. */
export interface EngineOwnerPortfoliosPage {
  chainId: number
  owner: Address
  items: EngineOwnerPortfolio[]
  nextCursor: string | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}

export interface EnginePosition {
  token: Address
  symbol: string | null
  decimals: number | null
  balance: Dec
  /** in the current recipe (holdings()); false for leftovers outside it */
  inRecipe: boolean
  isUsdg: boolean
  /** from valuation(): null when the token is outside it or valuation failed */
  valueE18: Dec | null
  status: Status | null
  statusCode: StatusCode | null
}

/** GET /v1/engine/portfolios/{portfolio}: read on chain from the canonical engine and the portfolio. */
export interface EnginePortfolio {
  chainId: number
  portfolio: Address
  owner: Address
  initialRecipeId: Dec
  recipeId: Dec
  recipe: { recipeId: Dec; seriesId: Dec; version: number; symbol: string; name: string; creator: Address; isPublic: boolean; delisted: boolean }
  newerVersion: EngineRecipeVersionRef | null
  positions: EnginePosition[]
  /** null when valuation() failed (VALUATION_UNAVAILABLE): positions are still listed */
  valuation: { totalOkE18: Dec; complete: boolean } | null
}

export interface EngineActivityItem {
  txHash: Hex
  logIndex: number
  blockNumber: Dec
  /** ISO 8601 UTC */
  blockTime: string
  /** the contract event (PortfolioCreated, Minted, Rebalanced, Redeemed, Withdrawn, LegSkipped, WithdrawSkipped, ...) */
  event: string
  source: 'engine' | 'portfolio'
  /** the event's arguments, JSON-safe (decimal strings, checksummed addresses) */
  args: Record<string, unknown>
  confirmed: boolean
}

/** GET /v1/engine/portfolios/{portfolio}/activity: newest first. */
export interface EngineActivityPage {
  chainId: number
  portfolio: Address
  items: EngineActivityItem[]
  nextCursor: string | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}

// ---------- feature B2: POST /v1/engine/price and POST /v1/engine/quote ----------

/** The actions a quote builds (an approve is never asked for: the quote adds one when the allowance is short). */
export type EngineQuoteAction = Exclude<Action, 'approve'>
/** The actions with a price (the ones that trade). */
export type EnginePriceAction = 'createPortfolioAndMint' | 'mint' | 'redeem' | 'rebalance'

/** Request params per action. Amounts and ids are decimal strings of the raw integer (USDG 6 dp, tokens per decimals). */
export interface EngineQuoteParams {
  createPortfolio: { recipeId: Dec; salt?: Hex }
  /** salt (32 bytes) optional: the server picks one (a 4-byte tenant label + 28 random bytes) and warns SALT_GENERATED */
  createPortfolioAndMint: { recipeId: Dec; stableIn: Dec; salt?: Hex }
  mint: { portfolio: Address; stableIn: Dec }
  /** keepInKind: recipe assets to keep (min 0) instead of selling */
  redeem: { portfolio: Address; keepInKind?: Address[] }
  /** targetRecipeId: default the portfolio's current recipe (a rebalance back to its weights); another id is a switch */
  rebalance: { portfolio: Address; targetRecipeId?: Dec }
  withdraw: { portfolio: Address; token: Address; amount: Dec }
  /** tokens: default every non-zero position (recipe assets, USDG, universe leftovers), at most 32 */
  withdrawBatch: { portfolio: Address; tokens?: Address[] }
  createRecipe: { symbol: string; name: string; assets: Address[]; weightsBps: number[]; isPublic: boolean }
  publishVersion: { seriesId: Dec; assets: Address[]; weightsBps: number[] }
  setVisibility: { seriesId: Dec; isPublic: boolean }
}

/**
 * POST /v1/engine/quote body. slippageBps 1..1000 (default 50); deadlineSeconds 60..900 (default 600), capped at
 * min(900, the chain's timelock delay; 300 s on the testnets) with a DEADLINE_CAPPED warning.
 */
export type EngineQuoteRequest = {
  [A in EngineQuoteAction]: { chainId: number; from: Address; action: A; params: EngineQuoteParams[A]; slippageBps?: number; deadlineSeconds?: number }
}[EngineQuoteAction]

/** POST /v1/engine/price body: no calldata comes back; `from` optional (the portfolio's owner is used). */
export type EnginePriceRequest = {
  [A in EnginePriceAction]: { chainId: number; action: A; params: EngineQuoteParams[A]; from?: Address; slippageBps?: number }
}[EnginePriceAction]

/** One swap leg as the previews, QuoterV2 and computeMins saw it at the quote's block. */
export interface EngineLeg {
  side: 'buy' | 'sell'
  /** the asset bought or sold against USDG */
  asset: Address
  tokenIn: Address
  tokenOut: Address
  amountIn: Dec
  /** the oracle value of amountIn in tokenOut */
  fairOut: Dec
  /** the engine's oracle floor (fairOut less maxLegSlippageBps) */
  floorOut: Dec
  /** QuoterV2 at the quote's block; null when not quoted (status not Ok, empty leg, quoter failure) */
  quoterOut: Dec | null
  /** max(floor(quoterOut x (1e4 - slippageBps) / 1e4), floorOut, 1); 0 for a kept redeem leg; null when not computable */
  minOut: Dec | null
  minSource: 'quote' | 'floor' | 'kept' | null
  status: Status
  statusCode: StatusCode
  /** a redeem leg kept in kind (min 0): asked for in keepInKind, or not sellable now */
  keptInKind: boolean
  /** why the leg has no safe min (its catalogue code), else null */
  code: ErrorCode | null
}

/** Fees read from the chain (registry.feeConfig() and the previews), never assumed. */
export interface EngineFees {
  mintBps: number
  redeemBps: number
  /** mint: previewMint's fee exactly (basis preview); redeem: redeemBps on the quoted proceeds (basis quote, indicative) */
  amount: Dec
  token: Address
  basis: 'preview' | 'quote'
}

export interface EngineWarning {
  code: ErrorCode | WarningCode
  message: string
  details: Record<string, unknown>
}

/** An asset an action trades, as the price guard and the tenant policy see it at the quote's block. */
export interface EngineAssetCheck {
  asset: Address
  symbol: string | null
  equity: boolean
  status: Status
  statusCode: StatusCode
  priceE18: Dec
  /** whole seconds between the oracle answer and the quote's block */
  staleSeconds: number
  allowedForTenant: boolean
}

export interface EngineRecipeCheck {
  recipeId: Dec
  seriesId: Dec
  version: number
  creator: Address
  isPublic: boolean
  delisted: boolean
  /** registry.canUse(recipeId, from) */
  canUse: boolean
  creationAndMintPaused: boolean
  swapsPaused: boolean
  /** how the tenant policy classifies it for `from` */
  source: 'model' | 'public' | 'own' | 'other'
  allowedForTenant: boolean
  newerVersion: EngineRecipeVersionRef | null
}

export interface EngineQuoteChecks {
  /** USDG allowance of `from` to the engine (mints only) */
  allowance: { token: Address; spender: Address; required: Dec; current: Dec; sufficient: boolean } | null
  /** USDG of `from` (mints), or the token held by the portfolio (withdraw) */
  balance: { token: Address; holder: Address; required: Dec; current: Dec; sufficient: boolean } | null
  /**
   * eth_call of the transaction step from `from` at the quote's block: ok, or skipped (approval not mined, balance
   * short). A revert is never returned as a quote: it answers 422 SIMULATION_REVERTED with the decoded code.
   */
  simulation: 'ok' | 'skipped_missing_allowance' | 'skipped_insufficient_balance'
  /** queued timelock changes touching the assets traded (they refuse new money; exits get a warning) */
  pendingChanges: EnginePendingChange[]
  assets: EngineAssetCheck[]
  recipe: EngineRecipeCheck | null
}

/** Steps as the wallet must send them, in order. value is always 0. */
export interface EngineStep {
  index: number
  kind: 'approve' | 'transaction'
  chainId: number
  from: Address
  to: Address
  data: Hex
  value: '0'
  /** the gas limit: estimate x 1.2, never below gasFloor; a fallback table value x 1.5 when not estimable */
  gas: Dec
  /** redeem n x 1,030,000 + 300,000 (n legs sold); withdrawBatch n x 430,000 + 300,000; else null */
  gasFloor: Dec | null
  description: string
  /** what the calldata says (display only: verify the calldata itself with verifySteps) */
  decoded: { contract: 'USDG' | 'PortfolioEngine' | 'Portfolio' | 'RecipeRegistry'; function: string; args: Record<string, unknown> }
}

/** EIP-712 signatures over each step (verifyQuoteSignatures); only when the server signs. */
export interface EngineQuoteSignature {
  scheme: 'eip712-nexoura-step/1'
  signer: Address
  /** one signature per step, in step order */
  steps: Hex[]
}

/** POST /v1/engine/quote: a firm quote. Verify every step with verifySteps and your own intent before signing. */
export interface EngineQuote {
  /** q_ + 32 hex */
  quoteId: string
  chainId: number
  from: Address
  action: EngineQuoteAction
  /** the block every read of this quote used */
  blockNumber: Dec
  /** unix seconds (server clock, 30 s after the quote): pass it to verifySteps as quoteExpiresAt */
  expiresAt: Dec
  /** unix seconds: the transaction's on-chain deadline (createPortfolioAndMint, mint, redeem, rebalance), else null */
  deadline: Dec | null
  /** the portfolio acted on, or for createPortfolio / createPortfolioAndMint the predicted address (never fund it) */
  portfolio: Address | null
  steps: EngineStep[]
  legs: EngineLeg[]
  fees: EngineFees | null
  checks: EngineQuoteChecks
  warnings: EngineWarning[]
  /** e.g. withdrawBatch when a redeem keeps legs in kind */
  alternatives: { action: 'withdrawBatch'; reason: string }[]
  /** rebalance only: the target, whether the gate applies, the sells' oracle value (sum of fairOut) and the buy budget */
  rebalance: { targetRecipeId: Dec; gateApplies: boolean; tradeStable: Dec; budget: Dec } | null
  /** absent unless the server signs */
  signature?: EngineQuoteSignature
}

/** POST /v1/engine/price: indicative only. No steps and no calldata; never used to build a transaction. */
export interface EnginePrice {
  indicative: true
  chainId: number
  action: EnginePriceAction
  blockNumber: Dec
  portfolio: Address | null
  legs: EngineLeg[]
  fees: EngineFees | null
  assets: EngineAssetCheck[]
  warnings: EngineWarning[]
}
