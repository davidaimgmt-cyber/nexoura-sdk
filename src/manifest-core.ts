// Manifest construction, validation and canonical form. No generated imports: scripts/gen.ts builds the bundled
// manifests with these functions.
import { getAddress, keccak256, stringToBytes, type Address, type Hex } from 'viem'
import { NexouraSdkError } from './error-codes.js'
import type { Manifest, ManifestAdapter, ManifestAsset } from './types.js'

/** Multicall3 per chain, only where its code was verified (P10): 4663 per the verify run (the 4663 chain config). */
export const MULTICALL3_BY_CHAIN: Readonly<Record<number, Address | null>> = Object.freeze({
  4663: '0xcA11bde05977b3631167028862bE2a173976CA11',
  46630: null,
  31337: null,
})

const ADDR = /^0x[0-9a-fA-F]{40}$/
const HEX = /^0x([0-9a-fA-F]{2})*$/

const bad = (what: string): never => {
  throw new NexouraSdkError('MANIFEST_INVALID', `manifest: ${what}`)
}

const obj = (v: unknown, what: string): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(`${what} is not an object`)

const addr = (v: unknown, what: string): Address => (typeof v === 'string' && ADDR.test(v) ? getAddress(v) : bad(`${what} is not an address`))

const str = (v: unknown, what: string, max = 64): string =>
  typeof v === 'string' && v.length <= max ? v : bad(`${what} is not a string`)

const int = (v: unknown, what: string, min = 0, max = Number.MAX_SAFE_INTEGER): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : bad(`${what} is not an integer in [${min}, ${max}]`)

const decimals = (v: unknown, what: string) => int(v, what, 0, 18)

export interface FromDeploymentOptions {
  /** overrides the file's startBlock (local chains have none: 0 by default) */
  startBlock?: number
  /** bundling refuses a file without startBlock (gen.ts) */
  requireStartBlock?: boolean
  /** overrides the per-chain Multicall3 table */
  multicall3?: Address | null
  issuedAt?: string
}

/**
 * A manifest from a deployments file of the portfolio stack (written by the Deploy script; testnet.sh
 * adds startBlock). Refuses anything that is not `stack: "portfolio"`.
 */
export function manifestFromDeployment(dep: unknown, o: FromDeploymentOptions = {}): Manifest {
  const d = obj(dep, 'deployments file')
  if (d.stack !== 'portfolio') bad('stack is not "portfolio"')
  const chainId = int(d.chainId, 'chainId', 1)
  const k = obj(d.contracts, 'contracts')
  const uni = obj(d.uniswap, 'uniswap')
  const stable = obj(d.stable, 'stable')
  const assetsMap = obj(d.assets, 'assets')
  const fileStart = d.startBlock === undefined ? undefined : int(d.startBlock, 'startBlock')
  if (o.requireStartBlock && fileStart === undefined && o.startBlock === undefined) bad('startBlock is not recorded')
  const startBlock = o.startBlock ?? fileStart ?? 0
  const assets: ManifestAsset[] = Object.keys(assetsMap)
    .sort()
    .map((key) => {
      const a = obj(assetsMap[key], `assets.${key}`)
      return {
        address: addr(a.address, `assets.${key}.address`),
        symbol: str(a.symbol, `assets.${key}.symbol`, 32),
        decimals: decimals(a.decimals, `assets.${key}.decimals`),
        equity: a.equity === true,
      }
    })
  const quoter = addr(uni.quoterV2, 'uniswap.quoterV2')
  const adapters: ManifestAdapter[] = [{ address: addr(k.uniswapV3Adapter, 'contracts.uniswapV3Adapter'), kind: 'uniswap-v3', quoter }]
  // a v4 adapter (the Deploy script writes contracts.uniswapV4Adapter, uniswap.v4PoolManager and
  // uniswap.v4Quoter only when it deploys one)
  if (k.uniswapV4Adapter !== undefined) {
    adapters.push({
      address: addr(k.uniswapV4Adapter, 'contracts.uniswapV4Adapter'),
      kind: 'uniswap-v4',
      quoter: addr(uni.v4Quoter, 'uniswap.v4Quoter'),
      poolManager: addr(uni.v4PoolManager, 'uniswap.v4PoolManager'),
    })
  }
  const deployedAt = d.deployedAt === undefined ? 0 : int(d.deployedAt, 'deployedAt')
  const m: Manifest = {
    schema: 'nexoura.manifest/1',
    chainId,
    stack: 'portfolio',
    contracts: {
      recipeRegistry: addr(k.recipeRegistry, 'contracts.recipeRegistry'),
      portfolioEngine: addr(k.portfolioEngine, 'contracts.portfolioEngine'),
      chainlinkOracle: addr(k.chainlinkOracle, 'contracts.chainlinkOracle'),
      portfolioImplementation: addr(k.portfolioImplementation, 'contracts.portfolioImplementation'),
    },
    adapters,
    usdg: {
      address: addr(stable.address, 'stable.address'),
      symbol: str(stable.symbol, 'stable.symbol', 32),
      decimals: decimals(stable.decimals, 'stable.decimals'),
    },
    quoterV2: quoter,
    multicall3: o.multicall3 !== undefined ? o.multicall3 : (MULTICALL3_BY_CHAIN[chainId] ?? null),
    startBlock,
    assets,
    issuedAt: o.issuedAt ?? new Date(deployedAt * 1000).toISOString(),
  }
  return validateManifest(m)
}

