// verifyQuoteSignatures recovers every step's EIP-712 NexouraStep signature to the pinned signer,
// and changing any signed field (chainId, from, to, data, value, expiresAt, quoteId, index), the signer, the scheme or
// the step count fails it with QUOTE_SIGNATURE_INVALID. Throwaway keys only.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { EngineQuote } from '../src/api-types.js'
import { NexouraSdkError } from '../src/error-codes.js'
import { NEXOURA_STEP_TYPES, QUOTE_SIGNATURE_SCHEME, signQuoteSteps, stepTypedData, verifyQuoteSignatures } from '../src/quote-signature.js'
import { addr } from './helpers.js'

const signer = privateKeyToAccount(generatePrivateKey())
const other = privateKeyToAccount(generatePrivateKey())

function quote(): EngineQuote {
  const step = (index: number, to: `0x${string}`, data: `0x${string}`) => ({
    index,
    kind: (index === 0 ? 'approve' : 'transaction') as 'approve' | 'transaction',
    chainId: 31337,
    from: addr('user'),
    to,
    data,
    value: '0' as const,
    gas: '100000',
    gasFloor: null,
    description: 'x',
    decoded: { contract: 'USDG' as const, function: 'approve', args: {} },
  })
  return {
    quoteId: 'q_0123456789abcdef0123456789abcdef',
    chainId: 31337,
    from: addr('user'),
    action: 'mint',
    stack: 'engine',
    batch: null,
    blockNumber: '100',
    expiresAt: '1790000030',
    deadline: '1790000600',
    portfolio: addr('portfolio'),
    steps: [step(0, addr('usdg'), '0x095ea7b3' as const), step(1, addr('engine'), '0xdeadbeef' as const)],
    legs: [],
    fees: null,
    checks: { allowance: null, balance: null, simulation: 'ok', pendingChanges: [], assets: [], recipe: null },
    warnings: [],
    alternatives: [],
    rebalance: null,
  }
}

async function signed(): Promise<EngineQuote> {
  const q = quote()
  return { ...q, signature: { scheme: QUOTE_SIGNATURE_SCHEME, signer: signer.address, steps: await signQuoteSteps(q, signer) } }
}

const invalid = (e: unknown) => e instanceof NexouraSdkError && e.code === 'QUOTE_SIGNATURE_INVALID'

test('the type is NexouraStep(uint256 chainId,address from,address to,bytes32 dataHash,uint256 value,uint256 expiresAt,bytes32 quoteId,uint8 index)', () => {
  assert.equal(
    `NexouraStep(${NEXOURA_STEP_TYPES.NexouraStep.map((f) => `${f.type} ${f.name}`).join(',')})`,
    'NexouraStep(uint256 chainId,address from,address to,bytes32 dataHash,uint256 value,uint256 expiresAt,bytes32 quoteId,uint8 index)',
  )
  const td = stepTypedData(quote(), quote().steps[1])
  assert.deepEqual(td.domain, { name: 'Nexoura Engine Quote', version: '1', chainId: 31337 })
  assert.equal('verifyingContract' in td.domain, false)
})

test('every step signature recovers to the pinned signer', async () => {
  await verifyQuoteSignatures(await signed(), { pinnedSigner: signer.address })
})

test('changing any signed field, the signer, the scheme or the step count fails', async () => {
  const s = await signed()
  const cases: [string, (q: EngineQuote) => EngineQuote][] = [
    ['step chainId', (q) => ({ ...q, chainId: 46630, steps: q.steps.map((x) => ({ ...x, chainId: 46630 })) })],
    ['from', (q) => ({ ...q, steps: q.steps.map((x, i) => (i === 1 ? { ...x, from: addr('mallory') } : x)) })],
    ['to', (q) => ({ ...q, steps: q.steps.map((x, i) => (i === 1 ? { ...x, to: addr('mallory') } : x)) })],
    ['data', (q) => ({ ...q, steps: q.steps.map((x, i) => (i === 1 ? { ...x, data: '0xdeadbeee' } : x)) })],
    ['value', (q) => ({ ...q, steps: q.steps.map((x, i) => (i === 1 ? { ...x, value: '1' as '0' } : x)) })],
    ['expiresAt', (q) => ({ ...q, expiresAt: '1790000031' })],
    ['quoteId', (q) => ({ ...q, quoteId: 'q_0123456789abcdef0123456789abcdee' })],
    ['index (steps swapped)', (q) => ({ ...q, steps: [{ ...q.steps[1], index: 0 }, { ...q.steps[0], index: 1 }] })],
    ['a step dropped', (q) => ({ ...q, steps: q.steps.slice(1).map((x) => ({ ...x, index: 0 })), signature: { ...q.signature!, steps: q.signature!.steps.slice(1) } })],
    ['signature count', (q) => ({ ...q, signature: { ...q.signature!, steps: q.signature!.steps.slice(0, 1) } })],
    ['scheme', (q) => ({ ...q, signature: { ...q.signature!, scheme: 'eip712-nexoura-step/2' as typeof QUOTE_SIGNATURE_SCHEME } })],
    ['stated signer', (q) => ({ ...q, signature: { ...q.signature!, signer: other.address } })],
    ['step chain differs from quote', (q) => ({ ...q, chainId: 46630 })],
  ]
  for (const [name, f] of cases) await assert.rejects(verifyQuoteSignatures(f(s), { pinnedSigner: signer.address }), invalid, name)
  // signed by another key that claims to be the pinned signer
  const q = quote()
  const forged = { ...q, signature: { scheme: QUOTE_SIGNATURE_SCHEME, signer: signer.address, steps: await signQuoteSteps(q, other) } }
  await assert.rejects(verifyQuoteSignatures(forged, { pinnedSigner: signer.address }), invalid, 'another key')
  await assert.rejects(verifyQuoteSignatures(s, { pinnedSigner: other.address }), invalid, 'another pinned signer')
})

test('an unsigned quote, a malformed signature or no pinned signer fails', async () => {
  await assert.rejects(verifyQuoteSignatures(quote(), { pinnedSigner: signer.address }), invalid)
  const s = await signed()
  await assert.rejects(verifyQuoteSignatures({ ...s, signature: { ...s.signature!, steps: ['0x00', '0x01'] } }, { pinnedSigner: signer.address }), invalid)
  await assert.rejects(verifyQuoteSignatures(s, { pinnedSigner: '' as `0x${string}` }), invalid)
})
