import type { PlatformAdapter } from './types.js';

// Reddit runs entirely over a browser session you log into once (see
// reddit-browser.ts): reads go through that logged-in page, and nothing is ever
// posted from the tool. There is no API credential — so this adapter only
// declares the Add-account fields and a no-op verify. The real connection is the
// Connect flow (browser login) on the radar.
export const reddit: PlatformAdapter = {
  platform: 'reddit',

  configFields: [
    {
      name: 'subreddits',
      label: 'Subreddits to monitor',
      type: 'text',
      help: 'Comma-separated, e.g. technology, programming, webdev',
    },
  ],

  async verify() {
    // Nothing to verify at add time — the real connection is the browser login.
    return { display: 'Reddit (browser session)', handle: 'reddit' };
  },
};
