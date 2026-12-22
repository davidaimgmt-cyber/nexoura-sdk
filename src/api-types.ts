// Wire types of the partner engine REST API (/v1/engine; features B1 partner-engine-access and B2
// partner-engine-quotes): the one source for the backend's response schemas (the backend checks each zod schema against
// these at compile time) and for partner clients. Types only, no runtime code.
//
// Every on-chain integer (amounts, prices, ids, block numbers, unix times) is a decimal string (`Dec`); bps,
// decimals and versions are numbers. Nothing here is a trust root: build and verify transactions with this package
// and your own RPC, never from these responses' addresses.
import type { ErrorCode, StatusCode, WarningCode } from './error-codes.js'
import type { ConfigContract, PendingKind } from './keys.js'
import type { RouterManifest } from './router-manifest.js'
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
  /**
   * the chain's router stack (feature portfolio-router), or null when the server serves none. Informational:
   * verify router calls against a router manifest you pinned yourself (BUNDLED_ROUTER_MANIFESTS, or your own copy of
   * the deployment), comparing manifestHash with routerManifestHash of it.
   */
  router: EngineRouterStack | null
  /**
   * true when the server serves a router stack on this chain: the engine stack above is then exit-only (redeem,
   * withdraw, withdrawBatch and a sells-only rebalance quote; anything else answers 409 LEGACY_STACK_EXIT_ONLY)
   */
  legacyExitOnly: boolean
}
/** The router stack a server serves on a chain (GET /v1/engine/manifest). */
export interface EngineRouterStack {
  manifest: RouterManifest
  /** keccak256 of the canonical router manifest JSON (routerManifestHash) */
  manifestHash: Hex
  /** bundled: the SDK's own (BUNDLED_ROUTER_MANIFESTS); config: the server's deployment config, until the SDK bundles one */
  source: 'bundled' | 'config'
  /** ok: booted and matching its manifest on chain; starting: booting; down: boot failed (router reads answer 503) */
  state: 'ok' | 'starting' | 'down'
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

/** The limits of a build-your-own fund on a chain (the API's catalog shows the tenant's, which only tighten). */
export interface EngineCustomLimits {
  maxAssets: number
  minWeightBps: number
  weightStepBps: number
  weightSumBps: number
  /** the smallest buy leg, and the smallest oracle value of a sell leg (USDG base units) */
  minLegStable: Dec
  /** the largest mint, or the largest sum of a rebalance's buys (USDG base units) */
  maxTradeStable: Dec
  stableDecimals: number
  symbolPattern: string
}

/** One catalog asset: crypto only, never equity. The address comes from the router manifest. */
export interface EngineCatalogAsset {
  address: Address
  symbol: string
  /** the price service's asset id */
  assetId: string
  decimals: number
  kind: 'crypto'
  equity: false
  /** the router's route now: its adapter, the venue (from the manifest's adapters) and, for Uniswap v3, the hops */
  route: { adapter: Address; venue: 'uniswap-v3' | 'uniswap-v4' | null; hops: number | null } | null
  status: Status
  statusCode: StatusCode
  priceE18: Dec
  updatedAt: Dec
  staleSeconds: number
  allowedForTenant: boolean
}

/** GET /v1/engine/catalog: the assets a user may pick for their own fund on this chain, and the limits. */
export interface EngineCatalogResponse {
  chainId: number
  stack: 'router'
  blockNumber: Dec
  items: EngineCatalogAsset[]
  limits: EngineCustomLimits
}

/** POST /v1/engine/custom/validate request: a user's pick (amounts are decimal strings of USDG base units). */
export interface EngineCustomValidateRequest {
  chainId: number
  from: Address
  assets: Address[]
  weightsBps: number[]
  stableIn?: Dec
  symbol?: string
  name?: string
  isPublic?: boolean
}

/** POST /v1/engine/custom/validate: every problem of a pick at once. On-chain public data only; advisory (the quote checks again). */
export interface EngineCustomValidateResponse {
  chainId: number
  blockNumber: Dec
  ok: boolean
  problems: { code: ErrorCode; field: string; index?: number; reason?: string; message: string }[]
  /** the smallest stableIn that meets the minimum leg; null when the weights are invalid */
  minStableIn: Dec | null
  legs: { asset: Address; weightBps: number; stableIn: Dec }[]
  /** the requested symbol's state on chain; null without a (well-formed) symbol */
  symbol: { value: string; skeleton: string; available: boolean } | null
  creationOpen: boolean
  assets: { address: Address; status: Status; statusCode: StatusCode }[]
  /** a hint: a recipe of `from` with the same assets and weights. Check it on chain (checkRecipeReuse) before a mint */
  existingRecipeId: Dec | null
  limits: EngineCustomLimits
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

/**
 * The stack a recipe id belongs to. Recipe ids are per registry: the engine stack and the router stack each number
 * their recipes from 1, so an id means nothing without its stack.
 */
export type EngineRecipeStack = 'engine' | 'router'

/** One recipe in a listing (from the read model). */
export interface EngineRecipeListItem {
  /** the registry this recipe id belongs to */
  stack: EngineRecipeStack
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
  /**
   * model: one of the tenant's model recipes (listed first, pinned by id; engine stack only); public: a public recipe;
   * own: `owner` created it
   */
  source: 'model' | 'public' | 'own'
  /** the tenant's label of a model recipe, else null */
  label: string | null
  /** at or below the read model's safe cursor */
  confirmed: boolean
}

/**
 * GET /v1/engine/recipes: one stack's recipes. Without `stack` the server picks the router stack when the chain's
 * engine stack is exit-only (`legacyExitOnly` on /manifest), else the engine stack.
 */
export interface EngineRecipesPage {
  chainId: number
  stack: EngineRecipeStack
  items: EngineRecipeListItem[]
  nextCursor: string | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}

export interface EngineRecipeAssetStatus extends EngineRecipeAsset {
  status: Status
  statusCode: StatusCode
}

/** GET /v1/engine/recipes/{recipeId}: read on chain from the selected stack's registry. */
export interface EngineRecipe {
  chainId: number
  stack: EngineRecipeStack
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
   * RECIPE_NOT_ALLOWED_FOR_TENANT, ASSET_NOT_ALLOWED_FOR_TENANT, and LEGACY_STACK_EXIT_ONLY for an engine recipe on a
   * chain whose engine stack is exit-only)
   */
  reasons: ErrorCode[]
  /** the tenant's engine policy lets new money into this recipe (model, public, or the owner's own) */
  allowedForTenant: boolean
}

export interface EngineOwnerPortfolio {
  /** engine-stack portfolios only: pass stack=engine when you follow its recipe ids */
  stack: 'engine'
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
  /** an engine-stack portfolio: pass stack=engine when you follow its recipe ids */
  stack: 'engine'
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

// ---------- feature portfolio-router: positions of the router stack (the wallet holds the tokens) ----------

/** One asset of an estimated position: what the router events attribute to the recipe, capped by the wallet. */
export interface EngineRouterHolding {
  asset: Address
  /** from the router manifest's universe; null outside it */
  symbol: string | null
  decimals: number | null
  /** net amount the owner's router events moved into this recipe (bought less sold; never below 0) */
  attributed: Dec
  /** balanceOf(owner) at blockNumber: the whole wallet, every recipe and anything bought outside the router */
  walletBalance: Dec
  /**
   * the estimate: attributed, scaled down pro rata when the owner's positions together attribute more of the asset
   * than the wallet holds (a transfer out, a sale outside the router)
   */
  estimated: Dec
  /** another of the owner's positions also holds this asset: the split between them is an estimate */
  shared: boolean
}
/** A position: the pair (owner, recipeId), tagged by router events. Always an estimate. */
export interface EngineRouterPosition {
  recipeId: Dec
  /** from the router stack's read model; null when the recipe is not indexed */
  recipe: { seriesId: Dec; version: number; symbol: string; name: string } | null
  estimated: true
  /** some estimated holding is above 0 */
  open: boolean
  holdings: EngineRouterHolding[]
  /** USDG the owner's Minted events put into this recipe */
  stableIn: Dec
  /** USDG the owner took out of this recipe: Redeemed stableOut and the stableReturned of rebalances out of it */
  stableOut: Dec
  /** router events that name this recipe (Minted, Redeemed, Rebalanced from or to it) */
  events: number
  firstBlock: Dec
  lastBlock: Dec
  /** the newest of those events is at or below the read model's safe cursor */
  confirmed: boolean
}
/**
 * GET /v1/engine/owners/{owner}/positions: the owner's positions on the router stack, every recipe their router
 * events name, oldest first. Estimates from router events plus wallet balances at blockNumber: attribution is
 * approximate after transfers outside the router or with two recipes holding one asset (one address per recipe keeps
 * them apart).
 */
export interface EngineRouterPositionsPage {
  chainId: number
  owner: Address
  stack: 'router'
  estimated: true
  basis: 'events+balances'
  /** the block the wallet balances were read at */
  blockNumber: Dec
  items: EngineRouterPosition[]
  /** the next page (positions by recipe id), or null; the estimates are pro rata over every page */
  nextCursor: string | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}
export interface EngineRouterActivityItem {
  txHash: Hex
  logIndex: number
  blockNumber: Dec
  /** ISO 8601 UTC */
  blockTime: string
  /** the router event: Minted, Rebalanced or Redeemed */
  event: string
  /** Minted and Redeemed: recipeId; Rebalanced: toRecipeId (fromRecipeId is in args) */
  recipeId: Dec | null
  /** the event's arguments, JSON-safe (decimal strings, checksummed addresses) */
  args: Record<string, unknown>
  confirmed: boolean
}
/** GET /v1/engine/owners/{owner}/activity: the owner's router events, newest first. */
export interface EngineRouterActivityPage {
  chainId: number
  owner: Address
  stack: 'router'
  items: EngineRouterActivityItem[]
  nextCursor: string | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}

// ---------- feature portfolio-data: performance and history of router-stack positions ----------

/** A signed integer as a decimal string (a change in value may be below 0). */
export type SignedDec = string
/** Why a figure is incomplete: a held asset's price is not Ok, older than 24 h, missing, or a redeem used the fallback split. */
export type EnginePerformanceReason = 'price-not-ok' | 'price-stale' | 'no-sample' | 'redeem-fallback'
export interface EngineFlowCount {
  count: number
  /** USDG × 1e12 (USD × 1e18) */
  stableE18: Dec
}
export interface EnginePerformanceHolding {
  asset: Address
  symbol: string | null
  decimals: number | null
  /** the quantity this position's own router events leave (average-cost model; outside sales are not attributed) */
  attributed: Dec
  /** attributed, capped pro rata by the wallet balance at latestValue.asOfBlock */
  estimated: Dec
  /** the sample's price (USD × 1e18 per whole token), null without an Ok sample */
  priceE18: Dec | null
  /** the sample's oracle status, null without a sample */
  status: Status | null
  /** attributed × price, rounded down; 0 without an Ok price */
  valueE18: Dec
}
/**
 * The performance of one position (owner, recipeId): average cost per asset, USD × 1e18, rounded down (cost taken out
 * rounded up). Identity: attributedValueE18 + proceedsE18 − investedE18 = realizedChangeE18 + unrealizedChangeE18.
 * Always an estimate; not a statement of account.
 */
export interface EnginePerformance {
  recipeId: Dec
  recipe: { seriesId: Dec; version: number; symbol: string; name: string } | null
  estimated: true
  /** all cost added by mints and rebalance buys */
  investedE18: Dec
  /** the cost of what is still attributed */
  costBasisE18: Dec
  /** proceeds of the attributed quantity sold (rebalance sells, redeems) */
  proceedsE18: Dec
  /** proceeds of quantities above the attributed one (tokens from outside the router); outside the identity */
  outsideProceedsE18: Dec
  realizedChangeE18: SignedDec
  /** attributed holdings at the latest sample's prices */
  attributedValueE18: Dec
  unrealizedChangeE18: SignedDec
  /** holdings capped by the wallet (events+balances) at the latest sample's prices, at the read model's latest block */
  latestValue: { valueE18: Dec; asOfBlock: Dec; confirmed: boolean }
  flows: { minted: EngineFlowCount; rebalancedIn: EngineFlowCount; rebalancedOut: EngineFlowCount; redeemed: EngineFlowCount }
  holdings: EnginePerformanceHolding[]
  /** a redeem's USDG was split over its assets (by oracle value, or the fallback) */
  proceedsAllocated: boolean
  /** a sale was larger than the attributed quantity */
  outsideFlows: boolean
  complete: boolean
  reasons: EnginePerformanceReason[]
  events: number
  firstBlock: Dec
  lastBlock: Dec
  /** the position's newest event is at or below the safe cursor */
  confirmed: boolean
}
export interface EnginePerformanceTotals {
  positions: number
  investedE18: Dec
  costBasisE18: Dec
  proceedsE18: Dec
  outsideProceedsE18: Dec
  realizedChangeE18: SignedDec
  attributedValueE18: Dec
  unrealizedChangeE18: SignedDec
  latestValueE18: Dec
  complete: boolean
  reasons: EnginePerformanceReason[]
}
/** The fields every portfolio-data body carries. */
export interface EnginePortfolioDataBase {
  chainId: number
  owner: Address
  stack: 'router'
  estimated: true
  pricing: 'router-oracle'
  /** fixed text: estimates, not a statement of account, no prediction */
  disclaimer: string
  /** the hourly sample the prices come from (the newest at or below the safe cursor), null before the first */
  prices: { bucket: string; blockNumber: Dec } | null
  indexedTo: EngineIndexedTo
  lagBlocks: Dec
}
/** GET /v1/engine/owners/{owner}/performance: every position by recipe id, totals over all of them. */
export interface EnginePerformancePage extends EnginePortfolioDataBase {
  basis: 'events+balances'
  /** the read model's latest block (events and wallet balances) */
  asOfBlock: Dec
  items: EnginePerformance[]
  totals: EnginePerformanceTotals
  nextCursor: string | null
}
/** GET /v1/engine/owners/{owner}/positions/{recipeId}/performance */
export interface EnginePositionPerformance extends EnginePortfolioDataBase {
  basis: 'events+balances'
  asOfBlock: Dec
  position: EnginePerformance
}
export interface EngineHistoryPoint {
  /** the hour (or day) start, ISO 8601 UTC */
  t: string
  /** the sample's block; null in a gap */
  blockNumber: Dec | null
  /** no sample in this bucket: prices carried from an earlier one */
  gap: boolean
  valueE18: Dec
  costBasisE18: Dec
  /** cumulative USDG in (mints, rebalance buys) less USDG out (sells, redeems), USD × 1e18 */
  netFlowE18: SignedDec
  /** seconds since the oldest held price was updated; null when nothing is held */
  priceAge: number | null
  complete: boolean
}
/** GET /v1/engine/owners/{owner}/history and /positions/{recipeId}/history: holdings from events only (no wallet). */
export interface EngineHistoryPage extends EnginePortfolioDataBase {
  basis: 'events'
  /** null: the owner's positions summed */
  recipeId: Dec | null
  resolution: '1h' | '1d'
  from: string
  to: string
  /** events and samples at or below this block (the safe cursor) */
  asOfBlock: Dec
  points: EngineHistoryPoint[]
  nextCursor: string | null
}

// ---------- feature B2: POST /v1/engine/price and POST /v1/engine/quote ----------

/**
 * The router stack's quote actions (feature portfolio-router): the wallet holds the tokens; steps are exact approvals
 * (spender the router) and the router call, as one EIP-5792 batch.
 */
export type EngineRouterQuoteAction = 'routerMint' | 'routerRebalance' | 'routerRedeem' | 'routerCreateRecipe'
/** The actions a quote builds (an approve is never asked for: the quote adds one when the allowance is short). */
export type EngineQuoteAction = Exclude<Action, 'approve'> | EngineRouterQuoteAction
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
  /** buy recipeId's assets with stableIn USDG into the wallet (router stack) */
  routerMint: { recipeId: Dec; stableIn: Dec }
  /**
   * sell these wallet amounts of fromRecipeId's assets and buy toRecipeId's other assets by weight with the proceeds
   * (router stack; leftover USDG returns to the wallet). Assets also in toRecipeId are kept unless listed in sells
   */
  routerRebalance: { fromRecipeId: Dec; toRecipeId: Dec; sells: { asset: Address; amount: Dec }[] }
  /**
   * sell these wallet amounts for USDG (router stack). Any routed asset may leave this way; recipeId only tags the
   * event (0: no recipe). A leg the price guard refuses now is left out with a LEG_SKIPPED warning
   */
  routerRedeem: { recipeId: Dec; assets: Address[]; amounts: Dec[] }
  /**
   * a recipe of the user's own on the router registry, created from their wallet (they become its creator). symbol
   * omitted: the server generates NXR-U + 7 random characters (private recipes only; a public one needs a symbol). Take
   * the new recipe id from the mined receipt with verifyRecipeCreated, never from this quote
   */
  routerCreateRecipe: { symbol?: string; name: string; assets: Address[]; weightsBps: number[]; isPublic?: boolean }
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
  /** USDG allowance of `from` to the engine or the router (mints only) */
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
  decoded: { contract: 'USDG' | 'ERC20' | 'PortfolioEngine' | 'PortfolioRouter' | 'Portfolio' | 'RecipeRegistry'; function: string; args: Record<string, unknown> }
}
/**
 * How to send a router quote's steps (feature portfolio-router): as one EIP-5792 batch (wallet_sendCalls) in step
 * order; where the wallet cannot batch, one by one in order, each after the previous is mined. Verify them with
 * verifyRouterBatch. A non-atomic batch that fails after an approve leaves an exact allowance that only your own router
 * call can spend.
 */
export interface EngineQuoteBatch {
  standard: 'eip-5792'
  atomicRequired: false
  fallback: 'sequential'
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
  /** the portfolio acted on, or for createPortfolio / createPortfolioAndMint the predicted address (never fund it); null on the router stack */
  portfolio: Address | null
  /** engine: the per-user portfolio stack (verifySteps); router: the wallet holds the tokens (verifyRouterBatch) */
  stack: 'engine' | 'router'
  /** router quotes: send the steps as one EIP-5792 batch (sequential fallback); null on the engine stack */
  batch: EngineQuoteBatch | null
  steps: EngineStep[]
  legs: EngineLeg[]
  fees: EngineFees | null
  checks: EngineQuoteChecks
  warnings: EngineWarning[]
  /** e.g. withdrawBatch when a redeem keeps legs in kind */
  alternatives: { action: 'withdrawBatch'; reason: string }[]
  /** rebalance and routerRebalance: the target, whether the gate applies, the sells' oracle value (sum of fairOut) and the buy budget */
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

// ---------- usage (api-billing): GET /v1/engine/usage and /v1/engine/usage/daily ----------

/** How a request is weighted for usage. Units = the class weight x the call's units (a portfolio-data call is 2 or 5). */
export type EngineRequestClass = 'standard_read' | 'account' | 'portfolio_read' | 'price' | 'quote' | 'webhook_delivery' | 'portfolio_data'

/** one class of a usage period: units of the successful requests, every recorded request, the refused ones (4xx, 5xx) */
export interface EngineUsageClass {
  units: number
  requests: number
  refused: number
}

/**
 * A month's usage of your tenant in your key's env (test keys: the sandbox; live keys: your plan). Informational: Nexoura
 * invoices from the monthly export. A month is UTC; `final` once it ended plus 1 hour, `closed` once its snapshot is taken.
 */
export interface EngineUsage {
  tenantId: string
  /** the calling key */
  keyId: string
  planId: string
  env: 'test' | 'live'
  period: { start: string; end: string }
  /** units of successful requests over every class */
  units: number
  /** the base classes always, the others once used */
  unitsByClass: { standard_read: number; account: number } & Partial<Record<Exclude<EngineRequestClass, 'standard_read' | 'account'>, number>>
  requests: { success: number; client_error: number; server_error: number }
  /** units of the calling key's own successful requests */
  keyUnits: number
  includedUnits: number | null
  overageUnits: number
  /** true while the plan is not confirmed */
  illustrative: boolean
  /** block: refused at the included units; bill: overage counted up to your cap; contracted: per agreement */
  overagePolicy: 'block' | 'bill' | 'contracted'
  /** the most the month may use before 429 QUOTA_EXCEEDED; null: no limit */
  limitUnits: number | null
  /** included units left; null: no allowance */
  remainingUnits: number | null
  byClass: Partial<Record<EngineRequestClass, EngineUsageClass>>
  final: boolean
  closed: boolean
}

export interface EngineUsageDay {
  /** YYYY-MM-DD (UTC) */
  day: string
  units: number
  byClass: Partial<Record<EngineRequestClass, EngineUsageClass>>
}

/** a month's usage per UTC day (days with usage only, oldest first) */
export interface EngineUsageDaily {
  tenantId: string
  env: 'test' | 'live'
  period: { start: string; end: string }
  days: EngineUsageDay[]
}
