// Wire and domain types of the portfolio stack. The single source for the engine wire types:
// the backend carries a generated copy of this file (sync:sdk).
import type { Address, Hex } from 'viem'

export type { Address, Hex }

/** IPortfolioEngine.Status, in enum order (IPortfolioEngine.sol). */
export const STATUS = [
  'Ok',
  'NoFeed',
  'Stale',
  'InvalidPrice',
  'OraclePaused',
  'MultiplierPending',
  'FeedBehindMultiplier',
  'EquityReadFailed',
  'NoRoute',
] as const
export type Status = (typeof STATUS)[number]

/** The eleven allowlisted actions (sdk/src/allowlist.ts). */
export const ACTIONS = [
  'approve',
  'createPortfolio',
  'createPortfolioAndMint',
  'mint',
  'redeem',
  'withdraw',
  'withdrawBatch',
  'rebalance',
  'createRecipe',
  'publishVersion',
  'setVisibility',
] as const
export type Action = (typeof ACTIONS)[number]

export interface ManifestAsset {
  address: Address
  symbol: string
  decimals: number
  /** an ERC-8056 stock token checked by the engine's equity guard */
  equity: boolean
}

/** A Uniswap v3 adapter: its legs are quoted by QuoterV2 quoteExactInput(path, amountIn). */
export interface ManifestAdapterV3 {
  address: Address
  kind: 'uniswap-v3'
  /** the quoter for legs routed through this adapter (QuoterV2 for uniswap-v3) */
  quoter: Address
}

/**
 * A Uniswap v4 adapter (SDK 0.2.0; UniswapV4Adapter.sol): its legs carry abi.encode(PathKey[1])
 * paths and are quoted by the V4Quoter's quoteExactInput. assertManifestOnChain checks kind(), poolManager() and the
 * quoter's poolManager() on chain.
 */
export interface ManifestAdapterV4 {
  address: Address
  kind: 'uniswap-v4'
  /** the V4Quoter */
  quoter: Address
  /** the PoolManager the adapter and the quoter are bound to */
  poolManager: Address
}

export type ManifestAdapter = ManifestAdapterV3 | ManifestAdapterV4

/** Addresses of one chain's portfolio stack, bundled at SDK build time (never fetched unsigned). */
export interface Manifest {
  schema: 'nexoura.manifest/1'
  chainId: number
  stack: 'portfolio'
  contracts: {
    recipeRegistry: Address
    portfolioEngine: Address
    chainlinkOracle: Address
    portfolioImplementation: Address
  }
  adapters: ManifestAdapter[]
  usdg: { address: Address; symbol: string; decimals: number }
  /** the uniswap-v3 adapter's quoter (kept for readers that predate adapters[]) */
  quoterV2: Address
  /** Multicall3 when verified on this chain, else null (readers then use plain eth_call) */
  multicall3: Address | null
  /** the registry's deployment block (indexers start here) */
  startBlock: number
  /** the asset universe at deployment, deployments-file order (sorted by key) */
  assets: ManifestAsset[]
  /** ISO time of the deployment */
  issuedAt: string
  signer?: Address
  signature?: Hex
}

/** IPortfolioEngine.Leg with the status as a name. */
export interface Leg {
  tokenIn: Address
  tokenOut: Address
  amountIn: bigint
  fairOut: bigint
  floorOut: bigint
  adapter: Address
  path: Hex
  status: Status
}

/** Portfolio.SwapLeg */
export interface SwapLeg {
  asset: Address
  amountIn: bigint
  minOut: bigint
}

/** Decoded (and builder) arguments per action. approve's spender is always the engine when built by the SDK. */
export interface ActionArgs {
  approve: { spender: Address; amount: bigint }
  createPortfolio: { recipeId: bigint; salt: Hex }
  createPortfolioAndMint: { recipeId: bigint; salt: Hex; stableIn: bigint; minOuts: readonly bigint[]; deadline: bigint }
  mint: { portfolio: Address; stableIn: bigint; minOuts: readonly bigint[]; deadline: bigint }
  redeem: { portfolio: Address; minOuts: readonly bigint[]; deadline: bigint }
  withdraw: { portfolio: Address; token: Address; amount: bigint }
  withdrawBatch: { portfolio: Address; tokens: readonly Address[] }
  rebalance: {
    portfolio: Address
    targetRecipeId: bigint
    sells: readonly SwapLeg[]
    buys: readonly SwapLeg[]
    deadline: bigint
  }
  createRecipe: {
    symbol: string
    name: string
    assets: readonly Address[]
    weightsBps: readonly number[]
    isPublic: boolean
  }
  publishVersion: { seriesId: bigint; assets: readonly Address[]; weightsBps: readonly number[] }
  setVisibility: { seriesId: bigint; isPublic: boolean }
}

/** An unsigned transaction built by the SDK. value is always 0 (invariant I-A2). */
export interface TxRequest<A extends Action = Action> {
  chainId: number
  from: Address
  to: Address
  data: Hex
  value: 0n
  gas?: bigint
  action: A
  args: ActionArgs[A]
}

/**
 * What a wallet should send after verification (VerifiedTx.request): only these fields, rebuilt from
 * the verified transaction. Pass them to the wallet as they are; let the wallet fill nonce and fees.
 */
export interface SendRequest {
  chainId: number
  from: Address
  to: Address
  data: Hex
  value: 0n
  gas?: bigint
}

/** Any transaction to verify, wherever it came from. */
export interface TxLike {
  chainId: number
  from: Address
  to: Address
  data: Hex
  value?: bigint
  gas?: bigint
}

/**
 * What the partner (or user) asked for, independently of any API response (P1). verifyTx compares every field
 * given here with the decoded transaction; for approve the paired action's stableIn is used. The shape is checked at
 * run time too: a missing or mistyped required field, or an unknown field, is TX_INTENT_MISMATCH.
 * `salt` is optional: without it any salt passes, so take the portfolio address from VerifiedTx.portfolio (I-5).
 * `maxTradeStable` (rebalance) caps the sells' value at oracle prices (previewSell fairOut, USDG units).
 */
export type Intent =
  | { action: 'createPortfolio'; recipeId: bigint; salt?: Hex }
  | { action: 'createPortfolioAndMint'; recipeId: bigint; stableIn: bigint; salt?: Hex }
  | { action: 'mint'; portfolio: Address; stableIn: bigint }
  | { action: 'redeem'; portfolio: Address; keepInKind?: readonly Address[] }
  | { action: 'withdraw'; portfolio: Address; token: Address; amount: bigint }
  | { action: 'withdrawBatch'; portfolio: Address; tokens?: readonly Address[] }
  | { action: 'rebalance'; portfolio: Address; targetRecipeId: bigint; maxTradeStable?: bigint }
  | {
      action: 'createRecipe'
      symbol: string
      name: string
      assets: readonly Address[]
      weightsBps: readonly number[]
      isPublic: boolean
    }
  | { action: 'publishVersion'; seriesId: bigint; assets: readonly Address[]; weightsBps: readonly number[] }
  | { action: 'setVisibility'; seriesId: bigint; isPublic: boolean }

/**
 * The read surface the SDK needs from an RPC client. A viem PublicClient satisfies it; tests pass a stub. Every
 * read goes through `call` (eth_call), optionally pinned to a block and with an explicit gas.
 */
export interface ReadClient {
  getChainId(): Promise<number>
  getBlockNumber(args?: { cacheTime?: number }): Promise<bigint>
  call(args: { to: Address; data: Hex; blockNumber?: bigint; gas?: bigint }): Promise<{ data?: Hex }>
}
