// eth_call plumbing over the minimal ReadClient: one typed read, and many reads batched through Multicall3
// (aggregate3 at the manifest's explicit address, never a chain config default) or as parallel eth_calls. Both paths
// return the same results.
import { decodeFunctionResult, encodeFunctionData, getAddress, type Abi, type Address, type Hex } from 'viem'
import { NexouraSdkError } from './error-codes.js'
import { decodeError, revertDataOf } from './errors.js'
import type { ReadClient } from './types.js'

export const multicall3Abi = [
  {
    type: 'function',
    name: 'aggregate3',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'calls',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'allowFailure', type: 'bool' },
          { name: 'callData', type: 'bytes' },
        ],
      },
    ],
    outputs: [
      {
        name: 'returnData',
        type: 'tuple[]',
        components: [
          { name: 'success', type: 'bool' },
          { name: 'returnData', type: 'bytes' },
        ],
      },
    ],
  },
] as const

export interface ReadCall {
  address: Address
  abi: Abi
  functionName: string
  args?: readonly unknown[]
}

export type ReadResult<T = unknown> = { ok: true; result: T } | { ok: false; data: Hex | null; error?: unknown }

export interface CallOpts {
  blockNumber?: bigint
  gas?: bigint
}

/** A transport failure (no revert data) as UPSTREAM_RPC_UNAVAILABLE; a revert is returned as data. */
async function rawCall(client: ReadClient, to: Address, data: Hex, o: CallOpts): Promise<{ ok: true; data: Hex } | { ok: false; data: Hex | null; error: unknown }> {
  try {
    const r = await client.call({ to, data, ...(o.blockNumber !== undefined ? { blockNumber: o.blockNumber } : {}), ...(o.gas !== undefined ? { gas: o.gas } : {}) })
    return { ok: true, data: (r.data ?? '0x') as Hex }
  } catch (e) {
    const rd = revertDataOf(e)
    if (rd) return { ok: false, data: rd, error: e }
    // a revert without data (require(false), out of gas) still comes back as a call exception on most clients
    const msg = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? '')
    if (/revert|execution reverted|out of gas/i.test(msg)) return { ok: false, data: null, error: e }
    throw new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', 'the RPC call failed', { to }, { cause: e })
  }
}

function decode(c: ReadCall, data: Hex): ReadResult {
  try {
    return { ok: true, result: decodeFunctionResult({ abi: c.abi, functionName: c.functionName, data } as Parameters<typeof decodeFunctionResult>[0]) }
  } catch (error) {
    return { ok: false, data, error }
  }
}

/** One read; a revert or undecodable answer is returned, not thrown. */
export async function tryRead<T = unknown>(client: ReadClient, c: ReadCall, o: CallOpts = {}): Promise<ReadResult<T>> {
  const data = encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args ?? [] } as Parameters<typeof encodeFunctionData>[0])
  const r = await rawCall(client, getAddress(c.address), data, o)
  return (r.ok ? decode(c, r.data) : { ok: false, data: r.data, error: r.error }) as ReadResult<T>
}

/** One read that must succeed: a revert throws a NexouraSdkError with the decoded code. */
export async function read<T = unknown>(client: ReadClient, c: ReadCall, o: CallOpts = {}): Promise<T> {
  const r = await tryRead<T>(client, c, o)
  if (r.ok) return r.result
  const d = decodeError(r.data)
  throw new NexouraSdkError(d.code, `${c.functionName} on ${c.address} reverted${d.name ? ` ${d.name}` : ''}`, {
    ...d.details,
    to: c.address,
    function: c.functionName,
    ...(r.data ? { data: r.data } : {}),
  })
}

/**
 * Many reads at one block. With `multicall3` set, one aggregate3 eth_call (allowFailure on every call); otherwise
 * parallel eth_calls. Results are in call order and identical either way.
 */
export async function readMany(client: ReadClient, calls: readonly ReadCall[], o: CallOpts & { multicall3?: Address | null } = {}): Promise<ReadResult[]> {
  if (!calls.length) return []
  if (!o.multicall3) return Promise.all(calls.map((c) => tryRead(client, c, o)))
  const encoded = calls.map((c) => ({
    target: getAddress(c.address),
    allowFailure: true,
    callData: encodeFunctionData({ abi: c.abi, functionName: c.functionName, args: c.args ?? [] } as Parameters<typeof encodeFunctionData>[0]),
  }))
  const data = encodeFunctionData({ abi: multicall3Abi, functionName: 'aggregate3', args: [encoded] })
  const r = await rawCall(client, getAddress(o.multicall3), data, o)
  if (!r.ok) throw new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', 'Multicall3 aggregate3 reverted', { multicall3: o.multicall3 })
  let out: readonly { success: boolean; returnData: Hex }[]
  try {
    out = decodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', data: r.data })
  } catch {
    // no code at the address (0x) or a non-Multicall3 contract
    throw new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', 'Multicall3 answered malformed data', { multicall3: o.multicall3 })
  }
  if (out.length !== calls.length) throw new NexouraSdkError('UPSTREAM_RPC_UNAVAILABLE', 'Multicall3 answered the wrong number of results', { multicall3: o.multicall3 })
  return out.map((x, i) => (x.success ? decode(calls[i], x.returnData) : { ok: false as const, data: x.returnData === '0x' ? null : x.returnData }))
}

