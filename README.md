> **Mirror.** This repository is a mirror of the SDK's source, exported from Nexoura's private repository at each
> release by a reviewed export script, and merged here by pull request. Pull requests are welcome; accepted changes
> are applied upstream and come back with the next export. Releases are published from this repository only, by
> `.github/workflows/publish.yml`, with npm provenance.

# @nexoura/sdk

Build, quote and verify Nexoura portfolio-stack transactions locally, with viem and your own RPC.
Licensed under Apache-2.0 (`LICENSE`).


The SDK is the trust root of a partner integration. Anything that hands you a transaction (the future Nexoura API, a
CDN-served page, a colleague's script) can be wrong or compromised. Build or verify every transaction with this package,
against your own RPC, before your user signs it.

Status: version 0.6.0 (0.6.0 adds usage reads in the REST client: see "Usage and billing" below, and bundles the 46630 router manifest, so `verifyTx` refuses legacy mints on 46630 by default, and adds the `stack` option of `recipes` and `recipe` with the `stack` fields of the recipe and portfolio reads; 0.5.0 added portfolio data in the REST client: see "Portfolio data" below; 0.4.0 added build-your-own funds: see "Custom recipes" below; 0.3.0 added the router stack; 0.2.0 added Uniswap v4 adapters). Testnet only.

Install an exact version with a lockfile, and bundle it into your build (viem is the only peer dependency):

```sh
npm install --save-exact @nexoura/sdk@0.6.0 viem
```

Get a sandbox API key (a `test` key, shown once; keep it server-side) from the developer console of the Nexoura
developer portal (`/developers/` on the Nexoura site), where the quickstart, the guides and the API reference are.

## Security guide

1. **Pin and bundle.** Install an exact version from a reviewed tarball (`npm pack` output) or, once published, an exact
   version with a lockfile and npm provenance. Bundle it into your build. Never load the SDK, its ABIs or its manifest
   at runtime from a URL or CDN (the Ledger Connect Kit 2023 and Safe{Wallet} 2025 incidents were runtime-loaded code).
2. **Use your own RPC.** Pass your own viem `PublicClient` to every reader and to `verifyTx`. Never verify against an
   endpoint the transaction's author chose.
3. **Verify every step with your own intent.** `verifySteps(steps, { expect })` compares the transaction with what you
   asked for (`Intent`). It refuses a different recipe, amount, portfolio, token, series, visibility, asset list,
   weights or keep-in-kind set (`TX_INTENT_MISMATCH`). The intent's shape is checked at run time as well: a missing or
   mistyped required field, or an unknown field, is `TX_INTENT_MISMATCH`. `steps` must be exactly `[action]` or
   `[approve, action]` (the action a mint or `createPortfolioAndMint`): a repeated or reordered paid step is refused.
   An approve must be exactly the paired mint's `stableIn`, to the engine, never unlimited.
4. **Send only `verified.request`.** Each `VerifiedTx` carries `request` = `{ chainId, from, to, data, value: 0n, gas? }`
   rebuilt from the verified fields. Hand exactly that to the wallet and let the wallet fill nonce and fees. Never
   send the object you verified: verification ignores every other field (`type`, `authorizationList`, `accessList`,
   `nonce`, fees, `input`), so an EIP-7702 authorization or a fee field riding along would be signed unchecked.
5. **Addresses come from the bundled manifest.** `getManifest(chainId)` returns the addresses built into this package.
   A remote manifest is accepted only when signed by a key you pin (`verifySignedManifest`); this release pins none,
  so every remote manifest is refused. Call `assertManifestOnChain` once per process to cross-check every
   binding on your RPC.
6. **Fail closed.** Without a client, `verifyTx` accepts only transactions that have no portfolio target and no minimums
   (approve, createPortfolio, createRecipe, publishVersion, setVisibility); anything else throws `VERIFY_NEEDS_CLIENT`.
7. **Never fund a predicted portfolio address.** There is no transfer in the allowlist. The first buy is
   `createPortfolioAndMint`, or `createPortfolio` then `mint`. Take the new portfolio's address from
   `verified.portfolio` (predicted from the salt in the verified calldata), or put your own `salt` in the intent: an
   intent without `salt` accepts any salt, so an address you predicted from your salt may not be the one created.
8. **Bound rebalances.** A rebalance must list each asset at most once per side, never sell and buy the same asset,
   never sell more than the portfolio holds, and spend on buys at most the sells' minimums (plus held USDG when no gate
   applies). That still allows selling more than a rebalance needs. **Always** set `expect.maxTradeStable` (the most
   USDG value, at oracle prices, the sells may move) for a rebalance you did not build yourself, including every
   rebalance from an API (the Nexoura API too): take it from your own `quoteRebalance` (its sells' `fairOut` sum plus
   a few percent), never from the response that carries the transaction.