/** Strict shape check of a manifest (bundled or remote); returns a normalized copy (checksummed addresses). */
export function validateManifest(input: unknown): Manifest {
  const m = obj(input, 'manifest')
  if (m.schema !== 'nexoura.manifest/1') bad('schema is not nexoura.manifest/1')
  if (m.stack !== 'portfolio') bad('stack is not "portfolio"')
  const k = obj(m.contracts, 'contracts')
  const u = obj(m.usdg, 'usdg')
  if (!Array.isArray(m.adapters) || m.adapters.length < 1 || m.adapters.length > 8) bad('adapters')
  if (!Array.isArray(m.assets) || m.assets.length > 256) bad('assets')
  if (typeof m.issuedAt !== 'string' || Number.isNaN(Date.parse(m.issuedAt))) bad('issuedAt')
  const out: Manifest = {
    schema: 'nexoura.manifest/1',
    chainId: int(m.chainId, 'chainId', 1),
    stack: 'portfolio',
    contracts: {
      recipeRegistry: addr(k.recipeRegistry, 'contracts.recipeRegistry'),
      portfolioEngine: addr(k.portfolioEngine, 'contracts.portfolioEngine'),
      chainlinkOracle: addr(k.chainlinkOracle, 'contracts.chainlinkOracle'),
      portfolioImplementation: addr(k.portfolioImplementation, 'contracts.portfolioImplementation'),
    },
    adapters: (m.adapters as unknown[]).map((x, i): ManifestAdapter => {
      const a = obj(x, `adapters[${i}]`)
      const base = { address: addr(a.address, `adapters[${i}].address`), quoter: addr(a.quoter, `adapters[${i}].quoter`) }
      if (a.kind === 'uniswap-v3') return { address: base.address, kind: 'uniswap-v3', quoter: base.quoter }
      if (a.kind === 'uniswap-v4') {
        return { address: base.address, kind: 'uniswap-v4', quoter: base.quoter, poolManager: addr(a.poolManager, `adapters[${i}].poolManager`) }
      }
      return bad(`adapters[${i}].kind`)
    }),
    usdg: { address: addr(u.address, 'usdg.address'), symbol: str(u.symbol, 'usdg.symbol', 32), decimals: decimals(u.decimals, 'usdg.decimals') },
    quoterV2: addr(m.quoterV2, 'quoterV2'),
    multicall3: m.multicall3 === null ? null : addr(m.multicall3, 'multicall3'),
    startBlock: int(m.startBlock, 'startBlock'),
    assets: (m.assets as unknown[]).map((x, i) => {
      const a = obj(x, `assets[${i}]`)
      if (typeof a.equity !== 'boolean') bad(`assets[${i}].equity`)
      return {
        address: addr(a.address, `assets[${i}].address`),
        symbol: str(a.symbol, `assets[${i}].symbol`, 32),
        decimals: decimals(a.decimals, `assets[${i}].decimals`),
        equity: a.equity as boolean,
      }
    }),
    issuedAt: m.issuedAt as string,
  }
  if (m.signer !== undefined) out.signer = addr(m.signer, 'signer')
  if (m.signature !== undefined) {
    if (typeof m.signature !== 'string' || !HEX.test(m.signature)) bad('signature')
    out.signature = m.signature as Hex
  }
  const known = new Set(['schema', 'chainId', 'stack', 'contracts', 'adapters', 'usdg', 'quoterV2', 'multicall3', 'startBlock', 'assets', 'issuedAt', 'signer', 'signature'])
  for (const key of Object.keys(m)) if (!known.has(key)) bad(`unknown field ${key}`)
  // adapters[0] is the uniswap-v3 adapter (quoterV2 is its quoter, for readers that predate adapters[]); no address twice
  if (out.adapters[0].kind !== 'uniswap-v3') bad('adapters[0] is not the uniswap-v3 adapter')
  if (out.adapters[0].quoter !== out.quoterV2) bad('quoterV2 differs from adapters[0].quoter')
  if (new Set(out.adapters.map((a) => a.address)).size !== out.adapters.length) bad('an adapter is listed twice')
  return out
}

function canon(v: unknown, top: boolean): string {
  if (v === null) return 'null'
  if (typeof v === 'boolean') return v ? 'true' : 'false'
  if (typeof v === 'string') return JSON.stringify(ADDR.test(v) ? v.toLowerCase() : v)
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) bad('a number is not an integer')
    return JSON.stringify(String(v))
  }
  if (typeof v === 'bigint') return JSON.stringify(v.toString())
  if (Array.isArray(v)) return `[${v.map((x) => canon(x, false)).join(',')}]`
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    const keys = Object.keys(o)
      .filter((k) => o[k] !== undefined && !(top && (k === 'signer' || k === 'signature')))
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canon(o[k], false)}`).join(',')}}`
  }
  return bad(`unsupported value ${typeof v}`)
}

/**
 * The canonical JSON of a manifest (P10): keys sorted recursively, addresses lower case, integers as decimal strings,
 * no whitespace, `signer` and `signature` excluded. Signatures cover keccak256 of it.
 */
export function canonicalManifestJson(m: Manifest): string {
  return canon(m, true)
}

export function manifestHash(m: Manifest): Hex {
  return keccak256(stringToBytes(canonicalManifestJson(m)))
}
