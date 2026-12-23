import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import theme from 'material-icon-theme/dist/material-icons.json' with { type: 'json' }

interface Rules {
  fileNames: Record<string, string>
  fileExtensions: Record<string, string>
  languageIds: Record<string, string>
  folderNames: Record<string, string>
  folderNamesExpanded: Record<string, string>
}

const dark: Rules = theme
const light = theme.light as Rules
const definitions: Record<string, { iconPath: string }> = theme.iconDefinitions
const require = createRequire(import.meta.url)

function fileRule(rules: Rules, name: string) {
  if (rules.fileNames[name]) return rules.fileNames[name]
  const parts = name.split('.')
  for (let i = 1; i < parts.length; i++) {
    const extension = parts.slice(i).join('.')
    const icon = rules.fileExtensions[extension] ?? rules.languageIds[extension]
    if (icon) return icon
  }
}

function url(name: string) {
  const file = definitions[name]!.iconPath.split('/').pop()
  const svg = readFileSync(require.resolve(`material-icon-theme/icons/${file}`), 'utf8')
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`
}

function style(darkIcon: string, lightIcon = darkIcon) {
  return `--icon:${url(lightIcon)}` + (lightIcon === darkIcon ? '' : `;--icon-dark:${url(darkIcon)}`)
}

/** The style of a `.nb-file-icon` for a file, by VS Code's Material Icon Theme rules. */
export function fileIcon(path: string) {
  // The theme marks every .tsx file as React.
  const name = path
    .split('/')
    .pop()!
    .toLowerCase()
    .replace(/\.tsx$/, '.ts')
  return style(fileRule(dark, name) ?? theme.file, fileRule(light, name))
}

/** The style of a `.nb-file-icon` for a folder. */
export function folderIcon(folder: string, open: boolean) {
  const name = folder.toLowerCase()
  const key = open ? 'folderNamesExpanded' : 'folderNames'
  return style(dark[key][name] ?? (open ? theme.folderExpanded : theme.folder), light[key][name])
}
