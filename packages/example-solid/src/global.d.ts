/// <reference types="filesystem-routing/types" />

import type { GauSolidLocals } from '@rttnd/gau/solid'
import type { Auth } from './server/auth'

declare module '@solidjs/web' {
  interface RequestEventLocals extends GauSolidLocals<Auth> {}
}

export {}
