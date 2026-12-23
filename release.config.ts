import { defineConfig } from '@rttnd/release'

export default defineConfig({
  versionFiles: ['packages/gau/package.json'],
  commitFiles: ['bun.lock'],
  prepare: 'bun scripts/release-prepare.ts',
  publish: 'bun scripts/release-publish.ts',
})
