// Quickstart: a partner server quotes through the Nexoura API and verifies
// every step with @nexoura/sdk against its OWN RPC and its OWN intent before the user signs; the API is a convenience,
// the SDK is the trust root. The Nexoura backend's tests run this file end to end on a local anvil; the
// sandbox run (46630) is yours, with your key and RPC.
//
//   NEXOURA_API_URL     the API (sandbox https://nexoura-api.onrender.com)
//   NEXOURA_API_KEY     your server-side key (a secret: never in a browser, a log or a repo)
//   CHAIN_ID            46630 (sandbox); 31337 for a local anvil
//   RPC_URL             YOUR RPC, never one the API names
//   USER_PRIVATE_KEY    the test wallet that signs (a secret; in production your user's wallet signs)
//   DEPLOYMENTS_FILE    31337 only: the local deployments file (other chains use the manifest bundled in the SDK)
//   QUOTE_SIGNER        optional: the quote signer address you pinned from a trusted channel (signed quotes)
//
// In your project the imports are '@nexoura/sdk' and '@nexoura/sdk/client'; in this repository they are the sources.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createPublicClient, createWalletClient, getAddress, http, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createEngineClient, stepsOf } from '../src/client.js'
import * as nx from '../src/index.js'

export interface QuickstartConfig {
  apiUrl: string
  apiKey: string
  chainId: number
  rpcUrl: string
  userKey: Hex
  /** 31337 only: the local deployments JSON (else the bundled manifest) */
  deployments?: unknown
  /** a pinned quote signer: every quote's signature is checked too (a second layer, never instead of verifySteps) */
  quoteSigner?: Address
  log?: (line: string) => void
}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`quickstart: ${message}`)
}

