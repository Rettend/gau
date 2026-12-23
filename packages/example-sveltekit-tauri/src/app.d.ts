import type { Auth } from '$lib/server/auth'
import type { GauSvelteKitLocals } from '@rttnd/gau/sveltekit'

declare global {
  const __TAURI_DESKTOP__: boolean

  namespace App {
    // interface Error {}
    interface Locals extends GauSvelteKitLocals<Auth> {}
    // interface PageData {}
    // interface Platform {}
  }
}

export {}
