// The router stack's manifest (SDK 0.3.0, feature portfolio-router): the wallet holds the tokens and a
// stateless PortfolioRouter buys, switches and sells. Construction, validation and canonical form; no generated
// imports (scripts/gen.ts builds the bundled router manifests with these functions).
import { getAddress, keccak256, stringToBytes, type Address, type Hex } from 'viem'
import { NexouraSdkError } from './error-codes.js'
import { canonicalManifestJson, MULTICALL3_BY_CHAIN, validateManifest, type FromDeploymentOptions } from './manifest-core.js'
import type { Manifest, ManifestAdapter, ManifestAsset } from './types.js'

/** Addresses of one chain's router stack, bundled at SDK build time (never fetched unsigned). */
export interface RouterManifest {
  schema: 'nexoura.manifest/2'
  chainId: number
  stack: 'router'
  contracts: {
    recipeRegistry: Address
    portfolioRouter: Address
    chainlinkOracle: Address
  }
  adapters: ManifestAdapter[]
  usdg: { address: Address; symbol: string; decimals: number }
  /** the uniswap-v3 adapter's quoter */
  quoterV2: Address
  multicall3: Address | null
  /** the registry's deployment block (indexers start here) */
  startBlock: number
  assets: ManifestAsset[]
  issuedAt: string
  signer?: Address
  signature?: Hex
}

const ADDR = /^0x[0-9a-fA-F]{40}$/
const bad = (what: string): never => {
  throw new NexouraSdkError('MANIFEST_INVALID', `router manifest: ${what}`)
}
const obj = (v: unknown, what: string): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} is not an object`)
const addr = (v: unknown, what: string): Address => (typeof v === 'string' && ADDR.test(v) ? getAddress(v) : bad(`${what} is not an address`))

// the shared fields are checked by validateManifest's rules: map a router manifest onto that shape and back
const asV1 = (m: Record<string, unknown>, k: Record<string, unknown>) => ({
  ...m,
  schema: 'nexoura.manifest/1',
  stack: 'portfolio',
  contracts: {
    recipeRegistry: k.recipeRegistry,
    portfolioEngine: k.portfolioRouter,
    chainlinkOracle: k.chainlinkOracle,
    portfolioImplementation: k.portfolioRouter,
  },
})

/** Strict shape check of a router manifest; returns a normalized copy (checksummed addresses). */
export function validateRouterManifest(input: unknown): RouterManifest {
  const m = obj(input, 'manifest')
  if (m.schema !== 'nexoura.manifest/2') bad('schema is not nexoura.manifest/2')
  if (m.stack !== 'router') bad('stack is not "router"')
  const k = obj(m.contracts, 'contracts')
  for (const key of Object.keys(k)) if (!['recipeRegistry', 'portfolioRouter', 'chainlinkOracle'].includes(key)) bad(`unknown contract ${key}`)
  const v = validateManifest(asV1(m, k))
  const out: RouterManifest = {
    schema: 'nexoura.manifest/2',
    chainId: v.chainId,
    stack: 'router',
    contracts: {
      recipeRegistry: v.contracts.recipeRegistry,
      portfolioRouter: addr(k.portfolioRouter, 'contracts.portfolioRouter'),
      chainlinkOracle: v.contracts.chainlinkOracle,
    },
    adapters: v.adapters,
    usdg: v.usdg,
    quoterV2: v.quoterV2,
    multicall3: v.multicall3,
    startBlock: v.startBlock,
    assets: v.assets,
    issuedAt: v.issuedAt,
  }
  if (v.signer !== undefined) out.signer = v.signer
  if (v.signature !== undefined) out.signature = v.signature
  return out
}

/** A router manifest from a deployments file written by Deploy.s.sol with STACK=router (`stack: "router"`). */
export function routerManifestFromDeployment(dep: unknown, o: FromDeploymentOptions = {}): RouterManifest {
  const d = obj(dep, 'deployments file')
  if (d.stack !== 'router') bad('stack is not "router"')
  const k = obj(d.contracts, 'contracts')
  const uni = obj(d.uniswap, 'uniswap')
  const stable = obj(d.stable, 'stable')
  const assetsMap = obj(d.assets, 'assets')
  const chainId = d.chainId
  const fileStart = d.startBlock
  if (o.requireStartBlock && fileStart === undefined && o.startBlock === undefined) bad('startBlock is not recorded')
  const quoter = addr(uni.quoterV2, 'uniswap.quoterV2')
  const adapters: ManifestAdapter[] = [{ address: addr(k.uniswapV3Adapter, 'contracts.uniswapV3Adapter'), kind: 'uniswap-v3', quoter }]
  if (k.uniswapV4Adapter !== undefined) {
    adapters.push({
      address: addr(k.uniswapV4Adapter, 'contracts.uniswapV4Adapter'),
      kind: 'uniswap-v4',
      quoter: addr(uni.v4Quoter, 'uniswap.v4Quoter'),
      poolManager: addr(uni.v4PoolManager, 'uniswap.v4PoolManager'),
    })
  }
  const deployedAt = typeof d.deployedAt === 'number' ? d.deployedAt : 0
  return validateRouterManifest({
    schema: 'nexoura.manifest/2',
    chainId,
    stack: 'router',
    contracts: {
      recipeRegistry: k.recipeRegistry,
      portfolioRouter: k.portfolioRouter,
      chainlinkOracle: k.chainlinkOracle,
    },
    adapters,
    usdg: { address: stable.address, symbol: stable.symbol, decimals: stable.decimals },
    quoterV2: quoter,
    multicall3: o.multicall3 !== undefined ? o.multicall3 : (MULTICALL3_BY_CHAIN[chainId as number] ?? null),
    startBlock: o.startBlock ?? (fileStart as number | undefined) ?? 0,
    assets: Object.keys(assetsMap)
      .sort()
      .map((key) => {
        const a = obj(assetsMap[key], `assets.${key}`)
        return { address: a.address, symbol: a.symbol, decimals: a.decimals, equity: a.equity === true }
      }),
    issuedAt: o.issuedAt ?? new Date(deployedAt * 1000).toISOString(),
  })
}

/** keccak256 of the canonical JSON of a router manifest (the rules of canonicalManifestJson; signer and signature excluded). */
export function routerManifestHash(m: RouterManifest): Hex {
  return keccak256(stringToBytes(canonicalManifestJson(m as unknown as Manifest)))
}
