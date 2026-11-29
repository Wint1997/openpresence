// pm2 process definition for running OpenPresence in the background.
//
//   npm i -g pm2            # once (installs the pm2 process manager globally)
//   npm run bg             # start in the background  (pm2 start ecosystem.config.cjs)
//   npm run bg:logs        # tail the logs
//   npm run bg:stop        # stop it (or just use the in-app Shutdown button)
//   pm2 save && pm2 startup # (optional) survive reboot / auto-start at login
//
// This runs the same thing as `npm start` (tsx src/server.ts) but supervised by pm2,
// so it survives closing your terminal and restarts on a crash. The in-app Shutdown
// button stops it for real (the server detects pm2 and calls `pm2 stop`), and the
// Restart button goes through pm2's supervisor.
//
// Keep it running under your own logged-in desktop session (not a session-0 Windows
// service) — connecting a Reddit account opens a real browser window that needs a
// desktop to appear in.
const { join } = require('node:path');

module.exports = {
  apps: [
    {
      name: 'openpresence',
      // Launch node directly with the tsx loader (same as `tsx src/server.ts`) so
      // pm2 supervises the real server process, not an npm/cmd shim.
      script: join(__dirname, 'src', 'server.ts'),
      interpreter: 'node',
      interpreter_args: '--import tsx',
      cwd: __dirname,
      autorestart: true, // restart on a crash...
      watch: false, // ...but do NOT file-watch (that's `npm run dev`)
      time: true, // timestamp log lines
    },
  ],
};
