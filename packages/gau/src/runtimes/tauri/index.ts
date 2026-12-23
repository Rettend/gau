import { BROWSER } from 'esm-env'

export function isTauri(): boolean {
  return BROWSER && '__TAURI_INTERNALS__' in globalThis
}