9. **Treat display strings as display.** `fmtTok`, `indicativeUsd` and friends never feed a transaction; amounts are
   `bigint` raw units everywhere.

## What it covers

| Area | Functions |
|---|---|
| Manifest | `getManifest`, `manifestFromDeployment` (local chains), `verifySignedManifest`, `signManifest` (owner tooling), `assertManifestOnChain`, `canonicalManifestJson`, `manifestHash` |
| Builders (pure) | `build.approve`, `createPortfolio`, `createPortfolioAndMint`, `mint`, `redeem`, `withdraw`, `withdrawBatch`, `rebalance`, `createRecipe`, `publishVersion`, `setVisibility`; `predictPortfolio`, `randomSalt`, `gasFloor` |
| Readers | `read.recipe`, `recipes`, `latestVersion`, `canUse`, `portfolioOf`, `portfolio` (holdings plus universe balances outside the recipe, valuation), `assetStatus`, `inUniverse`, `pendingChanges`, `allowance`, `balance`, `flags`, `previewMint`, `previewRedeem`, `previewSell`, `previewBuy`, `previewLegs`; `withPinnedBlock`, `latestBlock` |
| Quotes and mins | `quoteLegs` (QuoterV2, keyed by the leg's adapter), `computeMins`, `requireMins` |
| Rebalance | `planRebalance`, `boundBuys` (pure), `quoteRebalance` (one pinned block) |
| Verification | `decodeTx`, `verifyTx`, `verifySteps` |
| Errors | `ERROR_CODES`, `NexouraSdkError`, `decodeError`, `revertDataOf`, `statusToCode` |
| Keys | `feedKey`, `routeKey`, `equityKey`, `adapterKey`, `KEY_*`, `pendingKeysFor` |
| Amounts | `fmtFloor`, `fmtCeil`, `fmtTok`, `fmtTokUp`, `parseAmount`, `indicativeUsd` (locale independent) |
| Quote signatures | `verifyQuoteSignatures(quote, { pinnedSigner })`, `stepTypedData`, `NEXOURA_STEP_TYPES` (EIP-712, a second layer: always run `verifySteps` too) |
| API wire types | `EngineQuoteRequest`, `EngineQuote`, `EnginePriceRequest`, `EnginePrice` and the read responses (types only) |

**`@nexoura/sdk/client`** (its own entry point; the core does not import it): `createEngineClient({ baseUrl, apiKey,
fetch? })` for the partner API (`/v1/engine`: manifest, assets, recipes, portfolios, activity, `catalog`, `validateCustom`, `price`, `quote`), with
`recipes(chainId, { stack })` and `recipe(chainId, id, { stack })` for one stack's recipes (`engine` or `router`; ids are
per stack and every answer carries `stack`; without it the API picks `router` where the engine stack is exit-only;
pass `stack: 'engine'` when you follow a recipe id from an engine portfolio), with
`retry-after` back-off on `429 RATE_LIMITED` and retryable `503`s and one `Idempotency-Key` per quote reused across
retries; `stepsOf(quote)` turns a quote's steps into transactions for `verifySteps`; `EngineApiError` carries the
Problem's `code`, `details` and `requestId`; `ownerPositions(chainId, owner, { cursor, limit })` and
`ownerActivity(chainId, owner, { cursor, limit })` read the router stack's estimated positions and router events (the
owner must be an address and the chain id an integer, or nothing is sent: `ARGS_INVALID`). Server-side only (the key is a secret): `baseUrl` must be `https://` (`http://` only for localhost or 127.0.0.1), and path parameters are percent-encoded. The executable walkthrough is
`examples/quickstart.ts` in this package: the router stack's buy, switch and sell on 46630 (or a local anvil), every
batch verified with `verifyRouterBatch`.

