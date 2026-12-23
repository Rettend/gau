import type { UserConfig as PackConfig } from 'vite-plus/pack'
import { execFile } from 'node:child_process'
import { copyFile, glob, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { emitDts } from 'svelte2tsx'
import ts from 'typescript'
import { defineConfig } from 'vite-plus'

const require = createRequire(import.meta.url)
const exec = promisify(execFile)

const commonConfig = {
  format: ['esm'],
  target: 'node22',
  sourcemap: true,
  dts: false,
  clean: true,
  outDir: 'dist',
  fixedExtension: false,
  minify: true,
  deps: {
    alwaysBundle: [
      '@tauri-apps/api/event',
      '@tauri-apps/api/core',
      '@tauri-apps/plugin-deep-link',
      '@tauri-apps/plugin-opener',
    ],
    neverBundle: ['@sveltejs/kit', '$app/navigation', '@solidjs/router', '@solidjs/web', 'solid-js'],
  },
} satisfies PackConfig

function toEntryObject(paths: string[]) {
  return paths.reduce<Record<string, string>>((acc, path) => {
    const entryName = path.replace(/\.(ts|tsx|svelte|svelte\.ts)$/, '')
    acc[entryName] = path
    return acc
  }, {})
}

async function generateClientDeclarations(client: 'svelte' | 'marko') {
  const currentCwd = process.cwd()
  process.chdir(resolve('src/client', client))

  try {
    await emitDts({
      libRoot: process.cwd(),
      declarationDir: resolve(currentCwd, 'dist/src/client', client),
      tsconfig: 'tsconfig.json',
      svelteShimsPath: require.resolve('svelte2tsx/svelte-shims-v4.d.ts'),
    })
  } finally {
    process.chdir(currentCwd)
  }
}

async function resolveDeclarationImports() {
  const files = new Set((await Array.fromAsync(glob('dist/**/*.d.ts'))).map((file) => resolve(file)))
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    let output = source
    // Work backwards so edits preserve the offsets of earlier imports, including import("..") types.
    for (const { fileName, end } of ts.preProcessFile(source).importedFiles.reverse()) {
      if (!ts.isExternalModuleNameRelative(fileName) || /\.[cm]?jsx?$/.test(fileName)) continue
      const target = resolve(dirname(file), fileName)
      const suffix = files.has(`${target}.d.ts`) ? '.js' : '/index.js'
      if (suffix === '/index.js' && !files.has(resolve(target, 'index.d.ts'))) {
        throw new Error(`Cannot resolve ${fileName} in ${file}`)
      }
      output = output.slice(0, end + 1) + suffix + output.slice(end + 1)
    }
    if (output !== source) await writeFile(file, output)
  }
}

export default defineConfig(async () => {
  let allEntries = (await Array.fromAsync(glob('src/**/index.{ts,tsx,svelte,svelte.ts}'))).map((path) =>
    path.replaceAll('\\', '/'),
  )

  allEntries = allEntries.filter((e) => !/\.test\.(?:ts|tsx|svelte|svelte\.ts)$/.test(e))

  const solidEntries = allEntries.filter((e) =>
    /src[\\/]client[\\/]solid[\\/](?:Protected[\\/])?index\.(?:ts|tsx)$/.test(e),
  )
  const svelteTsEntries = allEntries.filter((e) => /src[\\/]client[\\/]svelte[\\/].*\.svelte\.ts$/.test(e))
  const svelteComponentEntries = allEntries.filter((e) => /src[\\/]client[\\/]svelte[\\/].*\.svelte$/.test(e))

  const otherEntries = allEntries.filter(
    (e) => !solidEntries.includes(e) && !svelteTsEntries.includes(e) && !svelteComponentEntries.includes(e),
  )

  return {
    run: {
      tasks: {
        bundle: {
          command: 'vp pack',
          cache: {
            env: ['NODE_ENV'],
            input: [
              'src/**',
              'package.json',
              'tsconfig.json',
              'vite.config.ts',
              { pattern: 'bun.lock', base: 'workspace' },
              { pattern: 'package.json', base: 'workspace' },
              { pattern: '.node-version', base: 'workspace' },
            ],
            output: ['dist/**', 'client/marko/**'],
          },
        },
      },
    },
    pack: [
      {
        ...commonConfig,
        entry: toEntryObject(otherEntries),
        plugins: [
          {
            name: 'watch-framework-sources',
            async buildStart() {
              // Refresh declarations and copied components on client-only edits too.
              for await (const file of glob('src/**/*.{ts,tsx,svelte,marko}', {
                exclude: ['**/.svelte-kit/**', '**/*.d.ts'],
              }))
                this.addWatchFile(resolve(file))
            },
          },
        ],
        async onSuccess() {
          console.log('⚡️ Generating .d.ts files with tsgo...')
          await Promise.all([
            exec('bun', ['tsgo', '--project', 'tsconfig.json', '--outDir', 'dist/src']),
            exec('bun', ['tsgo', '--project', 'src/client/solid/tsconfig.json']),
          ])
          console.log('⚡️ Generating Svelte and Marko .d.ts files...')
          await generateClientDeclarations('svelte')
          // tsgo emits an unbound generic in createMarkoAuth's inferred plugin actions.
          await generateClientDeclarations('marko')
          await resolveDeclarationImports()
          await exec('bun', ['run', 'marko-type-check', '-p', 'src/client/marko/tsconfig.tags.json'])
          for await (const path of glob('dist/**/*.tsbuildinfo')) await unlink(path)
          console.log('✅ Successfully generated .d.ts files.')

          const dtsFiles = await Array.fromAsync(glob('src/**/*.d.ts{,.map}'))
          if (dtsFiles.length > 0) {
            console.log(`🧹 Cleaning up ${dtsFiles.length} errant .d.ts files from src...`)
            await Promise.all(dtsFiles.map((f) => unlink(f)))
            console.log('✅ Cleanup complete.')
          }
          for (const path of svelteComponentEntries) {
            const outPath = path.replace(/^src/, 'dist/src')
            await mkdir(dirname(outPath), { recursive: true })
            await copyFile(path, outPath)
          }
          for await (const path of glob('src/client/marko/*.marko')) {
            const outPath = path.replace(/^src/, 'dist/src')
            await mkdir(dirname(outPath), { recursive: true })
            await copyFile(path, outPath)
          }
          // Marko's type checker resolves tag imports by physical package path.
          await mkdir('client/marko', { recursive: true })
          await copyFile('src/client/marko/Auth.marko', 'client/marko/Auth.marko')
          await copyFile('dist/src/client/marko/Auth.d.marko', 'client/marko/Auth.d.marko')
        },
      },
      {
        ...commonConfig,
        entry: toEntryObject(solidEntries),
        tsconfig: 'src/client/solid/tsconfig.json',
        minify: false,
        outExtensions() {
          return { js: '.jsx' }
        },
      },
      {
        ...commonConfig,
        // Keep rune names intact for the consuming app's Svelte compiler.
        minify: false,
        entry: toEntryObject(svelteTsEntries),
        tsconfig: 'src/client/svelte/tsconfig.json',
        outExtensions() {
          return { js: '.svelte.js' }
        },
      },
    ],
  }
})