export async function quickstart(cfg: QuickstartConfig) {
  const log = cfg.log ?? ((l: string) => console.log(l))
  // 1. addresses come from the SDK (bundled), checked on your own RPC; the API's manifest is only compared
  const m = cfg.chainId === 31337 ? nx.manifestFromDeployment(cfg.deployments) : nx.getManifest(cfg.chainId)
  const client = createPublicClient({ transport: http(cfg.rpcUrl) })
  await nx.assertManifestOnChain(client, m)
  const user = privateKeyToAccount(cfg.userKey)
  const wallet = createWalletClient({ account: user, transport: http(cfg.rpcUrl) })
  const api = createEngineClient({ baseUrl: cfg.apiUrl, apiKey: cfg.apiKey })
  const served = await api.manifest(cfg.chainId)
  check(served.manifestHash === nx.manifestHash(m), 'the API serves another manifest than the bundled one: stop')
  const chainId = m.chainId
  const now = () => BigInt(Math.floor(Date.now() / 1000))

  /** verify every step with the SDK (your RPC, your intent), then send each VerifiedTx.request and wait */
  async function verifyAndSend(q: nx.EngineQuote, expect: nx.Intent, o: { only?: number } = {}) {
    if (cfg.quoteSigner) await nx.verifyQuoteSignatures(q, { pinnedSigner: cfg.quoteSigner })
    const verified = await nx.verifySteps(stepsOf(q), { manifest: m, client, expectedFrom: user.address, expectedChainId: chainId, now: now(), quoteExpiresAt: BigInt(q.expiresAt), expect })
    const receipts = []
    for (const v of verified.slice(0, o.only ?? verified.length)) {
      const { to, data, value, gas } = v.request // only these fields: the wallet fills nonce and fees
      const hash = await wallet.sendTransaction({ chain: null, to, data, value, gas })
      const r = await client.waitForTransactionReceipt({ hash })
      check(r.status === 'success', `${v.action} reverted (${hash})`)
      receipts.push(r)
    }
    return { verified, receipts }
  }

  // 2. the catalogue: the tenant's model recipes first, then public ones
  const page = await api.recipes(chainId)
  const a = page.items.find((x) => x.source === 'model') ?? page.items[0]
  check(a, 'no recipe to buy')
  const b = page.items.find((x) => x.recipeId !== a.recipeId && x.assets.every((y) => !a.assets.some((z) => z.address === y.address))) ?? page.items.find((x) => x.recipeId !== a.recipeId)
  check(b, 'no second recipe to switch to')
  log(`recipes: buy ${a.symbol} (${a.recipeId}, ${a.source}), switch to ${b.symbol} (${b.recipeId})`)

  // 3. buy: quote with your own salt (one address across re-quotes), verify, approve, re-quote, verify, send
  const stableIn = 500n * 10n ** BigInt(m.usdg.decimals)
  const salt = nx.randomSalt()
  const buy = { chainId, from: user.address, action: 'createPortfolioAndMint' as const, params: { recipeId: a.recipeId, stableIn: String(stableIn), salt } }
  const expectBuy: nx.Intent = { action: 'createPortfolioAndMint', recipeId: BigInt(a.recipeId), stableIn, salt }
  let q = await api.quote(buy)
  if (q.steps[0].kind === 'approve') {
    // the approve is exactly stableIn to the engine (verifySteps refuses anything else); send it alone, then re-quote
    await verifyAndSend(q, expectBuy, { only: 1 })
    log('approve: exactly stableIn to the engine, mined')
    q = await api.quote(buy)
  }
  check(q.steps.length === 1 && q.checks.simulation === 'ok', 'after the approval: one step, simulated')
  const usdg0 = await nx.read.balance(client, m.usdg.address, user.address)
  const bought = await verifyAndSend(q, expectBuy)
  const portfolio = bought.verified[0].portfolio as Address // predicted from YOUR salt in the verified calldata
  check(portfolio === nx.predictPortfolio(m, user.address, salt), 'the created portfolio is the predicted one')
  check((await nx.read.balance(client, m.usdg.address, user.address)) === usdg0 - stableIn, 'exactly stableIn left the wallet')
  log(`bought ${portfolio} for ${stableIn} USDG units (fee ${q.fees?.amount}, from the previews)`)

  // 4. the API's views: the owner's portfolios (the read model; retried while it catches up) and live positions
  let listed = false
  for (let i = 0; i < 60 && !listed; i++) {
    listed = (await api.ownerPortfolios(chainId, user.address)).items.some((x) => x.portfolio === portfolio)
    if (!listed) await new Promise((r) => setTimeout(r, 500))
  }
  check(listed, 'the portfolio is listed for its owner')
  const view = await api.portfolio(chainId, portfolio)
  check(view.owner === user.address && view.recipeId === a.recipeId && view.positions.some((x) => !x.isUsdg && BigInt(x.balance) > 0n), 'the portfolio holds the recipe')

  // 5. switch to recipe B: bound the sells with YOUR OWN quoteRebalance (never with the response's numbers)
  const own = await nx.quoteRebalance(client, m, { portfolio, owner: user.address, targetRecipeId: BigInt(b.recipeId) })
  const maxTradeStable = (own.sellLegs.reduce((t, l) => t + l.quote.leg.fairOut, 0n) * 102n) / 100n + 1n
  const sw = await api.quote({ chainId, from: user.address, action: 'rebalance', params: { portfolio, targetRecipeId: b.recipeId } })
  await verifyAndSend(sw, { action: 'rebalance', portfolio, targetRecipeId: BigInt(b.recipeId), maxTradeStable })
  check((await nx.read.portfolio(client, m, portfolio))?.recipeId === BigInt(b.recipeId), 'switched')
  log(`switched to ${b.symbol}: ${sw.legs.filter((l) => l.side === 'sell').length} sells, ${sw.legs.filter((l) => l.side === 'buy').length} buys`)

  // 6. redeem, keeping one asset in kind (min 0 for it; gas at or above the redeem floor)
  const keep = getAddress(b.assets[b.assets.length - 1].address)
  const keptBefore = await nx.read.balance(client, keep, portfolio)
  const usdg1 = await nx.read.balance(client, m.usdg.address, user.address)
  const red = await api.quote({ chainId, from: user.address, action: 'redeem', params: { portfolio, keepInKind: [keep] } })
  check(BigInt(red.steps[0].gas) >= BigInt(red.steps[0].gasFloor ?? 0), 'the redeem gas is at least its floor')
  await verifyAndSend(red, { action: 'redeem', portfolio, keepInKind: [keep] })
  const usdg2 = await nx.read.balance(client, m.usdg.address, user.address)
  check(usdg2 > usdg1, 'the redeem paid USDG to the owner')
  check((await nx.read.balance(client, keep, portfolio)) === keptBefore && keptBefore > 0n, 'the kept asset stayed')
  const afterRedeem = await api.portfolio(chainId, portfolio)
  check(afterRedeem.positions.find((x) => x.isUsdg)?.balance === '0', 'no USDG left in the portfolio: it went to the owner')
  log(`redeemed ${usdg2 - usdg1} USDG units to the owner; ${keep} kept in kind`)

  // 7. withdraw everything left in kind (gas at or above the withdrawBatch floor)
  const wb = await api.quote({ chainId, from: user.address, action: 'withdrawBatch', params: { portfolio } })
  const keptUser = await nx.read.balance(client, keep, user.address)
  await verifyAndSend(wb, { action: 'withdrawBatch', portfolio })
  check((await nx.read.balance(client, keep, user.address)) === keptUser + keptBefore, 'the kept asset reached the owner')
  check((await nx.read.portfolio(client, m, portfolio))?.positions.every((x) => x.balance === 0n), 'the portfolio is empty')
  log('withdrawn in kind: the portfolio is empty')

  // 8. the user's own recipe: create, publish a version, make it private
  const symbol = `NXR-Q${nx.randomSalt().slice(2, 8).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}`
  const assets = a.assets.map((x) => getAddress(x.address))
  const weightsBps = assets.map((_, i) => (i === assets.length - 1 ? 10_000 - Math.floor(10_000 / assets.length) * (assets.length - 1) : Math.floor(10_000 / assets.length)))
  const cr = await api.quote({ chainId, from: user.address, action: 'createRecipe', params: { symbol, name: 'Quickstart mix', assets, weightsBps, isPublic: true } })
  await verifyAndSend(cr, { action: 'createRecipe', symbol, name: 'Quickstart mix', assets, weightsBps, isPublic: true })
  const mine = (await nx.read.recipes(client, m, { fromId: 1n, limit: 100 })).find((x) => x.symbol === symbol)
  check(mine && mine.creator === user.address, 'the recipe exists, created by the user')
  const v2 = [assets[0]]
  const pv = await api.quote({ chainId, from: user.address, action: 'publishVersion', params: { seriesId: String(mine!.seriesId), assets: v2, weightsBps: [10_000] } })
  await verifyAndSend(pv, { action: 'publishVersion', seriesId: mine!.seriesId, assets: v2, weightsBps: [10_000] })
  const sv = await api.quote({ chainId, from: user.address, action: 'setVisibility', params: { seriesId: String(mine!.seriesId), isPublic: false } })
  await verifyAndSend(sv, { action: 'setVisibility', seriesId: mine!.seriesId, isPublic: false })
  const latest = await nx.read.latestVersion(client, m, mine!.seriesId)
  const r2 = await nx.read.recipe(client, m, latest.recipeId)
  check(latest.version === 2 && !r2.isPublic, 'version 2 published and the series made private')
  log(`recipe ${symbol}: series ${mine!.seriesId}, version 2 (recipe ${latest.recipeId}), private`)
  return { portfolio, recipeA: a.recipeId, recipeB: b.recipeId, kept: keep, redeemedUsdg: String(usdg2 - usdg1), recipe: { symbol, seriesId: String(mine!.seriesId), v2: String(latest.recipeId) } }
}

