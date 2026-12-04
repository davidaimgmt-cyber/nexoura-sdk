// planRebalance then boundBuys over 5,000 seeded random portfolios: buys only target assets, never USDG sold,
// sum(buys) <= sum(sell mins) + (gate ? 0 : heldUsdg), off-recipe sellable positions sold in full and unsellable ones
// skipped with their code, deterministic, no leg under dust. Plus worked examples (switch, gate, unpriceable target).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Address } from 'viem'
import { boundBuys, DEFAULT_DUST_STABLE, planRebalance, type PlanInput, type PlanPosition } from '../src/rebalance.js'
import { STATUS } from '../src/types.js'
import { addr, prng } from './helpers.js'

const U = 1_000_000n // 1 USDG
const ASSETS = Array.from({ length: 12 }, (_, i) => addr(`asset${i}`))
const USDG = addr('usdg')

function randomInput(r: ReturnType<typeof prng>): PlanInput {
  const n = r.int(1, 6)
  const shuffled = [...ASSETS].sort(() => r.next() - 0.5)
  const target = shuffled.slice(0, n)
  const weights: number[] = []
  let left = 10_000
  for (let i = 0; i < n; i++) {
    const w = i === n - 1 ? left : r.int(100, left - 100 * (n - 1 - i))
    weights.push(w)
    left -= w
  }
  const positions: PlanPosition[] = []
  for (const a of shuffled.slice(0, r.int(0, 10))) {
    const balance = r.pick([0n, 1n, r.big(10n ** 24n)])
    const status = r.next() < 0.8 ? 'Ok' : r.pick(STATUS.slice(1))
    const inUniverse = r.next() < 0.9
    const fairOut = status === 'Ok' && balance > 0n ? r.pick([0n, U / 2n, r.big(100_000n * U)]) : 0n
    positions.push({ asset: a, balance, fairOut, status, inUniverse })
  }
  return { positions, targetWeights: target.map((asset, i) => ({ asset, weightBps: weights[i] })), gateApplies: r.bool(), heldUsdg: r.pick([0n, r.big(50_000n * U)]), dustStable: r.pick([DEFAULT_DUST_STABLE, 0n, 10n * U]) }
}

test('5,000 seeded runs of planRebalance -> boundBuys hold every property', () => {
  const r = prng(0x0b0b)
  for (let run = 0; run < 5_000; run++) {
    const input = randomInput(r)
    const plan = planRebalance(input)
    assert.deepEqual(planRebalance(input), plan, 'deterministic')
    const target = new Set<Address>(input.targetWeights.map((w) => w.asset))
    const byAsset = new Map(input.positions.map((p) => [p.asset, p]))
    const dust = input.dustStable ?? DEFAULT_DUST_STABLE
    // sells: held, sellable universe assets only; never USDG; never more than the balance
    for (const s of plan.sells) {
      const p = byAsset.get(s.asset)
      assert.ok(p && p.status === 'Ok' && p.inUniverse && s.amountIn > 0n && s.amountIn <= p.balance, 'sell of a sellable holding')
      assert.notEqual(s.asset, USDG)
      if (!target.has(s.asset)) assert.equal(s.amountIn, p.balance, 'off-recipe sold in full')
    }
    // off-recipe positions: sold in full when sellable and above dust, else skipped with a code
    for (const p of input.positions) {
      if (target.has(p.asset) || p.balance === 0n) continue
      const sold = plan.sells.some((s) => s.asset === p.asset)
      const skipped = plan.skipped.find((s) => s.asset === p.asset)
      if (p.status === 'Ok' && p.inUniverse && p.fairOut >= dust) assert.ok(sold && !skipped)
      else {
        assert.ok(!sold && skipped, `${p.asset} reported`)
        if (!p.inUniverse) assert.equal(skipped.code, 'ASSET_NOT_IN_UNIVERSE')
        else if (p.status !== 'Ok') assert.notEqual(skipped.code, 'OK')
      }
    }
    // desired buys: target assets only, each above dust
    for (const b of plan.desiredBuys) {
      assert.ok(target.has(b.asset), 'buys only target assets')
      assert.ok(b.stableIn > dust)
      assert.notEqual(byAsset.get(b.asset)?.status ?? 'Ok', 'NoFeed')
    }
    // budget: synthetic sell mins (<= their value), then the bound
    const sellMins = plan.sells.map((s) => {
      const p = byAsset.get(s.asset)!
      const value = p.balance === 0n ? 0n : (p.fairOut * s.amountIn) / p.balance
      return r.big(value)
    })
    const budget = sellMins.reduce((a, b) => a + b, 0n) + (input.gateApplies ? 0n : input.heldUsdg)
    const buys = boundBuys(plan.desiredBuys, budget, dust)
    const spend = buys.reduce((a, b) => a + b.stableIn, 0n)
    assert.ok(spend <= budget, `buys ${spend} > budget ${budget}`)
    for (const b of buys) {
      assert.ok(target.has(b.asset) && b.stableIn >= dust && b.stableIn > 0n)
      assert.ok(b.stableIn <= plan.desiredBuys.find((d) => d.asset === b.asset)!.stableIn, 'never more than desired')
    }
    assert.deepEqual(boundBuys(plan.desiredBuys, budget, dust), buys, 'deterministic')
  }
})

