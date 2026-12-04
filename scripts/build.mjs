// Builds dist/esm (ES modules + dist/types declarations) and dist/cjs (CommonJS) with tsc. No bundler, no runtime
// dependency: viem stays a peer dependency.
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const tsc = resolve(root, 'node_modules/typescript/bin/tsc')
rmSync(resolve(root, 'dist'), { recursive: true, force: true })
for (const p of ['tsconfig.esm.json', 'tsconfig.cjs.json']) {
  execFileSync(process.execPath, [tsc, '-p', resolve(root, p)], { cwd: root, stdio: 'inherit' })
}
// the package is "type": "module"; mark the CommonJS output as such
mkdirSync(resolve(root, 'dist/cjs'), { recursive: true })
writeFileSync(resolve(root, 'dist/cjs/package.json'), '{\n  "type": "commonjs"\n}\n')
console.log('built dist/esm, dist/cjs, dist/types')
