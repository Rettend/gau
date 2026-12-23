import { defineConfig } from 'cf/config'

export default defineConfig({
  worker: {
    name: 'gau-docs',
    compatibilityDate: '2025-04-01',
    assets: {
      notFoundHandling: '404-page',
    },
    domains: ['gau.rettend.me'],
  },
})
