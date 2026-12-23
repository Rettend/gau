import type { ShikiConfig } from 'astro'
import { fileIcon } from './file-icons'

const labels: Record<string, string> = {
  astro: 'Astro',
  html: 'HTML',
  js: 'JavaScript',
  json: 'JSON',
  marko: 'Marko',
  rust: 'Rust',
  sh: 'Shell',
  sql: 'SQL',
  svelte: 'Svelte',
  toml: 'TOML',
  ts: 'TypeScript',
  tsx: 'TSX',
}

export const codeIcons: NonNullable<ShikiConfig['transformers']>[number] = {
  name: 'gau:code-icons',
  root(root) {
    const figure = root.children[0]
    if (figure?.type !== 'element' || figure.tagName !== 'figure') return
    const { lang, meta } = this.options
    const caption = figure.children.find((child) => child.type === 'element' && child.tagName === 'figcaption')
    const title = meta?.__raw?.match(/title="([^"]*)"/)?.[1]
    const element = {
      type: 'element' as const,
      tagName: 'span',
      properties: {
        class: 'nb-code-icon nb-file-icon',
        role: 'img',
        ariaLabel: labels[lang] ?? 'Text',
        style: fileIcon(title ?? (labels[lang] ? `.${lang}` : '.txt')),
      },
      children: [],
    }
    if (caption?.type === 'element') caption.children = [element, caption.children[0]!]
    else figure.children.unshift(element)
  },
}
