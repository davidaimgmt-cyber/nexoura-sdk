// The UniswapV4Adapter path codec (SDK 0.2.0; UniswapV4Adapter.sol _decode, validatePath).
// A v4 leg's path is abi.encode(PathKey[]) with exactly one PathKey and empty hookData: 288 bytes, nine words
// [0x20][1][0x20][currency][fee][tickSpacing][hooks][0xa0][0]. decodeV4Path accepts only that canonical form (the same
// bytes the adapter accepts) and encodeV4Path produces it; both are checked against the forge vectors (v4-policy.json).
import { encodeAbiParameters, getAddress, type Address, type Hex } from 'viem'
import { NexouraSdkError } from './error-codes.js'

/** v4-periphery PathKey: the next currency, the pool's fee, tickSpacing and hooks, and the hook data. */
export interface PathKey {
  intermediateCurrency: Address
  fee: number
  tickSpacing: number
  hooks: Address
  hookData: Hex
}

export const V4_PATH_LENGTH = 288
const DYNAMIC_FEE_FLAG = 0x800000
const MAX_LP_FEE = 1_000_000
const MAX_TICK_SPACING = 32767
const HOOK_RETURNS_DELTA_MASK = (1n << 3n) | (1n << 2n)
const ZERO: Address = '0x0000000000000000000000000000000000000000'

export const pathKeyAbi = [
  {
    type: 'tuple[]',
    components: [
      { name: 'intermediateCurrency', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'tickSpacing', type: 'int24' },
      { name: 'hooks', type: 'address' },
      { name: 'hookData', type: 'bytes' },
    ],
  },
] as const

const invalid = (why: string): never => {
  throw new NexouraSdkError('ARGS_INVALID', `v4 path: ${why}`)
}

/** The canonical one-hop path towards `tokenOut` (empty hookData). */
export function encodeV4Path(k: { intermediateCurrency: Address; fee: number; tickSpacing: number; hooks?: Address }): Hex {
  return encodeAbiParameters(pathKeyAbi, [[{ intermediateCurrency: k.intermediateCurrency, fee: k.fee, tickSpacing: k.tickSpacing, hooks: k.hooks ?? ZERO, hookData: '0x' }]])
}

/**
 * The one PathKey of a canonical v4 path, or ARGS_INVALID for anything the adapter's _decode refuses (another length,
 * offsets or count, dirty high bits, a tickSpacing that is not a sign-extended int24, hookData).
 */
export function decodeV4Path(path: Hex): PathKey {
  if (!/^0x[0-9a-fA-F]*$/.test(path) || path.length !== 2 + V4_PATH_LENGTH * 2) invalid('not 288 bytes')
  const w = Array.from({ length: 9 }, (_, i) => BigInt(`0x${path.slice(2 + i * 64, 2 + (i + 1) * 64)}`))
  if (w[0] !== 0x20n || w[1] !== 1n || w[2] !== 0x20n || w[7] !== 0xa0n || w[8] !== 0n) invalid('not one canonical PathKey')
  if (w[3] >> 160n !== 0n || w[4] >> 24n !== 0n || w[6] >> 160n !== 0n) invalid('dirty high bits')
  const ts = w[5] >= 1n << 255n ? w[5] - (1n << 256n) : w[5]
  if (ts < -(1n << 23n) || ts > (1n << 23n) - 1n) invalid('tickSpacing is not an int24')
  const hex = (x: bigint) => getAddress(`0x${x.toString(16).padStart(40, '0')}`)
  return { intermediateCurrency: hex(w[3]), fee: Number(w[4]), tickSpacing: Number(ts), hooks: hex(w[6]), hookData: '0x' }
}

/**
 * The adapter's v1 policy (validatePath): exact input, two distinct non-zero tokens, the PathKey's currency is
 * tokenOut, a static fee <= 100 %, tickSpacing 1..32767, no hook. Returns the PathKey or throws ARGS_INVALID.
 */
export function validateV4Path(tokenIn: Address, tokenOut: Address, path: Hex): PathKey {
  const t0 = tokenIn.toLowerCase()
  const t1 = tokenOut.toLowerCase()
  if (t0 === t1 || t0 === ZERO || t1 === ZERO) invalid('tokens')
  const k = decodeV4Path(path)
  if (k.intermediateCurrency.toLowerCase() !== t1) invalid('the PathKey currency is not tokenOut')
  if (k.fee === DYNAMIC_FEE_FLAG || k.fee > MAX_LP_FEE) invalid('fee')
  if (k.tickSpacing < 1 || k.tickSpacing > MAX_TICK_SPACING) invalid('tickSpacing')
  if ((BigInt(k.hooks) & HOOK_RETURNS_DELTA_MASK) !== 0n || k.hooks !== ZERO) invalid('hooks')
  return k
}
