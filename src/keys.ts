// Timelock keys of the portfolio stack, computed offline (pinned by the forge vectors).
// Each is keccak256(abi.encode("<namespace>", address)) or a keccak256 constant
// (PortfolioEngine.sol:79, 375-384; RecipeRegistry.sol:107-111, 570-572; ChainlinkOracle.sol:157-159).
import { encodeAbiParameters, getAddress, keccak256, stringToBytes, type Address, type Hex } from 'viem'
import type { Manifest } from './types.js'

const key = (ns: string, a: Address): Hex => keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'address' }], [ns, getAddress(a)]))

export const feedKey = (asset: Address): Hex => key('nexoura.oracle.feed', asset)
export const routeKey = (asset: Address): Hex => key('nexoura.engine.route', asset)
export const equityKey = (asset: Address): Hex => key('nexoura.engine.equity', asset)
export const adapterKey = (adapter: Address): Hex => key('nexoura.registry.adapter', adapter)

export const KEY_MAX_LEG_SLIPPAGE: Hex = keccak256(stringToBytes('nexoura.engine.maxLegSlippage'))
export const KEY_FEES: Hex = keccak256(stringToBytes('nexoura.registry.fees'))
export const KEY_FEE_RECIPIENT: Hex = keccak256(stringToBytes('nexoura.registry.feeRecipient'))
export const KEY_CREATION_OPEN: Hex = keccak256(stringToBytes('nexoura.registry.creationOpen'))

/** PortfolioEngine.APPLY_WINDOW and RecipeRegistry.APPLY_WINDOW (14 days); the oracle has none (never expires). */
export const APPLY_WINDOW_SECONDS = 14n * 86_400n

export type PendingKind = 'feed' | 'route' | 'equity' | 'maxLegSlippage' | 'adapter' | 'fees' | 'feeRecipient' | 'creationOpen'
export type ConfigContract = 'oracle' | 'engine' | 'registry'

export interface PendingKey {
  contract: ConfigContract
  /** the contract's address (from the manifest) */
  address: Address
  key: Hex
  kind: PendingKind
  asset: Address | null
  adapter: Address | null
}

/**
 * Every timelock key that can change a leg in `assets` (spec B.6 pending-change refusal), plus the stack-wide keys:
 * per asset oracle feedKey, engine routeKey and equityKey; the stablecoin's oracle feedKey (USDG prices every leg:
 * PortfolioEngine._preview reads its status and value, it is not pegged at one, and an oracle change never expires;
 * kind 'feed', asset = the stablecoin, always included); per adapter registry adapterKey; engine KEY_MAX_LEG_SLIPPAGE;
 * registry KEY_FEES, KEY_FEE_RECIPIENT and KEY_CREATION_OPEN. Deduplicated, stable order.
 */
export function pendingKeysFor(m: Manifest, assets: readonly Address[], adapters: readonly Address[] = m.adapters.map((a) => a.address)): PendingKey[] {
  const out: PendingKey[] = []
  const seen = new Set<string>()
  const push = (k: PendingKey) => {
    const id = `${k.contract}:${k.key}`
    if (seen.has(id)) return
    seen.add(id)
    out.push(k)
  }
  const oracle = getAddress(m.contracts.chainlinkOracle)
  const engine = getAddress(m.contracts.portfolioEngine)
  const registry = getAddress(m.contracts.recipeRegistry)
  for (const raw of assets) {
    const asset = getAddress(raw)
    push({ contract: 'oracle', address: oracle, key: feedKey(asset), kind: 'feed', asset, adapter: null })
    push({ contract: 'engine', address: engine, key: routeKey(asset), kind: 'route', asset, adapter: null })
    push({ contract: 'engine', address: engine, key: equityKey(asset), kind: 'equity', asset, adapter: null })
  }
  // the stablecoin's feed prices every buy and sell leg
  const stable = getAddress(m.usdg.address)
  push({ contract: 'oracle', address: oracle, key: feedKey(stable), kind: 'feed', asset: stable, adapter: null })
  for (const raw of adapters) {
    const adapter = getAddress(raw)
    push({ contract: 'registry', address: registry, key: adapterKey(adapter), kind: 'adapter', asset: null, adapter })
  }
  push({ contract: 'engine', address: engine, key: KEY_MAX_LEG_SLIPPAGE, kind: 'maxLegSlippage', asset: null, adapter: null })
  push({ contract: 'registry', address: registry, key: KEY_FEES, kind: 'fees', asset: null, adapter: null })
  push({ contract: 'registry', address: registry, key: KEY_FEE_RECIPIENT, kind: 'feeRecipient', asset: null, adapter: null })
  push({ contract: 'registry', address: registry, key: KEY_CREATION_OPEN, kind: 'creationOpen', asset: null, adapter: null })
  return out
}
