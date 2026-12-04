// A stub ReadClient that answers eth_call from typed handlers (by address and selector), with an optional fake
// Multicall3 that dispatches aggregate3 to the same handlers.
import {
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  toFunctionSelector,
  type Abi,
  type AbiFunction,
  type Address,
  type Hex,
} from 'viem'
import { multicall3Abi } from '../src/call.js'
import type { ReadClient } from '../src/types.js'

export class Revert extends Error {
  constructor(readonly data: Hex) {
    super('execution reverted')
  }
}

type Handler = (args: readonly unknown[], o: { blockNumber?: bigint; gas?: bigint }) => unknown

export interface Stub extends ReadClient {
  on(address: Address, abi: Abi | readonly unknown[], fn: string, h: Handler): Stub
  revertWith(address: Address, abi: Abi | readonly unknown[], fn: string, errorAbi: Abi | readonly unknown[], error: string, args?: readonly unknown[]): Stub
  calls: { to: Address; selector: Hex; blockNumber?: bigint; gas?: bigint }[]
  chainId: number
  block: bigint
  multicall?: Address
}

const key = (a: Address, sel: Hex) => `${a.toLowerCase()}:${sel.toLowerCase()}`

export function stubClient(o: { chainId: number; block?: bigint; multicall?: Address }): Stub {
  const handlers = new Map<string, { fn: AbiFunction; h: Handler }>()
  const answer = (to: Address, data: Hex, opts: { blockNumber?: bigint; gas?: bigint }): Hex => {
    const sel = data.slice(0, 10) as Hex
    const hit = handlers.get(key(to, sel))
    if (!hit) throw new Revert('0x')
    const { args } = decodeFunctionData({ abi: [hit.fn], data }) as { args?: readonly unknown[] }
    const result = hit.h(args ?? [], opts)
    const outs = hit.fn.outputs
    return encodeFunctionResult({ abi: [hit.fn], functionName: hit.fn.name, result: (outs.length === 1 ? result : result) as never } as never)
  }
  const stub: Stub = {
    chainId: o.chainId,
    block: o.block ?? 100n,
    multicall: o.multicall,
    calls: [],
    async getChainId() {
      return stub.chainId
    },
    async getBlockNumber() {
      return stub.block
    },
    async call({ to, data, blockNumber, gas }) {
      stub.calls.push({ to: getAddress(to), selector: data.slice(0, 10) as Hex, blockNumber, gas })
      if (stub.multicall && getAddress(to) === getAddress(stub.multicall)) {
        const { args } = decodeFunctionData({ abi: multicall3Abi, data })
        const calls = args[0] as readonly { target: Address; allowFailure: boolean; callData: Hex }[]
        const res = calls.map((c) => {
          try {
            return { success: true, returnData: answer(c.target, c.callData, { blockNumber, gas }) }
          } catch (e) {
            if (e instanceof Revert) return { success: false, returnData: e.data }
            throw e
          }
        })
        return { data: encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result: res }) }
      }
      return { data: answer(to, data, { blockNumber, gas }) }
    },
    on(address, abi, fn, h) {
      const f = (abi as Abi).filter((x): x is AbiFunction => x.type === 'function' && x.name === fn)
      if (f.length !== 1) throw new Error(`stub: ${fn} is ambiguous or missing`)
      handlers.set(key(address, toFunctionSelector(f[0])), { fn: f[0], h })
      return stub
    },
    revertWith(address, abi, fn, errorAbi, error, args = []) {
      return stub.on(address, abi, fn, () => {
        throw new Revert(encodeErrorResult({ abi: errorAbi as Abi, errorName: error, args } as never))
      })
    },
  }
  return stub
}
