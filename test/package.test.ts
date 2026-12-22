// the package builds ESM and CJS with types, has no runtime dependencies (viem peer only), and check:deps
// refuses wallet-kit or DOM imports. npm pack ships dist, the README and the LICENSE only.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

before(() => {
  execFileSync(process.execPath, [join(root, 'scripts/build.mjs')], { cwd: root, stdio: 'pipe' })
})

test('package.json: sideEffects false, viem the only peer, no dependencies, exports map for import / require / types', () => {
  assert.equal(pkg.sideEffects, false)
  assert.deepEqual(Object.keys(pkg.peerDependencies), ['viem'])
  assert.equal('dependencies' in pkg, false)
  assert.equal(pkg.type, 'module')
  assert.deepEqual(pkg.exports['.'], { types: './dist/types/index.d.ts', import: './dist/esm/index.js', require: './dist/cjs/index.js' })
})

test('dist/esm and dist/cjs load and export the same surface', async () => {
  const esm = await import(join(root, 'dist/esm/index.js'))
  const cjs = createRequire(import.meta.url)(join(root, 'dist/cjs/index.js'))
  assert.deepEqual(Object.keys(esm).sort(), Object.keys(cjs).sort())
  for (const name of ['build', 'verifyTx', 'verifySteps', 'decodeTx', 'computeMins', 'quoteLegs', 'planRebalance', 'boundBuys', 'quoteRebalance', 'read', 'decodeError', 'statusToCode', 'ERROR_CODES', 'getManifest', 'verifySignedManifest', 'assertManifestOnChain', 'assertRouterManifestOnChain', 'routerRead', 'predictPortfolio', 'ALLOWLIST', 'pendingKeysFor', 'fmtTok'])
    assert.ok(name in esm, name)
  assert.equal(cjs.statusToCode(2), 'PRICE_STALE')
  assert.equal(esm.ALLOWLIST.length, 11)
  assert.equal(readFileSync(join(root, 'dist/cjs/package.json'), 'utf8').includes('"commonjs"'), true)
  assert.ok(readFileSync(join(root, 'dist/types/index.d.ts'), 'utf8').includes('./verify.js'))
})

test('check:deps passes on src and dist, and fails on a wagmi, WalletConnect or DOM import', () => {
  const ok = spawnSync(process.execPath, [join(root, 'scripts/check-deps.mjs')], { cwd: root, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  const dir = mkdtempSync(join(tmpdir(), 'nx-sdk-deps-'))
  try {
    for (const [name, body] of [
      ['a.ts', "import { createConfig } from 'wagmi'\n"],
      ['b.ts', "import EthereumProvider from '@walletconnect/ethereum-provider'\n"],
      ['c.ts', 'export const x = () => window.localStorage\n'],
      ['d.ts', "export const y = require('lodash')\n"],
    ]) {
      writeFileSync(join(dir, name), body)
      const r = spawnSync(process.execPath, [join(root, 'scripts/check-deps.mjs'), dir], { cwd: root, encoding: 'utf8' })
      assert.equal(r.status, 1, `${name} passed check:deps`)
      rmSync(join(dir, name))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('npm pack ships dist, README and LICENSE only (no src, test, scripts)', () => {
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const files: string[] = JSON.parse(r.stdout)[0].files.map((f: { path: string }) => f.path)
  assert.ok(files.includes('dist/esm/index.js') && files.includes('dist/cjs/index.js') && files.includes('dist/types/index.d.ts'))
  assert.ok(files.includes('package.json') && files.includes('LICENSE'))
  for (const f of files) assert.match(f, /^(dist\/|package\.json$|README\.md$|LICENSE$)/, f)
  assert.equal(pkg.license, 'Apache-2.0')
  assert.deepEqual(pkg.repository, { type: 'git', url: 'git+https://github.com/davidaimgmt-cyber/nexoura-sdk.git' })
})

test('@nexoura/sdk/client (feature B2): its own entry in ESM and CJS with types; the core entry does not pull it in', async () => {
  assert.deepEqual(pkg.exports['./client'], { types: './dist/types/client.d.ts', import: './dist/esm/client.js', require: './dist/cjs/client.js' })
  const esm = await import(join(root, 'dist/esm/client.js'))
  const cjs = createRequire(import.meta.url)(join(root, 'dist/cjs/client.js'))
  for (const name of ['createEngineClient', 'EngineApiError', 'stepsOf', 'newIdempotencyKey']) {
    assert.equal(typeof esm[name], 'function', name)
    assert.equal(typeof cjs[name], 'function', name)
  }
  const core = await import(join(root, 'dist/esm/index.js'))
  assert.equal('createEngineClient' in core, false)
  assert.equal(typeof core.verifyQuoteSignatures, 'function')
  assert.ok(readFileSync(join(root, 'dist/types/client.d.ts'), 'utf8').includes('createEngineClient'))
})

test('@nexoura/sdk/webhooks (partner-webhooks): its own entry in ESM and CJS with types; the core entry does not pull it in', async () => {
  assert.deepEqual(pkg.exports['./webhooks'], { types: './dist/types/webhooks.d.ts', import: './dist/esm/webhooks.js', require: './dist/cjs/webhooks.js' })
  const esm = await import(join(root, 'dist/esm/webhooks.js'))
  const cjs = createRequire(import.meta.url)(join(root, 'dist/cjs/webhooks.js'))
  for (const name of ['verifyWebhook', 'signWebhook', 'WebhookVerificationError', 'isWebhookEvent']) {
    assert.equal(typeof esm[name], 'function', name)
    assert.equal(typeof cjs[name], 'function', name)
  }
  assert.equal(esm.WEBHOOK_EVENT_TYPES.length, 15)
  assert.deepEqual(cjs.WEBHOOK_EVENT_TYPES, esm.WEBHOOK_EVENT_TYPES)
  // the CJS build signs like the ESM build
  const o = { secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', id: 'msg_p5jXN8AQM9LWM0D4loKWxJek', timestamp: 1614265330, body: '{"test": 2432232314}' }
  assert.equal(await cjs.signWebhook(o), 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  assert.equal(await esm.signWebhook(o), 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  const core = await import(join(root, 'dist/esm/index.js'))
  for (const name of ['verifyWebhook', 'signWebhook', 'WEBHOOK_EVENT_TYPES']) assert.equal(name in core, false, name)
  for (const f of ['dist/esm/index.js', 'dist/cjs/index.js', 'dist/esm/client.js']) assert.ok(!readFileSync(join(root, f), 'utf8').includes('webhooks'), `${f} does not import webhooks`)
  assert.ok(readFileSync(join(root, 'dist/types/webhooks.d.ts'), 'utf8').includes('verifyWebhook'))
})