const T = addr('tsla')
const N = addr('nvda')
const W = addr('weth')
const L = addr('link')

test('a switch sells off-recipe holdings in full, buys the target to weights, reports what it cannot sell', () => {
  const plan = planRebalance({
    positions: [
      { asset: W, balance: 5n * 10n ** 17n, fairOut: 2000n * U, status: 'Ok', inUniverse: true },
      { asset: T, balance: 10n ** 18n, fairOut: 250n * U, status: 'Ok', inUniverse: true },
      { asset: L, balance: 10n ** 18n, fairOut: 0n, status: 'Stale', inUniverse: true },
      { asset: N, balance: 0n, fairOut: 0n, status: 'Ok', inUniverse: true },
    ],
    targetWeights: [{ asset: T, weightBps: 5000 }, { asset: N, weightBps: 5000 }],
    gateApplies: false,
    heldUsdg: 250n * U,
  })
  // V = 2000 + 250 + 250 (held USDG, no gate) = 2500 -> 1250 each
  assert.equal(plan.valueStable, 2500n * U)
  assert.deepEqual(plan.sells, [{ asset: W, amountIn: 5n * 10n ** 17n }])
  assert.deepEqual(plan.desiredBuys, [{ asset: T, stableIn: 1000n * U }, { asset: N, stableIn: 1250n * U }])
  assert.deepEqual(plan.skipped, [{ asset: L, code: 'PRICE_STALE', reason: 'status' }])
  // the gate: held USDG is not part of V and not part of the budget
  const gated = planRebalance({ positions: [{ asset: W, balance: 1n, fairOut: 2000n * U, status: 'Ok', inUniverse: true }], targetWeights: [{ asset: T, weightBps: 10_000 }], gateApplies: true, heldUsdg: 999n * U })
  assert.equal(gated.valueStable, 2000n * U)
  assert.deepEqual(boundBuys(gated.desiredBuys, 1990n * U), [{ asset: T, stableIn: 1990n * U }])
})

test('a rebalance within the recipe trims the overweight asset; an unpriceable target is neither sold nor bought', () => {
  const plan = planRebalance({
    positions: [
      { asset: T, balance: 4n * 10n ** 18n, fairOut: 1000n * U, status: 'Ok', inUniverse: true },
      { asset: N, balance: 10n ** 18n, fairOut: 0n, status: 'MultiplierPending', inUniverse: true },
    ],
    targetWeights: [{ asset: T, weightBps: 6000 }, { asset: N, weightBps: 4000 }],
    gateApplies: false,
    heldUsdg: 0n,
  })
  // V = 1000 (N unpriceable): T target 600 -> sell 4e18 * 400 / 1000
  assert.deepEqual(plan.sells, [{ asset: T, amountIn: (4n * 10n ** 18n * 400n) / 1000n }])
  assert.deepEqual(plan.desiredBuys, [])
  assert.deepEqual(plan.skipped, [{ asset: N, code: 'MULTIPLIER_PENDING', reason: 'status' }])
  // within dust: nothing to do
  const flat = planRebalance({ positions: [{ asset: T, balance: 1n, fairOut: 100n * U, status: 'Ok', inUniverse: true }, { asset: N, balance: 1n, fairOut: 100n * U + U / 2n, status: 'Ok', inUniverse: true }], targetWeights: [{ asset: T, weightBps: 5000 }, { asset: N, weightBps: 5000 }], gateApplies: true, heldUsdg: 0n })
  assert.deepEqual([flat.sells, flat.desiredBuys], [[], []])
})

test('boundBuys scales pro rata (floor), drops dust, never exceeds the budget; bad inputs are refused', () => {
  const d = [{ asset: T, stableIn: 300n * U }, { asset: N, stableIn: 100n * U }, { asset: W, stableIn: 2n * U }]
  assert.deepEqual(boundBuys(d, 1000n * U), d)
  const b = boundBuys(d, 200n * U) // W scales to 0.995 USDG: under dust
  assert.deepEqual(b.map((x) => x.asset), [T, N])
  assert.ok(b.reduce((s, x) => s + x.stableIn, 0n) <= 200n * U)
  assert.equal(boundBuys(d, 201n * U).length, 3, "exactly 1 USDG is not dust")
  assert.deepEqual(boundBuys(d, 0n), [])
  assert.throws(() => planRebalance({ positions: [], targetWeights: [{ asset: T, weightBps: 9000 }], gateApplies: false, heldUsdg: 0n }), /summing to 10000/)
  assert.throws(() => planRebalance({ positions: [], targetWeights: [{ asset: T, weightBps: 5000 }, { asset: T, weightBps: 5000 }], gateApplies: false, heldUsdg: 0n }), /distinct/)
})
