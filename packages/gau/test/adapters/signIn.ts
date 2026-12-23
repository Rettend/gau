import type { Adapter } from '../../src'
import { describe, it } from 'vite-plus/test'
import { signInCases } from './signInCases'

export function signInTests(getAdapter: () => Adapter, getOtherAdapter: () => Adapter) {
  describe('conditional sign-in and rotation', () => {
    for (const [name, run] of Object.entries(signInCases))
      it(name, () => run(getAdapter(), getOtherAdapter()))
  })
}
