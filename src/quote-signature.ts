// Response signing of partner-engine quotes (feature B2): a second layer only. The SDK's own verification
// (verifySteps with your intent, your RPC and the bundled manifest) stays the trust root; a valid signature
// proves only that the pinned signer's server produced these bytes.
//   domain   { name: "Nexoura Engine Quote", version: "1", chainId }   (no verifyingContract)
//   type     NexouraStep(uint256 chainId,address from,address to,bytes32 dataHash,uint256 value,uint256 expiresAt,
//                        bytes32 quoteId,uint8 index)
// dataHash = keccak256(step.data); quoteId = keccak256 of the quote id's UTF-8 bytes; one signature per step.
import { getAddress, isAddress, isAddressEqual, keccak256, recoverTypedDataAddress, stringToBytes, type Address, type Hex } from 'viem'
import type { EngineQuote, EngineStep } from './api-types.js'
import { NexouraSdkError } from './error-codes.js'

export const QUOTE_SIGNATURE_SCHEME = 'eip712-nexoura-step/1' as const

export const NEXOURA_STEP_TYPES = {
  NexouraStep: [
    { name: 'chainId', type: 'uint256' },
    { name: 'from', type: 'address' },
    { name: 'to', type: 'address' },
    { name: 'dataHash', type: 'bytes32' },
    { name: 'value', type: 'uint256' },
    { name: 'expiresAt', type: 'uint256' },
    { name: 'quoteId', type: 'bytes32' },
    { name: 'index', type: 'uint8' },
  ],
} as const

export const quoteSignatureDomain = (chainId: number) => ({ name: 'Nexoura Engine Quote', version: '1', chainId }) as const

type SignedStep = Pick<EngineStep, 'index' | 'chainId' | 'from' | 'to' | 'data' | 'value'>

/** The EIP-712 typed data of one step of a quote (what the server signs and verifyQuoteSignatures recovers). */
export function stepTypedData(q: Pick<EngineQuote, 'quoteId' | 'expiresAt'>, step: SignedStep) {
  return {
    domain: quoteSignatureDomain(step.chainId),
    types: NEXOURA_STEP_TYPES,
    primaryType: 'NexouraStep' as const,
    message: {
      chainId: BigInt(step.chainId),
      from: getAddress(step.from),
      to: getAddress(step.to),
      dataHash: keccak256(step.data),
      value: BigInt(step.value),
      expiresAt: BigInt(q.expiresAt),
      quoteId: keccak256(stringToBytes(q.quoteId)),
      index: step.index,
    },
  }
}

const bad = (message: string, details?: Record<string, unknown>): never => {
  throw new NexouraSdkError('QUOTE_SIGNATURE_INVALID', message, details)
}

/**
 * Checks that every step of `q` is signed by `pinnedSigner` (an address you pinned from a trusted channel, never the
 * one in the response). Throws QUOTE_SIGNATURE_INVALID when the quote is unsigned, uses another scheme or signer, has
 * a step or signature count mismatch, a step for another chain, or any signed field changed. Run verifySteps as well:
 * a signature does not make a transaction safe.
 */
export async function verifyQuoteSignatures(q: EngineQuote, o: { pinnedSigner: Address }): Promise<void> {
  if (typeof o?.pinnedSigner !== 'string' || !isAddress(o.pinnedSigner, { strict: false })) bad('no pinned quote signer given')
  const sig = q.signature
  if (!sig) return bad('the quote is not signed')
  if (sig.scheme !== QUOTE_SIGNATURE_SCHEME) bad(`unknown signature scheme ${String(sig.scheme)}`)
  if (typeof sig.signer !== 'string' || !isAddress(sig.signer, { strict: false }) || !isAddressEqual(sig.signer, o.pinnedSigner))
    bad('the quote is signed by another signer than the pinned one', { signer: sig.signer })
  if (!Array.isArray(sig.steps) || !Array.isArray(q.steps) || sig.steps.length !== q.steps.length || q.steps.length === 0)
    bad('one signature per step is required', { steps: q.steps?.length ?? null, signatures: sig.steps?.length ?? null })
  for (const [i, step] of q.steps.entries()) {
    if (step.index !== i) bad(`step ${i} has index ${step.index}`, { index: i })
    if (step.chainId !== q.chainId) bad(`step ${i} is for chain ${step.chainId}, the quote for ${q.chainId}`, { index: i })
    let recovered: Address
    try {
      recovered = await recoverTypedDataAddress({ ...stepTypedData(q, step), signature: sig.steps[i] })
    } catch {
      return bad(`step ${i}: the signature does not recover`, { index: i })
    }
    if (!isAddressEqual(recovered, o.pinnedSigner)) bad(`step ${i}: a signed field differs (or another key signed it)`, { index: i, recovered })
  }
}

/** The step signatures as the server computes them (server and test tooling; the signer holds the key). */
export async function signQuoteSteps(
  q: Pick<EngineQuote, 'quoteId' | 'expiresAt'> & { steps: readonly SignedStep[] },
  signer: { signTypedData(td: ReturnType<typeof stepTypedData>): Promise<Hex> },
): Promise<Hex[]> {
  const out: Hex[] = []
  for (const step of q.steps) out.push(await signer.signTypedData(stepTypedData(q, step)))
  return out
}
