// supply chain: the SDK has no runtime dependencies and viem as its only peer; nothing in src/ or
// dist/ imports anything but relative files and viem; no wallet-kit (wagmi, WalletConnect), DOM or Node global.
//   node scripts/check-deps.mjs [dir ...]   (default: src and dist when present)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
if (pkg.dependencies && Object.keys(pkg.dependencies).length) problems.push('package.json has "dependencies"')
if ('dependencies' in pkg) problems.push('package.json must not declare "dependencies" at all')
if (pkg.sideEffects !== false) problems.push('package.json "sideEffects" must be false')
const peers = Object.keys(pkg.peerDependencies ?? {})
if (peers.length !== 1 || peers[0] !== 'viem') problems.push(`peerDependencies must be exactly {viem}, got ${JSON.stringify(peers)}`)
for (const k of ['optionalDependencies', 'bundleDependencies', 'bundledDependencies']) if (k in pkg) problems.push(`package.json has "${k}"`)

const SPECS = [
  /^\s*(?:import|export)\s[^'"]*?\bfrom\s*['"]([^'"]+)['"]/gm, // import x from 'm', export { y } from 'm' (multi-line too)
  /^\s*import\s*['"]([^'"]+)['"]/gm, // import 'm'
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // import('m')
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // require('m') (dist/cjs)
]
const BANNED = [
  /wagmi/i,
  /@walletconnect/i,
  /walletconnect/i,
  /\bwindow\./,
  /\bdocument\./,
  /\blocalStorage\b/,
  /\bsessionStorage\b/,
  /\bnavigator\./,
  /\bprocess\./,
  /\bBuffer\b/,
  /\bXMLHttpRequest\b/,
]
const files = (d) =>
  readdirSync(d).flatMap((n) => {
    const p = join(d, n)
    return statSync(p).isDirectory() ? files(p) : /\.(ts|js|cjs|mjs)$/.test(n) && !n.endsWith('.d.ts.map') ? [p] : []
  })
const dirs = process.argv.slice(2).length ? process.argv.slice(2).map((d) => resolve(d)) : ['src', 'dist'].map((d) => join(root, d)).filter(existsSync)
for (const d of dirs) {
  for (const f of files(d)) {
    const text = readFileSync(f, 'utf8')
    const rel = relative(root, f)
    for (const m of SPECS.flatMap((re) => [...text.matchAll(re)])) {
      const s = m[1]
      if (s.startsWith('./') || s.startsWith('../')) continue
      if (s === 'viem' || s.startsWith('viem/')) continue
      problems.push(`${rel}: imports ${s}`)
    }
    // the generated ABI tables hold only JSON data
    const code = text.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const b of BANNED) if (b.test(code)) problems.push(`${rel}: uses ${b.source}`)
  }
}
if (problems.length) {
  for (const p of problems) console.error(`check:deps: ${p}`)
  process.exit(1)
}
console.log(`check:deps OK (${dirs.map((d) => relative(root, d)).join(', ')}): no runtime dependencies, viem peer only, no wallet-kit or DOM imports`)
