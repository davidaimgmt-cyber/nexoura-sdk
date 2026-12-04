// The pack check: packs the package as npm would publish it and refuses the tarball unless
//   - it holds only package.json, README.md, LICENSE and dist/**, with LICENSE present;
//   - package.json is @nexoura/sdk, Apache-2.0, with a repository url, no install scripts and a plain x.y.z version;
//   - its ESM and CJS builds load from the tarball itself and bundle the manifest of chain 46630 only.
// Run `npm run build` first. Prints one JSON line {name, version, file, sha512, integrity}; with --out <dir> the tarball
// and pack-check.json stay in <dir> (the publish workflow hands them to its publish job), otherwise both are removed.
//   node scripts/pack-check.mjs [--out <dir>]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const outArg = args[0] === '--out' && args[1] ? resolve(args[1]) : null
if (args.length && !outArg) {
  console.error('usage: node scripts/pack-check.mjs [--out <dir>]')
  process.exit(2)
}
const problems = []
const fail = (m) => problems.push(m)
const ALLOWED = /^(package\.json|README\.md|LICENSE|dist\/.+)$/
const WANT_CHAINS = ['46630']

const out = outArg ?? mkdtempSync(join(tmpdir(), 'nx-pack-'))
mkdirSync(out, { recursive: true })
// extracted inside the package root, so `viem` resolves from its node_modules
const x = mkdtempSync(join(root, '.pack-check-'))
let result = null
try {
  const raw = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', out], { cwd: root, encoding: 'utf8' })
  const info = JSON.parse(raw)[0]
  const files = info.files.map((f) => f.path).sort()
  for (const f of files) if (!ALLOWED.test(f)) fail(`the tarball holds ${f}: only package.json, README.md, LICENSE and dist/** may ship`)
  for (const f of ['package.json', 'README.md', 'LICENSE', 'dist/esm/index.js', 'dist/cjs/index.js', 'dist/types/index.d.ts'])
    if (!files.includes(f)) fail(`the tarball has no ${f}`)

  const tgz = join(out, info.filename)
  const bytes = readFileSync(tgz)
  const sha512 = createHash('sha512').update(bytes).digest('hex')
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
  if (info.integrity !== integrity) fail(`npm pack's integrity ${info.integrity} is not the tarball's ${integrity}`)

  execFileSync('tar', ['-xzf', tgz, '-C', x, '--no-same-owner', '--no-same-permissions'])
  const pkgDir = join(x, 'package')
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  if (pkg.name !== '@nexoura/sdk') fail(`name is ${pkg.name}`)
  if (pkg.license !== 'Apache-2.0') fail(`license is ${pkg.license}`)
  if (!/^git\+https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\.git$/.test(pkg.repository?.url ?? '')) fail('repository.url is missing or not git+https://github.com/<owner>/<repo>.git')
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) fail(`version ${pkg.version} is not x.y.z`)
  for (const s of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack', 'postpack', 'prepublish', 'prepublishOnly', 'publish', 'postpublish'])
    if (pkg.scripts?.[s] !== undefined) fail(`package.json has a ${s} script`)
  if (!readFileSync(join(pkgDir, 'LICENSE'), 'utf8').includes('Apache License\n                           Version 2.0, January 2004')) fail('LICENSE is not the Apache-2.0 text')

  const esm = await import(pathToFileURL(join(pkgDir, 'dist/esm/index.js')).href)
  const cjs = createRequire(import.meta.url)(join(pkgDir, 'dist/cjs/index.js'))
  for (const [kind, m] of [['esm', esm], ['cjs', cjs]]) {
    const chains = Object.keys(m.BUNDLED_MANIFESTS ?? {}).sort()
    if (JSON.stringify(chains) !== JSON.stringify(WANT_CHAINS)) fail(`${kind}: bundled manifests ${JSON.stringify(chains)}, want ${JSON.stringify(WANT_CHAINS)}`)
  }
  result = { name: pkg.name, version: pkg.version, file: info.filename, sha512, integrity }
} catch (e) {
  fail(`pack check could not run: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`)
} finally {
  rmSync(x, { recursive: true, force: true })
}

if (problems.length) {
  for (const p of problems) console.error(`pack-check: ${p}`)
  if (!outArg) rmSync(out, { recursive: true, force: true })
  process.exit(1)
}
if (outArg) writeFileSync(join(out, 'pack-check.json'), `${JSON.stringify(result, null, 2)}\n`)
else rmSync(out, { recursive: true, force: true })
console.log(JSON.stringify(result))
