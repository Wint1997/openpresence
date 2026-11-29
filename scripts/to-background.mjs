// Detached hand-off that promotes a foreground OpenPresence run to a pm2-supervised
// background one. Spawned by POST /api/system/background from a stable path (outside
// the exiting foreground process) so it outlives it. It:
//   1. signals it's alive (so the app only exits once we exist),
//   2. waits for the old foreground process to free the port,
//   3. `pm2 start`s the app (ecosystem.config.cjs) so pm2 now supervises it.
// Node built-ins only.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

let payload = {};
try {
  payload = JSON.parse(readFileSync(process.argv[2], 'utf8'));
} catch {
  payload = {};
}
const { appDir, port = 4177, aliveFile } = payload;

try {
  if (aliveFile) writeFileSync(aliveFile, String(process.pid)); // let the app confirm we started before it exits
} catch {
  /* the app's alive-timeout will catch a missing heartbeat */
}

function isDown() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 2500 }, (res) => {
      res.resume();
      resolve(false); // answered = still up
    });
    req.on('error', () => resolve(true)); // connection refused = down
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}
async function waitDown(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await isDown()) return true;
    await sleep(1000);
  }
  return false;
}
async function waitUp(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await isDown()) === false) return true; // /health answered = the new instance bound the port
    await sleep(1000);
  }
  return false;
}
// pm2 didn't bring the app back — relaunch it the plain way (unsupervised, but UP) so
// a pm2 hiccup can never leave the app down with the old foreground already gone.
function fallbackRelaunch() {
  try {
    spawn('npm start', { cwd: appDir, shell: true, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    /* nothing else we can do from here */
  }
}

(async () => {
  if (!appDir) process.exit(1);
  // If the port never frees, do NOT pm2-start into an EADDRINUSE crash-loop — bring the
  // app back the plain way and bail.
  if (!(await waitDown(30000))) {
    fallbackRelaunch();
    process.exit(1);
  }
  // Start under pm2 and WAIT for it (single-string + shell resolves pm2's .cmd shim;
  // DEP0190-safe), then CONFIRM the app actually came up. Only the confirmed-up path
  // exits clean; anything else falls back so we're never left down (the guarantee the
  // alive-file handshake alone did NOT provide).
  const started = spawnSync('pm2 start ecosystem.config.cjs', { cwd: appDir, shell: true, stdio: 'ignore', windowsHide: true }).status === 0;
  if (started && (await waitUp(45000))) process.exit(0);
  fallbackRelaunch();
  process.exit(1);
})();
