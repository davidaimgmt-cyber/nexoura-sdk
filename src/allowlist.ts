// The selector allowlist: the only functions the SDK builds or accepts.
// test/allowlist.test.ts pins it against the contracts' ABI surface test (roles anyone, creator, pOwner) and their
// ABIs.
import type { Abi, AbiFunction, Hex } from 'viem'
import { erc20Abi, portfolioAbi, portfolioEngineAbi, recipeRegistryAbi } from './generated/abis.js'
import type { Action } from './types.js'

/** Which manifest contract (or canonical portfolio) a selector must be sent to. */
export type Target = 'usdg' | 'engine' | 'registry' | 'portfolio'

export interface AllowedFunction {
  readonly action: Action
  readonly target: Target
  readonly signature: string
  readonly selector: Hex
  readonly abi: AbiFunction
}

function fn(abi: Abi, name: string): AbiFunction {
  const hits = abi.filter((x): x is AbiFunction => x.type === 'function' && x.name === name)
  if (hits.length !== 1) throw new Error(`allowlist: expected one ${name}, found ${hits.length}`)
  return hits[0]
}

const entry = (action: Action, target: Target, signature: string, selector: Hex, abi: Abi): AllowedFunction => ({
  action,
  target,
  signature,
  selector,
  abi: fn(abi, action),
})

export const ALLOWLIST: readonly AllowedFunction[] = Object.freeze([
  entry('approve', 'usdg', 'approve(address,uint256)', '0x095ea7b3', erc20Abi as Abi),
  entry('createPortfolio', 'engine', 'createPortfolio(uint256,bytes32)', '0xbc32a088', portfolioEngineAbi as Abi),
  entry(
    'createPortfolioAndMint',
    'engine',
    'createPortfolioAndMint(uint256,bytes32,uint256,uint256[],uint256)',
    '0xe3229605',
    portfolioEngineAbi as Abi,
  ),
  entry('mint', 'engine', 'mint(address,uint256,uint256[],uint256)', '0xb8eeb0d5', portfolioEngineAbi as Abi),
  entry('redeem', 'portfolio', 'redeem(uint256[],uint256)', '0x96d9b740', portfolioAbi as Abi),
  entry('withdraw', 'portfolio', 'withdraw(address,uint256)', '0xf3fef3a3', portfolioAbi as Abi),
  entry('withdrawBatch', 'portfolio', 'withdrawBatch(address[])', '0xdceb0f66', portfolioAbi as Abi),
  entry(
    'rebalance',
    'portfolio',
    'rebalance(uint256,(address,uint256,uint256)[],(address,uint256,uint256)[],uint256)',
    '0x3b035679',
    portfolioAbi as Abi,
  ),
  entry('createRecipe', 'registry', 'createRecipe(string,string,address[],uint16[],bool)', '0x35223751', recipeRegistryAbi as Abi),
  entry('publishVersion', 'registry', 'publishVersion(uint256,address[],uint16[])', '0x621535d4', recipeRegistryAbi as Abi),
  entry('setVisibility', 'registry', 'setVisibility(uint256,bool)', '0xe3f54d2d', recipeRegistryAbi as Abi),
])

const BY_SELECTOR = new Map(ALLOWLIST.map((e) => [e.selector, e]))
const BY_ACTION = new Map(ALLOWLIST.map((e) => [e.action, e]))

/** The allowlisted function for a 4-byte selector (lower-case hex), or undefined. */
export const allowedBySelector = (selector: Hex): AllowedFunction | undefined => BY_SELECTOR.get(selector.toLowerCase() as Hex)

export const allowedByAction = (action: Action): AllowedFunction => {
  const e = BY_ACTION.get(action)
  if (!e) throw new Error(`allowlist: no action ${action}`)
  return e
}

/** The subset ABI used to decode transactions to a target. */
export const allowlistAbi = (target: Target): AbiFunction[] => ALLOWLIST.filter((e) => e.target === target).map((e) => e.abi)
