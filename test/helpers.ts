// Test helpers: a seeded PRNG, deterministic addresses, vector loaders and a unit-test manifest.
import { readFileSync } from 'node:fs'
import { getAddress, keccak256, stringToBytes, type Address } from 'viem'
import type { Manifest } from '../src/types.js'
import { VECTORS_DIR } from './vectors-dir.js'

/** mulberry32: a small deterministic PRNG for property tests (fixed seeds). */
export function prng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    /** a bigint in [0, max] */
    big: (max: bigint) => {
      if (max <= 0n) return 0n
      let r = 0n
      for (let i = 0; i < 8; i++) r = (r << 32n) | BigInt(Math.floor(next() * 4294967296))
      return r % (max + 1n)
    },
    pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)],
    bool: () => next() < 0.5,
  }
}

/** A deterministic address from a tag. */
export const addr = (tag: string): Address => getAddress(`0x${keccak256(stringToBytes(tag)).slice(26)}`)

/** A forge vector file (VECTORS_DIR: the contracts' copy here; test/vectors/ in the public repository). */
export const vectorsPath = (name: string) => new URL(name, VECTORS_DIR)
export const loadJson = <T>(u: URL): T => JSON.parse(readFileSync(u, 'utf8')) as T

/** A manifest over arbitrary addresses (unit tests). */
export function testManifest(over: Partial<Manifest> = {}): Manifest {
  return {
    schema: 'nexoura.manifest/1',
    chainId: 31337,
    stack: 'portfolio',
    contracts: {
      recipeRegistry: addr('registry'),
      portfolioEngine: addr('engine'),
      chainlinkOracle: addr('oracle'),
      portfolioImplementation: addr('implementation'),
    },
    adapters: [{ address: addr('adapter'), kind: 'uniswap-v3', quoter: addr('quoter') }],
    usdg: { address: addr('usdg'), symbol: 'tUSDG', decimals: 6 },
    quoterV2: addr('quoter'),
    multicall3: null,
    startBlock: 0,
    assets: [
      { address: addr('tsla'), symbol: 'tTSLA', decimals: 18, equity: true },
      { address: addr('nvda'), symbol: 'tNVDA', decimals: 18, equity: true },
      { address: addr('weth'), symbol: 'tWETH', decimals: 18, equity: false },
    ],
    issuedAt: '2026-11-06T00:00:00.000Z',
    ...over,
  }
}
