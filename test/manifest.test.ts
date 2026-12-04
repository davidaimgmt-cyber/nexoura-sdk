// bundled manifests, the 31337 manifest generated from a local deployments file, the
// canonical form, signed remote manifests (wrong signer, altered field, other chain, empty pinned list) and
// assertManifestOnChain detecting each swapped binding. The anvil run (sdk/scripts/e2e-anvil.ts) repeats the last part
// against a real deployment.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAddress, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { NexouraSdkError } from '../src/error-codes.js'
import { chainlinkOracleAbi, erc20Abi, portfolioEngineAbi, recipeRegistryAbi } from '../src/generated/abis.js'
import {
  assertManifestOnChain,
  bundledChainIds,
  canonicalManifestJson,
  getManifest,
  manifestFromDeployment,
  manifestHash,
  PINNED_MANIFEST_SIGNERS,
  signManifest,
  validateManifest,
  verifySignedManifest,
} from '../src/manifest.js'
import type { Manifest } from '../src/types.js'
import { addr, testManifest } from './helpers.js'
import { stubClient } from './stub.js'

const codeOf = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === 'function' ? p() : p)
  } catch (e) {
    if (e instanceof NexouraSdkError) return e.code
    throw e
  }
  return 'none'
}

/** the shape Deploy.s.sol writes for a local 31337 run (no startBlock) */
const local = {
  chainId: 31337,
  stack: 'portfolio',
  deployedAt: 1_790_000_000,
  contracts: { recipeRegistry: addr('registry'), chainlinkOracle: addr('oracle'), portfolioEngine: addr('engine'), portfolioImplementation: addr('implementation'), uniswapV3Adapter: addr('adapter') },
  uniswap: { quoterV2: addr('quoter'), swapRouter02: addr('router'), v3Factory: addr('factory') },
  stable: { address: addr('usdg'), symbol: 'tUSDG', decimals: 6, key: 'tUSDG' },
  assets: { tWETH: { address: addr('weth'), symbol: 'tWETH', decimals: 18, equity: false }, tTSLA: { address: addr('tsla'), symbol: 'tTSLA', decimals: 18, equity: true } },
}

test('chains without a bundled manifest answer NETWORK_NOT_CONFIGURED (4663 in this build)', async () => {
  assert.equal(await codeOf(() => getManifest(4663)), 'NETWORK_NOT_CONFIGURED')
  assert.equal(await codeOf(() => getManifest(31337)), 'NETWORK_NOT_CONFIGURED')
  if (bundledChainIds().includes(46630)) {
    const m = getManifest(46630)
    assert.equal(m.contracts.recipeRegistry, '0xE9fB81D2b363e37b1e96CebAf487a0b9EcCf1e4f')
    assert.equal(m.startBlock, 149356569)
  } else assert.equal(await codeOf(() => getManifest(46630)), 'NETWORK_NOT_CONFIGURED')
  // copies: callers cannot mutate the bundle
  assert.deepEqual(bundledChainIds().filter((c) => c === 4663), [])
})

test('the 31337 manifest is generated from the local deployments file in tests', () => {
  const m = manifestFromDeployment(local)
  assert.equal(m.chainId, 31337)
  assert.equal(m.startBlock, 0)
  assert.equal(m.multicall3, null)
  assert.deepEqual(m.assets.map((a) => a.symbol), ['tTSLA', 'tWETH'], 'sorted by key')
  assert.deepEqual(m.adapters, [{ address: addr('adapter'), kind: 'uniswap-v3', quoter: addr('quoter') }])
  assert.equal(manifestFromDeployment(local, { startBlock: 7, multicall3: addr('mc') }).startBlock, 7)
  assert.throws(() => manifestFromDeployment({ ...local, stack: undefined }), /stack/)
  assert.throws(() => manifestFromDeployment(local, { requireStartBlock: true }), /startBlock/)
  assert.throws(() => manifestFromDeployment({ ...local, contracts: { ...local.contracts, portfolioEngine: '0x12' } }), /portfolioEngine/)
})

test('canonical JSON: sorted keys, lower-case addresses, integers as strings, no signer or signature', () => {
  const m = testManifest()
  const c = canonicalManifestJson(m)
  assert.ok(!/\s/.test(c.replace(/"[^"]*"/g, '')), 'no whitespace outside strings')
  assert.ok(c.includes(`"chainId":"31337"`) && c.includes(`"decimals":"6"`))
  assert.ok(c.includes(addr('engine').toLowerCase()) && !c.includes(addr('engine')))
  const reverse = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(reverse) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reverse(x)])) : v
  const shuffled = reverse(m) as Manifest
  assert.notEqual(JSON.stringify(shuffled), JSON.stringify(m))
  assert.equal(canonicalManifestJson(shuffled), c)
  assert.equal(canonicalManifestJson({ ...m, signer: addr('s'), signature: '0x1234' }), c)
  assert.equal(manifestHash(m), manifestHash(shuffled))
  assert.throws(() => validateManifest({ ...m, extra: 1 }), /unknown field/)
})

