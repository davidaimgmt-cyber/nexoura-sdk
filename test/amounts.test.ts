// Amount utilities (a pure extraction from the Nexoura wallet) with a locale-independent thousands separator.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fmtCeil, fmtFloor, fmtTok, fmtTokUp, groupThousands, indicativeUsd, parseAmount } from '../src/amounts.js'

test('formatting rounds in the stated direction with a fixed "," separator', () => {
  assert.equal(groupThousands(1234567n), '1,234,567')
  assert.equal(groupThousands(-1000n), '-1,000')
  assert.equal(groupThousands(999n), '999')
  assert.equal(fmtFloor(1_234_567_891n, 6), '1,234.56')
  assert.equal(fmtCeil(1_234_561_001n, 6), '1,234.57')
  assert.equal(fmtFloor(5n, 0, 2), '5.00')
  assert.equal(fmtTok(1_500_000_000_000_000_000n, 18), '1.50')
  assert.equal(fmtTok(1_234_567_890_123_456_789n, 18), '1.234567')
  assert.equal(fmtTokUp(1_234_567_000_000_000_001n, 18), '1.234568')
  assert.equal(indicativeUsd(12_345_678n * 10n ** 16n), '123,456.78')
})

test('parseAmount: base units, commas and spaces ignored, extra digits dropped, junk refused', () => {
  assert.equal(parseAmount('1,000.5', 6), 1_000_500_000n)
  assert.equal(parseAmount(' 0.1234567 ', 6), 123_456n)
  assert.equal(parseAmount('.5', 6), 500_000n)
  assert.equal(parseAmount('5.', 6), 5_000_000n)
  for (const bad of ['', '.', '-1', '1e6', 'abc', '1.2.3']) assert.equal(parseAmount(bad, 6), null, bad)
})
