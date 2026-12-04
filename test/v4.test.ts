// SDK 0.2.0, Uniswap v4 legs (feature uniswap-v4-adapter): the PathKey codec against the
// Solidity vectors, the manifest's uniswap-v4 adapter, quoteLegs dispatching v3 and v4 legs in one batch, and
// assertManifestOnChain's v4 bindings.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getAddress, keccak256, encodeAbiParameters, stringToHex, type Address, type Hex } from 'viem'
import { NexouraSdkError } from '../src/error-codes.js'
import { chainlinkOracleAbi, erc20Abi, portfolioEngineAbi, quoterV2Abi, recipeRegistryAbi, uniswapV4AdapterAbi, v4QuoterAbi } from '../src/generated/abis.js'
import { assertManifestOnChain, manifestFromDeployment, validateManifest } from '../src/manifest.js'
import { quoteLegs } from '../src/quote.js'
import type { Leg, Manifest } from '../src/types.js'
import { decodeV4Path, encodeV4Path, validateV4Path } from '../src/v4.js'
import { addr, loadJson, testManifest, vectorsPath } from './helpers.js'
import { Revert, stubClient } from './stub.js'

type PathCase = { name: string; tokenIn: Address; tokenOut: Address; exactOut: boolean; path: Hex; acceptable: boolean }
const vectors = loadJson<{ pathCases: PathCase[]; aaplRoute: { poolId: Hex; currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address; buyPath: Hex; sellPath: Hex } }>(vectorsPath('v4-policy.json'))

const accepts = (c: PathCase): boolean => {
  if (c.exactOut) return false
  try {
    validateV4Path(c.tokenIn, c.tokenOut, c.path)
    return true
  } catch (e) {
    assert.ok(e instanceof NexouraSdkError && e.code === 'ARGS_INVALID', c.name)
    return false
  }
}

test('the TS PathKey codec gives the Solidity verdict on every pathCases vector', () => {
  assert.equal(vectors.pathCases.length, 22)
  for (const c of vectors.pathCases) assert.equal(accepts(c), c.acceptable, c.name)
})

test('the AAPL route paths round-trip and hash to the 4663 pool id', () => {
  const r = vectors.aaplRoute
  const buy = decodeV4Path(r.buyPath)
  const sell = decodeV4Path(r.sellPath)
  assert.equal(buy.intermediateCurrency, getAddress(r.currency1))
  assert.equal(sell.intermediateCurrency, getAddress(r.currency0))
  assert.equal(encodeV4Path(buy).toLowerCase(), r.buyPath.toLowerCase())
  assert.equal(encodeV4Path(sell).toLowerCase(), r.sellPath.toLowerCase())
  assert.equal((r.buyPath.length - 2) / 2, 288)
  const id = keccak256(
    encodeAbiParameters(
      [{ type: 'address' }, { type: 'address' }, { type: 'uint24' }, { type: 'int24' }, { type: 'address' }],
      [r.currency0, r.currency1, buy.fee, buy.tickSpacing, buy.hooks],
    ),
  )
  assert.equal(id, r.poolId)
  // negative tickSpacing decodes as an int24 (and the policy refuses it)
  const neg = encodeV4Path({ intermediateCurrency: r.currency1, fee: 3000, tickSpacing: -60 })
  assert.equal(decodeV4Path(neg).tickSpacing, -60)
  assert.throws(() => validateV4Path(r.currency0, r.currency1, neg), (e: unknown) => e instanceof NexouraSdkError && e.code === 'ARGS_INVALID')
})

const v4adapter = { address: addr('v4-adapter'), kind: 'uniswap-v4' as const, quoter: addr('v4-quoter'), poolManager: addr('pool-manager') }