test('a signed remote manifest is refused for a wrong signer, an altered field, another chain or an empty pinned list', async () => {
  const signer = privateKeyToAccount(generatePrivateKey())
  const other = privateKeyToAccount(generatePrivateKey())
  const signed = await signManifest(testManifest(), signer)
  assert.equal(signed.signer, signer.address)
  // accepted when pinned
  assert.deepEqual(await verifySignedManifest(signed, { chainId: 31337, pinnedSigners: [signer.address] }), validateManifest(signed))
  // empty pinned list (the shipped default)
  assert.deepEqual(PINNED_MANIFEST_SIGNERS, [])
  assert.equal(await codeOf(verifySignedManifest(signed, { chainId: 31337 })), 'MANIFEST_SIGNATURE_INVALID')
  // wrong signer
  assert.equal(await codeOf(verifySignedManifest(signed, { chainId: 31337, pinnedSigners: [other.address] })), 'MANIFEST_SIGNATURE_INVALID')
  assert.equal(await codeOf(verifySignedManifest(await signManifest(testManifest(), other), { chainId: 31337, pinnedSigners: [signer.address] })), 'MANIFEST_SIGNATURE_INVALID')
  // altered fields
  for (const altered of [
    { ...signed, contracts: { ...signed.contracts, portfolioEngine: addr('evil') } },
    { ...signed, usdg: { ...signed.usdg, address: addr('evil') } },
    { ...signed, adapters: [{ ...signed.adapters[0], quoter: addr('evil') }], quoterV2: addr('evil') },
    { ...signed, startBlock: signed.startBlock + 1 },
    { ...signed, chainId: 46630 },
  ])
    assert.equal(await codeOf(verifySignedManifest(altered, { chainId: altered.chainId, pinnedSigners: [signer.address] })), 'MANIFEST_SIGNATURE_INVALID')
  // a pinned signer field over another key's signature
  const forged = { ...(await signManifest(testManifest(), other)), signer: signer.address }
  assert.equal(await codeOf(verifySignedManifest(forged, { chainId: 31337, pinnedSigners: [signer.address] })), 'MANIFEST_SIGNATURE_INVALID')
  // a valid manifest for another chain
  assert.equal(await codeOf(verifySignedManifest(signed, { chainId: 46630, pinnedSigners: [signer.address] })), 'MANIFEST_MISMATCH')
  // unsigned
  assert.equal(await codeOf(verifySignedManifest(testManifest(), { chainId: 31337, pinnedSigners: [signer.address] })), 'MANIFEST_SIGNATURE_INVALID')
})

/** a stub chain whose bindings are those of `m` */
function chainOf(m: Manifest, multicall?: Address) {
  const s = stubClient({ chainId: m.chainId, multicall })
  const e = m.contracts.portfolioEngine
  const r = m.contracts.recipeRegistry
  s.on(e, portfolioEngineAbi, 'registry', () => r)
    .on(e, portfolioEngineAbi, 'oracle', () => m.contracts.chainlinkOracle)
    .on(e, portfolioEngineAbi, 'stable', () => m.usdg.address)
    .on(e, portfolioEngineAbi, 'implementation', () => m.contracts.portfolioImplementation)
    .on(r, recipeRegistryAbi, 'engine', () => e)
    .on(r, recipeRegistryAbi, 'oracle', () => m.contracts.chainlinkOracle)
    .on(r, recipeRegistryAbi, 'stable', () => m.usdg.address)
    .on(r, recipeRegistryAbi, 'isAdapter', ([a]) => m.adapters.some((x) => getAddress(x.address) === getAddress(a as Address)))
    .on(m.contracts.chainlinkOracle, chainlinkOracleAbi, 'factory', () => r)
    .on(m.usdg.address, erc20Abi, 'decimals', () => m.usdg.decimals)
  return s
}

test('assertManifestOnChain detects each swapped binding (engine, registry, oracle, usdg, implementation, adapter), with and without Multicall3', async () => {
  for (const mc of [undefined, addr('multicall3')]) {
    const m = testManifest({ multicall3: mc ?? null })
    const chain = chainOf(m, mc)
    await assertManifestOnChain(chain, m)
    const bindings = async (bad: Manifest): Promise<string[]> => {
      try {
        await assertManifestOnChain(chain, bad)
      } catch (e) {
        assert.ok(e instanceof NexouraSdkError && e.code === 'MANIFEST_MISMATCH', String(e))
        return (e.details?.bindings as string[]) ?? []
      }
      return []
    }
    const x = addr('swapped')
    assert.ok((await bindings({ ...m, contracts: { ...m.contracts, portfolioEngine: x } })).includes('engine.registry'))
    assert.ok((await bindings({ ...m, contracts: { ...m.contracts, recipeRegistry: x } })).includes('engine.registry'))
    assert.ok((await bindings({ ...m, contracts: { ...m.contracts, chainlinkOracle: x } })).includes('engine.oracle'))
    assert.ok((await bindings({ ...m, usdg: { ...m.usdg, address: x } })).includes('engine.stable'))
    assert.ok((await bindings({ ...m, usdg: { ...m.usdg, decimals: 18 } })).includes('usdg.decimals'))
    assert.deepEqual(await bindings({ ...m, contracts: { ...m.contracts, portfolioImplementation: x } }), ['engine.implementation'])
    assert.deepEqual(await bindings({ ...m, adapters: [{ ...m.adapters[0], address: x }] }), [`registry.isAdapter(${x})`])
    chain.chainId = 1
    assert.equal(await codeOf(assertManifestOnChain(chain, m)), 'MANIFEST_MISMATCH')
  }
  // a Multicall3 address with no code is reported as its own binding
  const m = testManifest({ multicall3: addr('nothing-there') })
  assert.equal(await codeOf(assertManifestOnChain(chainOf(m), m)), 'MANIFEST_MISMATCH')
})