**`@nexoura/sdk/webhooks`** (its own entry point; the core does not import it): `verifyWebhook({ secret, headers, body,
toleranceSeconds?, now? })` checks a partner webhook delivery under Standard Webhooks v1 (HMAC-SHA256 over
`<webhook-id>.<webhook-timestamp>.<raw body>`, compared in constant time by Web Crypto; 300 s tolerance either way;
any one of several `v1,` signatures or secrets matches during a rotation) and returns the typed `WebhookEvent`, or
throws `WebhookVerificationError` with a `reason` (`MISSING_HEADER`, `BAD_TIMESTAMP`, `TIMESTAMP_TOO_OLD`,
`TIMESTAMP_IN_FUTURE`, `BAD_SECRET`, `NO_MATCHING_SIGNATURE`, `BAD_PAYLOAD`). Pass the **raw** body, dedupe on the
event `id` (equal to `webhook-id`), and re-read the chain before acting: a webhook is a hint. Also `signWebhook` (for
your receiver's tests), `isWebhookEvent`, `WEBHOOK_EVENT_TYPES`. Web Crypto only (Node 20+, Deno, Bun, workers). The
receiver walkthrough is `examples/webhook-receiver.ts` in this package.

The allowlist is exactly eleven functions: `USDG.approve`; the engine's `createPortfolio`, `createPortfolioAndMint`,
`mint`; a portfolio's `redeem`, `withdraw`, `withdrawBatch`, `rebalance`; the registry's `createRecipe`,
`publishVersion`, `setVisibility`. Nothing else is built or accepted (`TX_NOT_ALLOWLISTED`).

## Networks

| Chain | Manifest in this build |
|---|---|
| 46630 (Robinhood Chain testnet) | bundled (`getManifest(46630)`) |
| 4663 (mainnet) | none (no deployment) |
| 31337 (local anvil) | build one from your deployments file: `manifestFromDeployment(json)` |

Multicall3 is used only where it is verified on the chain (4663 per the verify run; `null` on 46630 and 31337 until
verified); readers otherwise make plain `eth_call`s with identical results.

## Example: buy into a recipe

The engine stack, for chains where it takes new money. On 46630 the engine stack is exit-only: buy through the router
(section "Router stack" below; `examples/quickstart.ts` runs that flow).

```ts
import { createPublicClient, createWalletClient, http } from 'viem'
import * as nx from '@nexoura/sdk'

const m = nx.getManifest(46630)                  // or nx.manifestFromDeployment(localJson) on anvil
const client = createPublicClient({ transport: http(MY_RPC) })
await nx.assertManifestOnChain(client, m)

const stableIn = 1_000_000_000n                  // 1,000 USDG (6 dp)
const salt = nx.randomSalt()
const steps = await nx.withPinnedBlock(client, async (blockNumber) => {
  const { legs } = await nx.read.previewMint(client, m, recipeId, stableIn, { blockNumber })
  const mins = nx.requireMins(nx.computeMins(await nx.quoteLegs(client, m, legs, { blockNumber }), 50))
  const deadline = BigInt(Math.floor(Date.now() / 1000)) + 600n
  const out = []
  if ((await nx.read.allowance(client, m, user)) < stableIn) out.push(nx.build.approve(m, user, stableIn))
  out.push(nx.build.createPortfolioAndMint(m, user, { recipeId, salt, stableIn, minOuts: mins, deadline }))
  return out
})
const verified = await nx.verifySteps(steps, {
  manifest: m, client, expectedFrom: user, expectedChainId: m.chainId, now: BigInt(Math.floor(Date.now() / 1000)),
  expect: { action: 'createPortfolioAndMint', recipeId, stableIn, salt },
})
for (const v of verified) {
  const { to, data, value, gas } = v.request          // only these fields; the wallet fills nonce and fees
  await wallet.sendTransaction({ account: user, to, data, value, gas })
}
const portfolio = verified[verified.length - 1].portfolio // == nx.predictPortfolio(m, user, salt)
```

Other flows follow the same pattern: `quoteRebalance` then `build.rebalance` (expect `{ action: 'rebalance',
portfolio, targetRecipeId, maxTradeStable }`); `previewRedeem` + `computeMins(..., { keepOnFailure: true })` then `build.redeem` with
`gas: gasFloor(...)` (expect `{ action: 'redeem', portfolio, keepInKind }`); `build.withdrawBatch` with its gas floor.
`sdk/scripts/e2e-anvil.ts` runs every flow end to end.

## Rules worth knowing

- **Mins.** `computeMins`: `minOut = max(floor(q * (1e4 - slippage) / 1e4), floorOut, 1)` per leg, `q` the QuoterV2
  output at the previews' block; `q < floorOut` gives `LEG_OUTSIDE_ORACLE_BOUND`, `q == 0` gives `LEG_ZERO`. Slippage
  50 bps by default, 1-1000. Only a redeem leg may be 0 (kept in kind). A redeem leg whose price status is not Ok at
  verification must be 0: a min there is not bounded by any quote, and if the status turns Ok before the transaction
  lands the leg would sell at the engine floor (`verifyTx` refuses it with the status code; quote again later).
- **verifyTx mins.** Each min must be at least `max(floorOut now, own quote less maxSlippageBps (100), 1)`, read at
  one fresh block. A pool that moved since the quote makes an old min too low (`MIN_OUT_TOO_LOW`): quote again.
- **Gas floors.** redeem `n x 1,030,000 + 300,000` (n = legs sold); withdrawBatch `n x 430,000 + 300,000`
  (n = tokens). `GAS_BELOW_FLOOR` below them; `GAS_NOT_SET` warning without a gas limit.
- **Gas limits.** Builders leave `gas` unset except where a floor applies. Send with headroom over `eth_estimateGas`
  (x 1.2 or more) and never below `gasFloor`: an exact estimate can run out of gas when the transaction lands in a
  block with a newer timestamp than the estimate saw (for example a Uniswap v3 oracle observation write).
  `verifyTx` checks the floor only: it sets no upper bound on a third party's `gas`. A limit is a cap, not a charge
  (on Arbitrum unused gas is not paid), but a wallet needs `gas x maxFeePerGas` in balance to send and shows that as
  the maximum fee; if you take `gas` from someone else, cap it yourself.
- **Deadlines.** `(now, now + 900]` seconds.
- **Rebalance budget.** Buys never exceed the same call's sell minimums, plus held USDG only when no gate applies
  (paused creation, or a recipe the owner may not use). `verifyTx` enforces it on chain state at the pinned block
  (`NEW_MONEY_REFUSED` under a gate, `ARGS_INVALID` otherwise).
- **Fees** are read from `previewMint` / `feeConfig()`, never assumed (46630: 10 bps).
- **Manifests.** `verifySignedManifest` checks the signer, the canonical JSON and the chain; it does not enforce
  `issuedAt`, a version or an expiry, so a validly signed older manifest would be accepted (no rollback protection).
  That matters once a signer is pinned; until then every remote manifest is refused. `assertManifestOnChain`
  checks the engine, registry, oracle, USDG, implementation and adapter bindings; it does not check
  `adapters[].quoter` / `quoterV2`, the Multicall3 code or the asset list. A wrong quoter makes the own-quote check
  fail closed (`QUOTER_UNAVAILABLE` or `MIN_OUT_TOO_LOW`), never weaker.
- **Quotes from the API (feature B2 `partner-engine-quotes`).** Verify every quote with `verifySteps(stepsOf(quote),
  { expect: <your intent>, quoteExpiresAt: BigInt(quote.expiresAt), ... })` and send only each `request`. A quote
  asked with `slippageBps` above 100 needs the same `maxSlippageBps` here. `verifyTx` does not look at queued timelock
  changes: the API refuses new money while one touching it is queued; without the API, check `read.pendingChanges`
  yourself before new money. It always covers the
  stablecoin's (USDG) oracle feed, which prices every leg. Building without the API, keep a deadline at or below
  `min(900, registry.configDelay())` (300 s on the testnets) so a transaction cannot outlive a change queued after
  you read.
- **Read-model freshness (for the partner API, feature B `partner-engine-access`).** The backend's read model
  (portfolios by owner, events) is an index, not chain state. An API serving it must answer `INDEXER_BEHIND` when the
  chain has no cursor yet or when the indexer's lag (`head - latest`, or the time since its last good pass) is above a
  threshold, rather than serve a short list; a client should treat a missing cursor the same way. Positions, balances
  and every transaction input still come from your own RPC through this package.
- **Stale blocks.** viem caches `eth_blockNumber` for a few seconds; use `latestBlock` / `withPinnedBlock`, which
  also retry once when a node has pruned the pinned block's state.

## Router stack (0.3.0)

From 0.3.0 the user's wallet holds the tokens: a stateless `PortfolioRouter` mints, switches and redeems a recipe in
one transaction, with the same oracle floor and equity guard, and keeps nothing between calls. It pulls exactly what
each call names from the caller, so every call is paid by exact approvals (spender: the router).

- `routerManifestFromDeployment` / `validateRouterManifest` (`schema: nexoura.manifest/2`, `stack: "router"`);
  `BUNDLED_ROUTER_MANIFESTS` lists the bundled router stacks: Robinhood Chain testnet 46630 (from 0.6.0; PortfolioRouter
  `0x4766b79dF164a981C7C2a339906De6e15e74CE1D`, RecipeRegistry `0x164038435bFf22181E072ac83b70c0035A9CDacf`, start block
  166884478). Compare `routerManifestHash` of it with `router.manifestHash` of `GET /v1/engine/manifest`.
- `assertRouterManifestOnChain(client, m, { blockNumber? })` (0.6.0) checks every binding of a router manifest on your
  RPC at one block: the chain id, router and registry wiring, the oracle's factory, USDG decimals, each adapter (kind,
  registry flag, a QuoterV2 on the adapter router's factory, a v4 pool manager), each asset (in the router's universe,
  equity flag, decimals) and a Multicall3 when the manifest names one. `MANIFEST_MISMATCH` with `details.bindings`.
