import type { Auth } from '$lib/server/auth'
import type { GauSvelteKitLocals } from '@rttnd/gau/sveltekit'

declare global {
  namespace App {
    // interface Error {}
    interface Locals extends GauSvelteKitLocals<Auth> {}
    // interface PageData {}
    // interface Platform {}
  }
}

export {}
