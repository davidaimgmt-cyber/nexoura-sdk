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

Status: version 0.2.0 (0.2.0 adds Uniswap v4 adapters: see "Uniswap v4 legs" below). Install: `npm install @nexoura/sdk viem`. Testnet only.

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
fetch? })` for the partner API (`/v1/engine`: manifest, assets, recipes, portfolios, activity, `price`, `quote`), with
`retry-after` back-off on `429 RATE_LIMITED` and retryable `503`s and one `Idempotency-Key` per quote reused across
retries; `stepsOf(quote)` turns a quote's steps into transactions for `verifySteps`; `EngineApiError` carries the
Problem's `code`, `details` and `requestId`. Server-side only (the key is a secret): `baseUrl` must be `https://` (`http://` only for localhost or 127.0.0.1), and path parameters are percent-encoded. The executable walkthrough is
[`examples/quickstart.ts`](examples/quickstart.ts).

**`@nexoura/sdk/webhooks`** (its own entry point; the core does not import it): `verifyWebhook({ secret, headers, body,
toleranceSeconds?, now? })` checks a partner webhook delivery under Standard Webhooks v1 (HMAC-SHA256 over
`<webhook-id>.<webhook-timestamp>.<raw body>`, compared in constant time by Web Crypto; 300 s tolerance either way;
any one of several `v1,` signatures or secrets matches during a rotation) and returns the typed `WebhookEvent`, or
throws `WebhookVerificationError` with a `reason` (`MISSING_HEADER`, `BAD_TIMESTAMP`, `TIMESTAMP_TOO_OLD`,
`TIMESTAMP_IN_FUTURE`, `BAD_SECRET`, `NO_MATCHING_SIGNATURE`, `BAD_PAYLOAD`). Pass the **raw** body, dedupe on the
event `id` (equal to `webhook-id`), and re-read the chain before acting: a webhook is a hint. Also `signWebhook` (for
your receiver's tests), `isWebhookEvent`, `WEBHOOK_EVENT_TYPES`. Web Crypto only (Node 20+, Deno, Bun, workers). The
receiver walkthrough is [`examples/webhook-receiver.ts`](examples/webhook-receiver.ts).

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