- `routerRead.recipe(client, m, recipeId)` and `routerRead.recipeAssets(client, m, recipeId)` (0.6.0) read the router
  registry (creator, visibility, delisting, assets and weights; an unknown id is `RECIPE_NOT_FOUND`): build an intent's
  asset sets from them, never from a listing.
- Builders: `buildRouter.mint`, `buildRouter.rebalance`, `buildRouter.redeem`, `buildRouter.approve`;
  `routerBatch(m, from, call)` returns the EIP-5792 batch: one exact `approve(router, amount)` per token the call pulls,
  then the call. `routerRead.previewMint` / `previewSell` / `previewBuy` give the legs; quote them with `quoteLegs` and
  `computeMins` as before.
- `verifyRouterBatch(calls, ctx)` (or `verifyRouterTx` for one call) checks the batch is exactly those approvals and the
  call, the call matches `ctx.expect` (`RouterIntent`), the deadline, and online every min against the oracle floor
  and your own quote, recipe usability and membership, wallet balances, and that a switch spends no more than its own
  sells' minimums (`NEW_MONEY_REFUSED`). Send each result's `request`, in order.
- `RouterIntent` (what the user asked for): a redeem names `assets` and the exact `amounts` (required); a switch names
  `sells` and `buys` and should bound the sells with `sellAmounts` (exact, index-aligned with `sells`) and/or
  `maxTradeStable` (the sells' oracle value, the sum of `previewSell` fairOut, as `verifyTx` does); without either a
  sell is bounded only by the wallet balance. A wrong amount or a trade over the cap is `TX_INTENT_MISMATCH`. A
  standalone approve (outside a batch) needs `{ action: 'approve', token, amount }` and must match it exactly
  (`APPROVAL_NOT_EXACT`); in a batch the approvals are checked against the call they pay for. A `gas` that is not a
  positive bigint is `ARGS_INVALID`.
- The engine stack is exit-only on the router path: its create and mint selectors are `LEGACY_STACK_EXIT_ONLY`. With
  `legacyExitOnly` (on by default where a router manifest is bundled, so on 46630 from 0.6.0) `verifyTx` refuses them
  too; old portfolios still redeem and withdraw. `legacyExitOnly: false` re-allows mints into the old stack: use it only
  in tests, never in production.
- Positions are (wallet, recipe) and are estimates: events show router actions, not holdings.
- Error guidance: a switch's sells must be in `fromRecipeId` (`ASSET_NOT_IN_RECIPE`), so an asset delisted from a
  recipe leaves through `redeem`, which takes any routed asset. Without the clone's per-leg gas cap, a failing or
  gas-burning leg reverts the whole call: leave that asset out and send again.

## Custom recipes (0.4.0)

A user builds a fund from crypto assets: they create a recipe from their own wallet, then mint into it on the router.

- Identity: `checkRecipeSymbol` (skeleton: hyphens removed, 0 -> O, 1 -> I, 5 -> S, 8 -> B), `recipeSymbolPrefixOk`
  (`NXR-` + 2 to 8 of A-Z 0-9), `recipeSymbolBrand`, `checkRecipeName`. `generateRecipeSymbol()` draws `NXR-U` + 7
  characters from `crypto.getRandomValues` (no 0, 1, 5 or 8); generated symbols are for private recipes only.
- `catalogAssets(manifest)`: the manifest's assets without stock tokens. `validateCustomRecipe(pick, { catalog, limits })`
  returns every problem at once, `minStableIn` and the legs; `CUSTOM_LIMITS` (minimum leg 1 USDG, maximum trade
  10,000 USDG) and `narrowLimits` (a tighter value only).
- `buildRouter.createRecipe` / `publishVersion` / `setVisibility`, verified field by field against a `RouterIntent`
  built from your user's input (`symbol: { generated: true }` accepts a generated symbol on a private recipe).
  `verifyRouterBatch` refuses a stock token in a recipe you create (`ASSET_NOT_IN_CATALOG`) and in a mint or a switch's
  buys (`EQUITY_NOT_ALLOWED`) unless `allowEquity`. It applies `minLegStable` to buys and `maxTradeStable` when you pass
  them (`LEG_BELOW_MIN`, `TRADE_ABOVE_MAX`). Exits are never refused for size: a sold asset worth less than
  `minLegStable` is in the result's `warnings` (`LEG_BELOW_MIN`, reason `below-min-leg`).
- `verifyRecipeCreated(receipt, { manifest, expectedFrom, expect, client })`: the new `recipeId` from exactly one
  `RecipeCreated` of the manifest's registry, by `expectedFrom`, version 1, every field as asked, on the manifest's chain
  (`client` is required: `VERIFY_NEEDS_CLIENT` without it); the receipt's `from`
  and `to` are not used, so smart accounts work. `checkRecipeReuse(client, manifest, id, pick)` checks an offered id
  (`RECIPE_NOT_USABLE` with a reason otherwise).
- Client (`@nexoura/sdk/client`): `catalog(chainId)` (`GET /v1/engine/catalog`) and `validateCustom(pick)`
  (`POST /v1/engine/custom/validate`). Both are advisory: build and verify from your own manifest and intent.

**Migrating from 0.3.0.** `verifyRouterBatch` / `verifyRouterTx` now refuse a mint or a switch that buys a stock token
(`EQUITY_NOT_ALLOWED`) unless you pass `allowEquity: true`. If you mint recipes that hold stock tokens (such as tTSLA),
add `allowEquity: true` to the verify context. Results now carry `warnings` (empty unless an exit sells a dust leg).

## Portfolio data (0.5.0)

The REST client (`@nexoura/sdk/client`) reads the performance and the history of router-stack positions. A position is
the pair (owner, recipeId); the user's wallet holds the tokens, so every figure is an **estimate** from the owner's
router events and the router oracle's hourly price samples. It is not a statement of account, and past changes in
value do not predict future results. Testnet values have no worth.

- `ownerPerformance(chainId, owner, { cursor, limit })`: every position's cost, value and change (USD x 1e18 decimal
  strings), paged by recipe id, with `totals` over all positions. `positionPerformance(chainId, owner, recipeId)`: one.
  Average cost per position and asset; `attributedValueE18 + proceedsE18 - investedE18 = realizedChangeE18 +
  unrealizedChangeE18`; `outsideProceedsE18` (sales above what the router attributed) is outside it. `latestValue` caps
  the holdings by the wallet's balances. `complete: false` with `reasons` when a price is not Ok, older than 24 h,
  missing, or a redeem's proceeds were split by cost.