test('the manifest accepts a uniswap-v4 adapter with quoter and poolManager; quoterV2 stays the v3 quoter', () => {
  const m = validateManifest(testManifest({ adapters: [testManifest().adapters[0], v4adapter] }))
  assert.deepEqual(m.adapters[1], v4adapter)
  const bad = (over: Partial<Manifest>) => assert.throws(() => validateManifest(testManifest(over)), (e: unknown) => e instanceof NexouraSdkError && e.code === 'MANIFEST_INVALID')
  bad({ adapters: [v4adapter] }) // adapters[0] must be the v3 adapter
  bad({ adapters: [testManifest().adapters[0], { ...v4adapter, poolManager: 'x' as Address }] })
  bad({ adapters: [testManifest().adapters[0], { address: v4adapter.address, kind: 'uniswap-v4', quoter: v4adapter.quoter } as never] })
  bad({ adapters: [testManifest().adapters[0], { ...v4adapter, kind: 'uniswap-v5' } as never] })
  bad({ adapters: [testManifest().adapters[0], { ...v4adapter, address: testManifest().adapters[0].address }] })
  // from a deployments file with a v4 adapter (Deploy.s.sol writes uniswapV4Adapter, v4PoolManager, v4Quoter)
  const dep = {
    chainId: 31337,
    stack: 'portfolio',
    deployedAt: 1_790_000_000,
    contracts: { recipeRegistry: addr('registry'), chainlinkOracle: addr('oracle'), portfolioEngine: addr('engine'), portfolioImplementation: addr('implementation'), uniswapV3Adapter: addr('adapter'), uniswapV4Adapter: v4adapter.address },
    uniswap: { quoterV2: addr('quoter'), swapRouter02: addr('router'), v3Factory: addr('factory'), v4PoolManager: v4adapter.poolManager, v4Quoter: v4adapter.quoter },
    stable: { address: addr('usdg'), symbol: 'tUSDG', decimals: 6, key: 'tUSDG' },
    assets: { tTSLA: { address: addr('tsla'), symbol: 'tTSLA', decimals: 18, equity: true } },
  }
  const fromDep = manifestFromDeployment(dep)
  assert.deepEqual(fromDep.adapters, [{ address: addr('adapter'), kind: 'uniswap-v3', quoter: addr('quoter') }, v4adapter])
  assert.equal(fromDep.quoterV2, addr('quoter'))
  // without the v4 keys the manifest is the 0.1.0 one
  const { uniswapV4Adapter: _drop, ...v3only } = dep.contracts
  assert.equal(manifestFromDeployment({ ...dep, contracts: v3only }).adapters.length, 1)
})

test('quoteLegs quotes v3 legs on QuoterV2 and v4 legs on the V4Quoter quoteExactInput, in one batch', async () => {
  for (const mc of [undefined, addr('multicall3')]) {
    const m = testManifest({ multicall3: mc ?? null, adapters: [testManifest().adapters[0], v4adapter] })
    const chain = stubClient({ chainId: 31337, multicall: mc })
    chain.on(addr('quoter'), quoterV2Abi, 'quoteExactInput', ([, amountIn]) => [(amountIn as bigint) * 2n, [], [], 0n])
    const seen: unknown[] = []
    chain.on(addr('v4-quoter'), v4QuoterAbi, 'quoteExactInput', ([p]) => {
      const q = p as { exactCurrency: Address; path: readonly { intermediateCurrency: Address; fee: number; tickSpacing: number; hooks: Address; hookData: Hex }[]; exactAmount: bigint }
      seen.push(q)
      if (q.exactAmount === 13n) throw new Revert('0x')
      return [q.exactAmount * 3n, 90_000n]
    })
    const buyPath = encodeV4Path({ intermediateCurrency: addr('tsla'), fee: 3000, tickSpacing: 60 })
    const leg = (o: Partial<Leg>): Leg => ({ tokenIn: addr('usdg'), tokenOut: addr('tsla'), amountIn: 5n, fairOut: 10n, floorOut: 9n, adapter: v4adapter.address, path: buyPath, status: 'Ok', ...o })
    const r = await quoteLegs(chain, m, [
      leg({ adapter: addr('adapter'), path: '0xbeef' }), // v3
      leg({}), // v4
      leg({ amountIn: 13n }), // v4, the quoter reverts
      leg({ amountIn: 1n << 128n }), // over uint128
      leg({ path: '0xbeef' }), // not a PathKey path
      leg({ tokenOut: addr('nvda') }), // the PathKey currency is not tokenOut
    ])
    assert.deepEqual(r.map((x) => x.quoterOut), [10n, 15n, null, null, null, null])
    assert.deepEqual(r.map((x) => x.quoteError ?? null), [null, null, 'QUOTER_UNAVAILABLE', 'QUOTER_UNAVAILABLE', 'QUOTER_UNAVAILABLE', 'QUOTER_UNAVAILABLE'])
    assert.equal(seen.length, 2, 'only the quotable v4 legs reach the V4Quoter')
    const first = seen[0] as { exactCurrency: Address; path: readonly { intermediateCurrency: Address; fee: number; tickSpacing: number; hooks: Address; hookData: Hex }[]; exactAmount: bigint }
    assert.equal(getAddress(first.exactCurrency), addr('usdg'))
    assert.deepEqual(first.path, [{ intermediateCurrency: addr('tsla'), fee: 3000, tickSpacing: 60, hooks: '0x0000000000000000000000000000000000000000', hookData: '0x' }])
    assert.equal(first.exactAmount, 5n)
  }
})

