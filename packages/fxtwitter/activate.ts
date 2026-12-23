import type { ActivateFn } from '../../src/packages/activate.ts'
import { createFxTwitterPlugin } from './plugin.ts'

/**
 * Built-in Tier-0 URL-reader plugin activation.
 * Uses `ctx.fetch` (never bare global fetch) so requests respect Stream's device routing.
 */
export const activate: ActivateFn = (ctx) => ({
  urlReaders: {
    fxtwitter: createFxTwitterPlugin({ fetchImpl: ctx.fetch }),
  },
})