- `positionHistory(chainId, owner, recipeId, { resolution, from, to, cursor, limit })` and `ownerHistory(chainId, owner,
  q)`: points per hour (`1h`, up to 31 days) or per day (`1d`, up to 400 days), at most 500 per page. A `gap` point has
  no sample (prices carried, `complete: false`). History uses the events only, never the wallet.
- Types: `EnginePerformancePage`, `EnginePositionPerformance`, `EnginePerformance`, `EngineHistoryPage`,
  `EngineHistoryPoint`. Codes: `POSITION_NOT_FOUND` (404), `DATA_LIMIT_EXCEEDED` (422: over 10,000 router events, or
  owner history over 100 positions; ask per position).

## Usage and billing (0.6.0)

The REST client reads the calling key's tenant usage for a UTC month (`GET /v1/engine/usage`, scope `usage:read`):

- `usage({ period })`: units, requests and refusals per request class, the plan, its included units, the limit and the
  remaining units; `period` is `YYYY-MM` (default: this month; up to 25 months back). `final` is true one hour after the
  month's end; `closed` is true when the month's billing snapshot is written (its plan fields come from the snapshot).
- `usageDaily({ period })`: the same per UTC day.
- Types: `EngineUsage`, `EngineUsageDaily`, `EngineUsageDay`, `EngineUsageClass`, `EngineRequestClass`. Codes:
  `QUOTA_EXCEEDED` (429: the plan's limit; `details.reason` is `included` or `overage_cap`), `PLAN_NOT_LIVE` (403: a
  live key whose tenant is on the sandbox plan), `USAGE_METER_BUSY` (503, retried by the client).