// run directly: node --import tsx examples/quickstart.ts (secrets come from the environment and are never printed)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const need = (k: string) => {
    const v = env[k]
    if (!v) throw new Error(`set ${k}`)
    return v
  }
  quickstart({
    apiUrl: need('NEXOURA_API_URL'),
    apiKey: need('NEXOURA_API_KEY'),
    chainId: Number(env.CHAIN_ID ?? 46630),
    rpcUrl: need('RPC_URL'),
    userKey: need('USER_PRIVATE_KEY') as Hex,
    deployments: env.DEPLOYMENTS_FILE ? JSON.parse(readFileSync(env.DEPLOYMENTS_FILE, 'utf8')) : undefined,
    quoteSigner: env.QUOTE_SIGNER ? (getAddress(env.QUOTE_SIGNER) as Address) : undefined,
  })
    .then((summary) => console.log(`QUICKSTART_OK ${JSON.stringify(summary)}`))
    .catch((e) => {
      // codes and messages only: nothing here carries the key or the RPC URL
      const short = (e as { shortMessage?: string }).shortMessage
      console.error(e instanceof nx.NexouraSdkError ? `${e.code}: ${e.message}` : e instanceof Error ? `${e.name}: ${short ?? e.message}` : String(e))
      process.exit(1)
    })
}
