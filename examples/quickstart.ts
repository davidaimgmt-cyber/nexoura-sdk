// Quickstart (router stack: the user's wallet holds the tokens): a partner server quotes through the Nexoura API and
// verifies every batch with @nexoura/sdk against its OWN RPC and its OWN intent before the user signs; the API is a
// convenience, the SDK is the trust root. Buy a recipe (routerMint), switch to another (routerRebalance), sell
// (routerRedeem). The Nexoura backend's tests run this file end to end on a local anvil; the sandbox run (46630) is
// yours, with your key, your RPC and a funded test wallet.
//
//   NEXOURA_API_URL     the API (the sandbox URL is in the developer console)
//   NEXOURA_API_KEY     your server-side key with recipes:read, engine:quote, portfolio:read (a secret: never in a
//                       browser, a log or a repo)
//   CHAIN_ID            46630 (sandbox, the default); 31337 for a local anvil. Nothing else: testnets only
//   RPC_URL             YOUR RPC, never one the API names
//   USER_PRIVATE_KEY    the test wallet that signs (a secret; in production your user's wallet signs)
//   DEPLOYMENTS_FILE    31337 only: the local router deployments file (on 46630 the manifest bundled in the SDK is
//                       the only source of addresses, and this variable is refused)
//   QUOTE_SIGNER        optional: the quote signer address you pinned from a trusted channel (signed quotes)
//
// In your project the imports are '@nexoura/sdk' and '@nexoura/sdk/client'; in this repository they are the sources.
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { createPublicClient, createWalletClient, defineChain, getAddress, http, isAddress, isAddressEqual, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { createEngineClient, EngineApiError, stepsOf } from '../src/client.js'
import * as nx from '../src/index.js'

export interface QuickstartConfig {
  apiUrl: string
  apiKey: string
  /** 46630 (sandbox) or 31337 (local anvil) */
  chainId: number
  rpcUrl: string
  userKey: Hex
  /** 31337 only: the local router deployments JSON (else the bundled router manifest) */
  deployments?: unknown
  /** a pinned quote signer: every quote's signature is checked too (a second layer, never instead of verifyRouterBatch) */
  quoteSigner?: Address
  log?: (line: string) => void
}

/** the chains this example runs on: the sandbox and a local anvil, never a mainnet */
export const QUICKSTART_CHAINS: readonly number[] = [46630, 31337]
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/
const MAX_LINE = 2000

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`quickstart: ${message}`)
}

/**
 * One redaction for every printed line: each secret (and, for a URL, its query values, credentials and path) becomes
 * [redacted] in any letter case, control, bidi and zero-width characters are stripped and the line is capped.
 */