- Every metered answer carries `x-usage-units`, `x-usage-used`, `x-usage-included`, `x-usage-limit`,
  `x-usage-period-end` and, from 80 % of the included units, `x-usage-warning` (`80` or `100`). The
  partner guide "Usage and billing" explains plans, limits and units.

## Uniswap v4 legs

From 0.2.0 a manifest can list a second adapter, `kind: "uniswap-v4"`, with its `quoter` (the V4Quoter) and the
`poolManager` it is bound to (the `UniswapV4Adapter` contract). Nothing changes for the
caller: `quoteLegs` picks the quoter by the leg's adapter and quotes v3 legs on QuoterV2 and v4 legs on the V4Quoter's
`quoteExactInput` in the same batch, and the mins come out of `computeMins` as before.

- A v4 leg's `path` is `abi.encode(PathKey[1])` (288 bytes, empty hookData). `decodeV4Path`, `encodeV4Path` and
  `validateV4Path` read and check it with the adapter's own rules (one hop, the PathKey currency is tokenOut, a static
  fee, tickSpacing 1..32767, no hook). A path the adapter would refuse, or an amount over uint128, is not quoted:
  `QUOTER_UNAVAILABLE`.
- `assertManifestOnChain` also checks each v4 adapter's `kind()`, its `poolManager()` and the quoter's
  `poolManager()`: a difference is `MANIFEST_MISMATCH`.
- A failed v4 leg decodes as `LEG_SWAP_FAILED` (`PartialFill`, `SettleMismatch`, `NotPoolManager`,
  `UnexpectedCallback`, `AmountTooLarge`, `ExactOutputUnsupported`) or `LEG_OUTSIDE_ORACLE_BOUND`
  (`InsufficientOutput`, which the engine reports as `LegBelowOracleBound`).
- No bundled manifest has a v4 adapter yet: the 4663 AAPL route is not enabled yet.

## Develop

```
npm ci --ignore-scripts && npm rebuild esbuild
npm run build          # dist/esm, dist/cjs, dist/types
npm run check:deps     # no runtime dependencies, viem peer only, no wagmi / WalletConnect / DOM
npm run typecheck
npm test               # unit, vector and property tests (node:test)
npm run pack:check     # the tarball holds only dist, README, LICENSE and package.json; bundled manifest 46630 only
```
