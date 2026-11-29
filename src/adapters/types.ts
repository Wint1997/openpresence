import type { Platform } from '../config.js';

export interface ConfigField {
  name: string;
  label: string;
  type: 'text' | 'password';
  help?: string;
}

export interface AdapterContext {
  accountId: string;
  handle: string;
  config?: Record<string, unknown>; // per-account settings (e.g. Reddit subreddits)
}

// Reddit is the only platform, and it runs over a browser session (reddit-browser.ts)
// rather than an API credential — there is no secret to collect or verify, so the
// adapter is thin: per-account config fields and a no-op verify. All reads/drafts go
// through reddit-browser.
export interface PlatformAdapter {
  readonly platform: Platform;
  /** Per-account config fields (Reddit: which subreddits to watch). */
  readonly configFields?: ConfigField[];
  /** Verify at add time; returns a display name/handle. */
  verify(ctx: AdapterContext): Promise<{ display: string; handle: string }>;
}