/** a stub chain answering every binding of `m`, the v4 ones from `v4` */
function chainOf(m: Manifest, v4: { kind: Hex; pm: Address; qpm: Address }) {
  const s = stubClient({ chainId: m.chainId })
  const e = m.contracts.portfolioEngine
  const r = m.contracts.recipeRegistry
  s.on(e, portfolioEngineAbi, 'registry', () => r)
    .on(e, portfolioEngineAbi, 'oracle', () => m.contracts.chainlinkOracle)
    .on(e, portfolioEngineAbi, 'stable', () => m.usdg.address)
    .on(e, portfolioEngineAbi, 'implementation', () => m.contracts.portfolioImplementation)
    .on(r, recipeRegistryAbi, 'engine', () => e)
    .on(r, recipeRegistryAbi, 'oracle', () => m.contracts.chainlinkOracle)
    .on(r, recipeRegistryAbi, 'stable', () => m.usdg.address)
    .on(r, recipeRegistryAbi, 'isAdapter', () => true)
    .on(m.contracts.chainlinkOracle, chainlinkOracleAbi, 'factory', () => r)
    .on(m.usdg.address, erc20Abi, 'decimals', () => m.usdg.decimals)
    .on(v4adapter.address, uniswapV4AdapterAbi, 'kind', () => v4.kind)
    .on(v4adapter.address, uniswapV4AdapterAbi, 'poolManager', () => v4.pm)
    .on(v4adapter.quoter, v4QuoterAbi, 'poolManager', () => v4.qpm)
  return s
}

test('assertManifestOnChain refuses a v4 adapter whose kind(), poolManager() or quoter poolManager() differs', async () => {
  const m = testManifest({ adapters: [testManifest().adapters[0], v4adapter] })
  const kind = stringToHex('UNISWAP_V4', { size: 32 })
  const good = { kind, pm: v4adapter.poolManager, qpm: v4adapter.poolManager }
  await assertManifestOnChain(chainOf(m, good), m)
  const bindings = async (v: typeof good): Promise<string[]> => {
    try {
      await assertManifestOnChain(chainOf(m, v), m)
    } catch (e) {
      if (e instanceof NexouraSdkError && e.code === 'MANIFEST_MISMATCH') return e.details?.bindings as string[]
      throw e
    }
    return []
  }
  assert.deepEqual(await bindings({ ...good, kind: stringToHex('UNISWAP_V3', { size: 32 }) }), [`adapter.kind(${v4adapter.address})`])
  assert.deepEqual(await bindings({ ...good, pm: addr('other-pm') }), [`adapter.poolManager(${v4adapter.address})`])
  assert.deepEqual(await bindings({ ...good, qpm: addr('other-pm') }), [`v4Quoter.poolManager(${v4adapter.quoter})`])
  // a v3-only manifest makes no v4 call
  const v3 = testManifest()
  const c = chainOf(v3, good)
  await assertManifestOnChain(c, v3)
  assert.ok(!c.calls.some((x) => getAddress(x.to) === v4adapter.address || getAddress(x.to) === v4adapter.quoter))
})
