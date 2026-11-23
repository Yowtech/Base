import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const outfile = path.join(projectRoot, 'lib', 'cjs', 'index.cjs')

await mkdir(path.dirname(outfile), { recursive: true })
await build({
    absWorkingDir: projectRoot,
    entryPoints: ['lib/index.js'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: ['node20'],
    external: [
        'libsignal',
        '@napi-rs/image',
        'audio-decode',
        'better-sqlite3',
        'jimp',
        'link-preview-js',
        'sharp'
    ],
    define: {
        'import.meta.url': '__filename'
    },
    minify: true,
    legalComments: 'external'
})
