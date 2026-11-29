// RETIRED (kept on purpose): the multi-platform adapter registry from the original
// design. The product is Reddit-only now — every platform check can only ever be
// 'reddit' — but two things still read through here: `adapterFor(p).configFields` is
// the one field the accounts UI renders, and add-account calls `verify` before it
// persists a row. Fold those two into config.ts and this directory can go; until then
// it is a compatibility shim, not a feature. Do not extend it.
import type { Platform } from '../config.js';
import type { PlatformAdapter } from './types.js';
import { reddit } from './reddit.js';

const registry: Record<Platform, PlatformAdapter> = {
  reddit,
};

export function adapterFor(platform: Platform): PlatformAdapter {
  const a = registry[platform];
  if (!a) throw new Error(`No adapter for platform "${platform}".`);
  return a;
}

export type { PlatformAdapter } from './types.js';
