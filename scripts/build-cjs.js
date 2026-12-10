import { build } from 'esbuild'
import { readFile, rm } from 'node:fs/promises'

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
const external = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.peerDependencies || {})
].flatMap(name => [name, `${name}/*`])

await rm('lib/cjs/index.cjs.LEGAL.txt', { force: true })

await build({
    entryPoints: ['lib/index.js'],
    outfile: 'lib/cjs/index.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    minify: true,
    legalComments: 'external',
    external,
    logLevel: 'info'
})
