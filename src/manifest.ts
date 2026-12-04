// The bundled per-chain manifest, signed remote manifests and the on-chain cross-check.
import { getAddress, isAddressEqual, recoverMessageAddress, stringToHex, type Abi, type Address, type Hex } from 'viem'
import { readMany, type ReadCall } from './call.js'
import { NexouraSdkError } from './error-codes.js'
import { chainlinkOracleAbi, erc20Abi, portfolioEngineAbi, recipeRegistryAbi, uniswapV4AdapterAbi, v4QuoterAbi } from './generated/abis.js'
import { BUNDLED_MANIFESTS } from './generated/manifests.js'
import { manifestHash, validateManifest } from './manifest-core.js'
import type { Manifest, ReadClient } from './types.js'

export { canonicalManifestJson, manifestFromDeployment, manifestHash, MULTICALL3_BY_CHAIN, validateManifest } from './manifest-core.js'
export type { FromDeploymentOptions } from './manifest-core.js'

/**
 * Signers whose remote manifests are accepted. Empty until the owner provides a manifest key, so every remote
 * manifest is refused today; pass `pinnedSigners` explicitly to accept one.
 */
/** UniswapV4Adapter.kind(): bytes32("UNISWAP_V4"), lower-case hex */
const UNISWAP_V4_KIND = stringToHex('UNISWAP_V4', { size: 32 }).toLowerCase()

export const PINNED_MANIFEST_SIGNERS: readonly Address[] = Object.freeze([])

/** The chains with a bundled manifest in this build. */
export const bundledChainIds = (): number[] => Object.keys(BUNDLED_MANIFESTS).map(Number)

/** The bundled manifest of `chainId` (a fresh copy); NETWORK_NOT_CONFIGURED when this build has none. */
export function getManifest(chainId: number): Manifest {
  const m = BUNDLED_MANIFESTS[chainId]
  if (!m) throw new NexouraSdkError('NETWORK_NOT_CONFIGURED', `no portfolio stack is bundled for chain ${chainId}`, { chainId })
  return validateManifest(m)
}

/** Signs a manifest (EIP-191 personal_sign over keccak256 of its canonical JSON): owner tooling and tests. */
export async function signManifest(
  m: Manifest,
  signer: { address: Address; signMessage(a: { message: { raw: Hex } }): Promise<Hex> },
): Promise<Manifest> {
  const base = validateManifest({ ...m, signer: undefined, signature: undefined })
  const signature = await signer.signMessage({ message: { raw: manifestHash(base) } })
  return { ...base, signer: getAddress(signer.address), signature }
}

/**
 * Accepts a remote manifest only if it is well formed, for `chainId`, and signed by one of `pinnedSigners`
 * (default PINNED_MANIFEST_SIGNERS, empty: refused). MANIFEST_SIGNATURE_INVALID or MANIFEST_MISMATCH otherwise.
 */
export async function verifySignedManifest(json: unknown, o: { chainId: number; pinnedSigners?: readonly Address[] }): Promise<Manifest> {
  const pinned = o.pinnedSigners ?? PINNED_MANIFEST_SIGNERS
  if (!pinned.length) throw new NexouraSdkError('MANIFEST_SIGNATURE_INVALID', 'no pinned manifest signer: remote manifests are refused')
  const m = validateManifest(json)
  if (!m.signer || !m.signature) throw new NexouraSdkError('MANIFEST_SIGNATURE_INVALID', 'the manifest is not signed')
  let recovered: Address
  try {
    recovered = await recoverMessageAddress({ message: { raw: manifestHash(m) }, signature: m.signature })
  } catch {
    throw new NexouraSdkError('MANIFEST_SIGNATURE_INVALID', 'the manifest signature does not recover')
  }
  if (!isAddressEqual(recovered, m.signer)) throw new NexouraSdkError('MANIFEST_SIGNATURE_INVALID', 'the signature is not the stated signer\'s (altered manifest?)', { recovered })
  if (!pinned.some((p) => isAddressEqual(p, recovered))) throw new NexouraSdkError('MANIFEST_SIGNATURE_INVALID', 'the signer is not pinned', { signer: recovered })
  if (m.chainId !== o.chainId) throw new NexouraSdkError('MANIFEST_MISMATCH', `the manifest is for chain ${m.chainId}, not ${o.chainId}`, { binding: 'chainId' })
  return m
}

interface Binding {
  binding: string
  call: ReadCall
  ok: (v: unknown) => boolean
}

