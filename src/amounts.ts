// Amount formatting and parsing, extracted pure from the Nexoura wallet (no wallet or DOM dependency).
// toLocaleString is replaced by a fixed "," thousands separator, so the output never depends on the runtime's locale.
// Display only: never build a transaction from a formatted string.
import { parseUnits } from 'viem'

/** 1234567 -> "1,234,567" (bigint, any size) */
export function groupThousands(v: bigint): string {
  const neg = v < 0n
  const s = (neg ? -v : v).toString()
  const out = s.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return neg ? `-${out}` : out
}

/** "1,234.56" rounded down so a limit is never overstated */
export function fmtFloor(v: bigint, decimals: number, frac = 2): string {
  const f = 10n ** BigInt(Math.max(decimals - frac, 0))
  const cut = decimals > frac ? v / f : v * 10n ** BigInt(frac - decimals)
  const whole = cut / 10n ** BigInt(frac)
  const part = (cut % 10n ** BigInt(frac)).toString().padStart(frac, '0')
  return groupThousands(whole) + (frac ? '.' + part : '')
}

/** "1,234.57" rounded UP, for a limit that must not be understated ("most you pay", "at most") */
export function fmtCeil(v: bigint, decimals: number, frac = 2): string {
  const scale = 10n ** BigInt(Math.max(decimals - frac, 0))
  const cut = decimals > frac ? (v + scale - 1n) / scale : v * 10n ** BigInt(frac - decimals)
  const whole = cut / 10n ** BigInt(frac)
  const part = (cut % 10n ** BigInt(frac)).toString().padStart(frac, '0')
  return groupThousands(whole) + (frac ? '.' + part : '')
}

/** fmtTok rounded UP (at least two decimals, up to `max`, trailing zeros trimmed) */
export function fmtTokUp(v: bigint, decimals: number, max = 6): string {
  const s = fmtCeil(v, decimals, Math.min(decimals, max))
  if (!s.includes('.')) return s
  const trimmed = s.replace(/0+$/, '')
  const [w, f = ''] = trimmed.split('.')
  return f.length >= 2 ? trimmed : `${w}.${f.padEnd(Math.min(2, Math.max(decimals, 2)), '0')}`
}

/** a token amount at a readable precision: at least two decimals, up to `max`, trailing zeros trimmed */
export function fmtTok(v: bigint, decimals: number, max = 6): string {
  const s = fmtFloor(v, decimals, Math.min(decimals, max))
  if (!s.includes('.')) return s
  const trimmed = s.replace(/0+$/, '')
  const [w, f = ''] = trimmed.split('.')
  return f.length >= 2 ? trimmed : `${w}.${f.padEnd(Math.min(2, Math.max(decimals, 2)), '0')}`
}

/**
 * Decimal text -> base units with the token's own decimals. Commas and spaces are ignored; digits past the
 * token's precision are dropped. Returns null for anything that is not a plain non-negative number.
 */
export function parseAmount(text: string, decimals: number): bigint | null {
  const t = String(text ?? '').replace(/[,\s]/g, '')
  if (!/^\d*\.?\d*$/.test(t) || t === '' || t === '.') return null
  const [w = '0', f = ''] = t.split('.')
  return parseUnits(`${w || '0'}.${f.slice(0, decimals)}`.replace(/\.$/, ''), decimals)
}

/** An indicative USD string from a 1e18 value, by integer division only ("1,234.56"; rounded down). Display only. */
export function indicativeUsd(e18: bigint, frac = 2): string {
  return fmtFloor(e18, 18, frac)
}