export function redactor(secrets: readonly (string | undefined)[]): (line: string) => string {
  const needles = new Set<string>()
  const add = (v: string | undefined) => {
    if (typeof v === 'string' && v.length >= 6) needles.add(v)
  }
  for (const s of secrets) {
    if (typeof s !== 'string' || !s) continue
    add(s)
    if (/^0x[0-9a-fA-F]+$/.test(s)) add(s.slice(2))
    try {
      const u = new URL(s)
      add(u.href)
      add(u.search)
      add(u.username)
      add(u.password)
      if (u.pathname.length > 1) add(u.pathname)
      for (const v of u.searchParams.values()) add(v)
    } catch {
      // not a URL
    }
  }
  const esc = [...needles].sort((x, y) => y.length - x.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = esc.length ? new RegExp(esc.join('|'), 'gi') : null
  return (line: string) => {
    // eslint-disable-next-line no-control-regex
    let out = String(line).replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    if (re) out = out.replace(re, '[redacted]')
    return out.length > MAX_LINE ? `${out.slice(0, MAX_LINE)}...` : out
  }
}

/** codes and messages only (EngineApiError: with its requestId); pass the result through the redactor */
export function describeError(e: unknown): string {
  if (e instanceof EngineApiError) return `${e.code}: ${e.message} (status ${e.status}, requestId ${e.requestId ?? 'none'})`
  if (e instanceof nx.NexouraSdkError) return `${e.code}: ${e.message}`
  if (e instanceof Error) return `${e.name}: ${(e as { shortMessage?: string }).shortMessage ?? e.message}`
  return String(e)
}

export async function quickstart(cfg: QuickstartConfig) {
  const redact = redactor([cfg.apiKey, cfg.rpcUrl, cfg.userKey])
  const out = cfg.log ?? ((l: string) => console.log(l))
  const log = (l: string) => out(redact(l))
  // 0. testnets only, checked before any network call
  check(QUICKSTART_CHAINS.includes(cfg.chainId), 'CHAIN_ID must be 46630 (sandbox) or 31337 (local anvil)')
  check(cfg.chainId !== 46630 || cfg.deployments === undefined, 'on 46630 the router manifest bundled in the SDK is the only source of addresses: unset DEPLOYMENTS_FILE')
  check(typeof cfg.userKey === 'string' && PRIVATE_KEY.test(cfg.userKey), 'USER_PRIVATE_KEY must be 0x followed by 64 hex characters')

  // 1. addresses come from the SDK (bundled), checked on your own RPC; the API's router manifest is only compared
  const pinned = cfg.chainId === 31337 ? nx.routerManifestFromDeployment(cfg.deployments) : nx.BUNDLED_ROUTER_MANIFESTS[cfg.chainId]
  check(pinned && pinned.chainId === cfg.chainId, `no router manifest for chain ${cfg.chainId}`)
  const m: nx.RouterManifest = pinned
  const client = createPublicClient({ transport: http(cfg.rpcUrl) })
  await nx.assertRouterManifestOnChain(client, m)
  const user = privateKeyToAccount(cfg.userKey)
  const chain = defineChain({ id: m.chainId, name: `chain ${m.chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [] } } })
  const wallet = createWalletClient({ account: user, chain, transport: http(cfg.rpcUrl) }) // the wallet checks the RPC's chain id
  const api = createEngineClient({ baseUrl: cfg.apiUrl, apiKey: cfg.apiKey })
  const served = await api.manifest(m.chainId)
  check(served.router !== null && served.router.state === 'ok', 'the API serves no router stack in state ok for this chain: stop')
  check(served.router.manifestHash === nx.routerManifestHash(m), 'the API serves another router manifest than yours: stop')
  const chainId = m.chainId
  const router = m.contracts.portfolioRouter
  const now = () => BigInt(Math.floor(Date.now() / 1000))
  const balanceAt = (token: Address, blockNumber: bigint) => nx.read.balance(client, token, user.address, { blockNumber })
  const allowance = (token: Address) => client.readContract({ address: token, abi: nx.erc20Abi, functionName: 'allowance', args: [user.address, router] }) as Promise<bigint>

  /**
   * One router action. Quote, verify the whole batch (your RPC, your intent), send its approvals and confirm each; quote
   * again and verify with the SAME intent; send any approval the re-quote still has; check every allowance on your RPC;
   * then send the call with your own gas estimate (never the quote's gas). Only VerifiedRouterTx.request is sent.
   */
  async function verifyAndSend(req: nx.EngineQuoteRequest, expect: nx.RouterIntent, checkCall: (call: nx.VerifiedRouterTx) => void = () => {}) {
    const verify = async (q: nx.EngineQuote) => {
      check(q.stack === 'router', 'the quote is not for the router stack')
      if (cfg.quoteSigner) await nx.verifyQuoteSignatures(q, { pinnedSigner: cfg.quoteSigner })
      const v = await nx.verifyRouterBatch(stepsOf(q), { manifest: m, client, expectedFrom: user.address, expectedChainId: chainId, now: now(), quoteExpiresAt: BigInt(q.expiresAt), expect })
      checkCall(v[v.length - 1])
      return v
    }
    const send = async (v: nx.VerifiedRouterTx) => {
      const { to, data } = v.request // value is always 0 on the router stack; the wallet fills nonce and fees
      const gas = ((await client.estimateGas({ account: user.address, to, data })) * 12n) / 10n
      const hash = await wallet.sendTransaction({ to, data, value: 0n, gas })
      const r = await client.waitForTransactionReceipt({ hash })
      check(r.status === 'success', `${v.action} reverted (${hash})`)
      return r
    }
    let verified = await verify(await api.quote(req))
    if (verified.length > 1) {
      for (const a of verified.slice(0, -1)) await send(a) // exact approvals (spender the router), each confirmed
      verified = await verify(await api.quote(req))
      for (const a of verified.slice(0, -1)) await send(a) // still short: verified, sent as they are
    }
    const call = verified[verified.length - 1]
    for (const [token, amount] of nx.routerPulls(m, call.action, call.args)) check((await allowance(token)) === amount, `the allowance of ${token} to the router is not exactly the ${amount} the call pulls`)
    return { call, receipt: await send(call) }
  }

  try {
    // 2. the catalogue: the listing names candidate ids only. Each is read on your RPC and kept when it is a public,
    //    listed recipe of the registry owner (the starter recipes) made of crypto assets of your manifest
    const page = await api.recipes(chainId, { stack: 'router' })
    check(page.stack === 'router' && page.items.every((x) => x.stack === 'router'), 'the listing is not the router stack: stop')
    const owner = getAddress((await client.readContract({ address: m.contracts.recipeRegistry, abi: nx.recipeRegistryAbi, functionName: 'owner' })) as Address)
    const crypto = (x: Address) => m.assets.some((y) => isAddressEqual(y.address, x) && y.equity !== true)
    const kept: { id: bigint; symbol: string; assets: Address[] }[] = []
    for (const item of page.items.slice(0, 25)) {
      check(/^[1-9][0-9]{0,20}$/.test(item.recipeId), 'the listing has a malformed recipe id')
      const r = await nx.routerRead.recipe(client, m, BigInt(item.recipeId))
      if (r.isPublic && !r.delisted && isAddressEqual(r.creator, owner) && r.assets.length > 0 && r.assets.every((x) => crypto(x.address))) kept.push({ id: r.recipeId, symbol: r.symbol, assets: r.assets.map((x) => x.address) })
      else log(`skipped recipe ${r.recipeId}: not a public recipe of the registry owner made of crypto assets of the manifest`)
    }
    const holds = (r: { assets: Address[] }, x: Address) => r.assets.some((y) => isAddressEqual(y, x))
    const a = kept.find((r) => r.assets.length >= 2)
    const b = a && kept.find((r) => r.id !== a.id && a.assets.some((x) => !holds(r, x)))
    check(a && b, 'no recipe pair to switch')
    log(`recipes: buy ${a.symbol} (${a.id}), switch to ${b.symbol} (${b.id})`)
    const tracked = [...new Set([...a.assets, ...b.assets])].filter((x) => !isAddressEqual(x, m.usdg.address))
    const startBlock = await client.getBlockNumber()
    const start = new Map<Address, bigint>()
    for (const x of tracked) start.set(x, await balanceAt(x, startBlock))

    // 3. buy A: your own intent, then exactly stableIn leaves the wallet and each of A's assets arrives
    const stableIn = 500n * 10n ** BigInt(m.usdg.decimals)
    const buy = await verifyAndSend({ chainId, from: user.address, action: 'routerMint', params: { recipeId: String(a.id), stableIn: String(stableIn) } }, { action: 'mint', recipeId: a.id, stableIn })
    const atBuy = buy.receipt.blockNumber
    check((await balanceAt(m.usdg.address, atBuy)) === (await balanceAt(m.usdg.address, atBuy - 1n)) - stableIn, 'exactly stableIn left the wallet')
    const afterBuy = new Map<Address, bigint>()
    for (const x of tracked) afterBuy.set(x, await balanceAt(x, atBuy))
    check(a.assets.every((x) => afterBuy.get(x)! > start.get(x)!), "the wallet gained each of A's assets")
    log(`bought ${a.symbol} for ${stableIn} USDG units, ${a.assets.length} assets into the wallet`)

    // 4. the API's view: estimated positions (retried while the router indexer catches up); nothing is sized from it
    let listed = false
    for (let i = 0; i < 60 && !listed; i++) {
      listed = (await api.ownerPositions(chainId, user.address)).items.some((x) => x.recipeId === String(a.id) && x.estimated === true)
      if (!listed) await new Promise((r) => setTimeout(r, 500))
    }
    check(listed, 'the positions do not list the recipe yet')

    // 5. switch A to B: sell what B does not hold (this run's amounts), buy B's assets; bound by YOUR OWN previews
    const bAssets = (await nx.routerRead.recipeAssets(client, m, b.id)).map((x) => x.asset)
    const sells = a.assets.filter((x) => !bAssets.some((y) => isAddressEqual(x, y))).map((asset) => ({ asset, amount: afterBuy.get(asset)! - start.get(asset)! }))
    const buys = bAssets.filter((x) => !sells.some((s) => isAddressEqual(s.asset, x)))
    check(sells.length > 0 && sells.every((s) => s.amount > 0n) && buys.length > 0, 'nothing to switch')
    let fairOut = 0n
    for (const s of sells) fairOut += (await nx.routerRead.previewSell(client, m, s.asset, s.amount)).fairOut
    const maxTradeStable = (fairOut * 102n) / 100n + 1n
    const sw = await verifyAndSend(
      { chainId, from: user.address, action: 'routerRebalance', params: { fromRecipeId: String(a.id), toRecipeId: String(b.id), sells: sells.map((s) => ({ asset: s.asset, amount: String(s.amount) })) } },
      { action: 'rebalance', fromRecipeId: a.id, toRecipeId: b.id, sells: sells.map((s) => s.asset), buys, sellAmounts: sells.map((s) => s.amount), maxTradeStable },
      (v) => {
        // the buys spend the sells' proceeds: at least 99% of the sells' minimums
        const x = v.args as nx.RouterArgs['rebalance']
        const spend = x.buys.reduce((t, l) => t + l.amount, 0n)
        const minsOut = x.sells.reduce((t, l) => t + l.minOut, 0n)
        check(x.buys.length > 0 && spend * 100n >= minsOut * 99n, 'the switch does not spend the proceeds of its sells')
      },
    )
    const atSwitch = sw.receipt.blockNumber
    for (const s of sells) check((await balanceAt(s.asset, atSwitch)) === (await balanceAt(s.asset, atSwitch - 1n)) - s.amount, `exactly ${s.amount} of ${s.asset} was sold`)
    for (const l of (sw.call.args as nx.RouterArgs['rebalance']).buys) check((await balanceAt(l.asset, atSwitch)) >= (await balanceAt(l.asset, atSwitch - 1n)) + l.minOut, `${l.asset} rose by at least its minimum`)
    const usdgLeft = (await balanceAt(m.usdg.address, atSwitch)) - (await balanceAt(m.usdg.address, atSwitch - 1n))
    check(usdgLeft >= 0n, 'a switch never takes USDG from the wallet')
    log(`switched to ${b.symbol}: sold ${sells.length}, bought ${buys.length}, ${usdgLeft} USDG units left over to the wallet`)

    // 6. sell what this run bought: the wallet's own balance deltas at the switch's block, never the positions estimate
    const held: { asset: Address; amount: bigint }[] = []
    for (const x of tracked) {
      const d = (await balanceAt(x, atSwitch)) - start.get(x)!
      if (d > 0n) held.push({ asset: x, amount: d })
    }
    check(held.length > 0, 'nothing to redeem')
    const assets = held.map((x) => x.asset)
    const amounts = held.map((x) => x.amount)
    const red = await verifyAndSend(
      { chainId, from: user.address, action: 'routerRedeem', params: { recipeId: String(b.id), assets, amounts: amounts.map(String) } },
      { action: 'redeem', assets, amounts },
      (v) => check((v.args as nx.RouterArgs['redeem']).recipeId === b.id, 'the redeem names another recipe'),
    )
    const atRedeem = red.receipt.blockNumber
    const usdgBack = (await balanceAt(m.usdg.address, atRedeem)) - (await balanceAt(m.usdg.address, atRedeem - 1n))
    check(usdgBack > 0n, 'the redeem paid USDG to the wallet')
    for (const x of held) check((await balanceAt(x.asset, atRedeem)) === start.get(x.asset), `${x.asset} is back at its start balance`)
    log(`redeemed ${held.length} assets for ${usdgBack} USDG units`)
    return {
      recipeA: String(a.id),
      recipeB: String(b.id),
      stableIn: String(stableIn),
      sold: sells.map((s) => ({ asset: s.asset, amount: String(s.amount) })),
      bought: buys,
      redeemed: held.map((x) => ({ asset: x.asset, amount: String(x.amount) })),
      usdgLeft: String(usdgLeft),
      usdgBack: String(usdgBack),
    }
  } catch (e) {
    // an abandoned run can leave an exact allowance to the router: show it (approve 0 to clear it)
    for (const t of [m.usdg.address, ...m.assets.map((x) => x.address)]) {
      const left = await allowance(t).catch(() => 0n)
      if (left > 0n) log(`outstanding allowance to the router: ${left} of ${t}`)
    }
    throw e
  }
}

// run directly: node --import tsx examples/quickstart.ts (secrets come from the environment and are never printed)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const redact = redactor([env.NEXOURA_API_KEY, env.RPC_URL, env.USER_PRIVATE_KEY])
  const run = async () => {
    const need = (k: string) => {
      const v = env[k]
      if (!v) throw new Error(`quickstart: set ${k}`)
      return v
    }
    // testnets only, before anything is read: no network call, no file read for another chain
    const chainId = env.CHAIN_ID === undefined ? 46630 : Number(env.CHAIN_ID)
    check(QUICKSTART_CHAINS.includes(chainId), 'CHAIN_ID must be 46630 (sandbox) or 31337 (local anvil)')
    check(chainId !== 46630 || !env.DEPLOYMENTS_FILE, 'on 46630 the router manifest bundled in the SDK is the only source of addresses: unset DEPLOYMENTS_FILE')
    check(chainId !== 31337 || env.DEPLOYMENTS_FILE, 'on 31337 set DEPLOYMENTS_FILE (the local router deployments file)')
    const userKey = need('USER_PRIVATE_KEY')
    check(PRIVATE_KEY.test(userKey), 'USER_PRIVATE_KEY must be 0x followed by 64 hex characters')
    check(!env.QUOTE_SIGNER || isAddress(env.QUOTE_SIGNER, { strict: false }), 'QUOTE_SIGNER is not an address')
    return quickstart({
      apiUrl: need('NEXOURA_API_URL'),
      apiKey: need('NEXOURA_API_KEY'),
      chainId,
      rpcUrl: need('RPC_URL'),
      userKey: userKey as Hex,
      deployments: chainId === 31337 ? JSON.parse(readFileSync(need('DEPLOYMENTS_FILE'), 'utf8')) : undefined,
      quoteSigner: env.QUOTE_SIGNER ? getAddress(env.QUOTE_SIGNER) : undefined,
      log: (l) => console.log(redact(l)),
    })
  }
  run()
    .then((summary) => console.log(redact(`QUICKSTART_OK ${JSON.stringify(summary)}`)))
    .catch((e) => {
      console.error(redact(describeError(e)))
      process.exit(1)
    })
}