/**
 * Cross-checks every binding of `m` on chain (one block): eth_chainId; engine.registry/oracle/stable/implementation;
 * registry.engine/oracle/stable; oracle.factory (the registry); registry.isAdapter per adapter; USDG decimals.
 * MANIFEST_MISMATCH with details.bindings (all that failed) and details.binding (the first).
 */
export async function assertManifestOnChain(client: ReadClient, m: Manifest, o: { blockNumber?: bigint } = {}): Promise<void> {
  const chainId = await client.getChainId()
  if (chainId !== m.chainId) throw new NexouraSdkError('MANIFEST_MISMATCH', `the RPC is chain ${chainId}, the manifest ${m.chainId}`, { binding: 'chainId', bindings: ['chainId'] })
  const { recipeRegistry: registry, portfolioEngine: engine, chainlinkOracle: oracle, portfolioImplementation: impl } = m.contracts
  const eq = (a: Address) => (v: unknown) => typeof v === 'string' && isAddressEqual(v as Address, a)
  const call = (address: Address, abi: unknown, functionName: string, args: unknown[] = []): ReadCall => ({ address, abi: abi as Abi, functionName, args })
  const checks: Binding[] = [
    { binding: 'engine.registry', call: call(engine, portfolioEngineAbi, 'registry'), ok: eq(registry) },
    { binding: 'engine.oracle', call: call(engine, portfolioEngineAbi, 'oracle'), ok: eq(oracle) },
    { binding: 'engine.stable', call: call(engine, portfolioEngineAbi, 'stable'), ok: eq(m.usdg.address) },
    { binding: 'engine.implementation', call: call(engine, portfolioEngineAbi, 'implementation'), ok: eq(impl) },
    { binding: 'registry.engine', call: call(registry, recipeRegistryAbi, 'engine'), ok: eq(engine) },
    { binding: 'registry.oracle', call: call(registry, recipeRegistryAbi, 'oracle'), ok: eq(oracle) },
    { binding: 'registry.stable', call: call(registry, recipeRegistryAbi, 'stable'), ok: eq(m.usdg.address) },
    { binding: 'oracle.factory', call: call(oracle, chainlinkOracleAbi, 'factory'), ok: eq(registry) },
    { binding: 'usdg.decimals', call: call(m.usdg.address, erc20Abi, 'decimals'), ok: (v) => Number(v) === m.usdg.decimals },
    ...m.adapters.map((a) => ({ binding: `registry.isAdapter(${a.address})`, call: call(registry, recipeRegistryAbi, 'isAdapter', [a.address]), ok: (v: unknown) => v === true })),
    // a uniswap-v4 adapter (SDK 0.2.0): its kind, its PoolManager and the quoter's PoolManager
    ...m.adapters.flatMap((a): Binding[] =>
      a.kind !== 'uniswap-v4'
        ? []
        : [
            { binding: `adapter.kind(${a.address})`, call: call(a.address, uniswapV4AdapterAbi, 'kind'), ok: (v) => typeof v === 'string' && v.toLowerCase() === UNISWAP_V4_KIND },
            { binding: `adapter.poolManager(${a.address})`, call: call(a.address, uniswapV4AdapterAbi, 'poolManager'), ok: eq(a.poolManager) },
            { binding: `v4Quoter.poolManager(${a.quoter})`, call: call(a.quoter, v4QuoterAbi, 'poolManager'), ok: eq(a.poolManager) },
          ],
    ),
  ]
  let results: Awaited<ReturnType<typeof readMany>>
  try {
    results = await readMany(client, checks.map((c) => c.call), { blockNumber: o.blockNumber, multicall3: m.multicall3 })
  } catch (e) {
    if (m.multicall3 && e instanceof NexouraSdkError && e.code === 'UPSTREAM_RPC_UNAVAILABLE' && e.details?.multicall3)
      throw new NexouraSdkError('MANIFEST_MISMATCH', 'the manifest\'s Multicall3 does not answer', { binding: 'multicall3', bindings: ['multicall3'] })
    throw e
  }
  const failed = checks.filter((c, i) => {
    const r = results[i]
    return !r.ok || !c.ok(r.result)
  })
  if (failed.length) {
    const bindings = failed.map((f) => f.binding)
    throw new NexouraSdkError('MANIFEST_MISMATCH', `the chain does not match the manifest: ${bindings.join(', ')}`, { binding: bindings[0], bindings })
  }
}
