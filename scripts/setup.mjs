#!/usr/bin/env node
// One-command, all-in-one setup for OpenPresence.
//
// Run it via `setup.ps1` (Windows) or `./setup.sh` (macOS/Linux) — those ensure
// Node itself exists first, then hand off here. Or, once Node 24+ is installed,
// `npm run setup`.
//
// This is deliberately robust: every external step is best-effort and prints a
// clear next action if it can't finish automatically, so a fresh machine gets
// as far as possible without the user hunting for docs. The only genuinely
// manual thing is the one-time Claude login (interactive), which it guides — and
// offers to launch — rather than leaving you to figure out.
import { execSync, spawnSync } from 'node:child_process';
import { existsSync, copyFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import process from 'node:process';

const isWin = process.platform === 'win32';
const DRY = !!process.env.OP_SETUP_DRYRUN; // internal: echo commands, no side effects
const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
const AUTO_YES = !!process.env.OP_SETUP_YES || !tty; // non-interactive → safe defaults

// ---- pretty output (guarded so non-TTY logs stay clean) -------------------
const color = tty && !process.env.NO_COLOR;
const paint = (n, s) => (color ? `[${n}m${s}[0m` : s);
const bold = (s) => paint('1', s);
const green = (s) => paint('32', s);
const yellow = (s) => paint('33', s);
const cyan = (s) => paint('36', s);
const dim = (s) => paint('2', s);
const ok = (s) => console.log(`  ${green('✓')} ${s}`);
const warn = (s) => console.log(`  ${yellow('!')} ${s}`);
const info = (s) => console.log(`  ${dim(s)}`);
let STEP = 0;
const TOTAL = 7;
const step = (title) => console.log(`\n${bold(`[${++STEP}/${TOTAL}]`)} ${bold(title)}`);

// ---- shell helpers --------------------------------------------------------
function run(cmd, opts = {}) {
  if (DRY) {
    info(`(dry-run) ${cmd}`);
    return;
  }
  console.log(dim(`  $ ${cmd}`));
  execSync(cmd, { stdio: 'inherit', ...opts });
}
function tryRun(cmd, opts = {}) {
  try {
    run(cmd, opts);
    return true;
  } catch {
    return false;
  }
}
function has(cmd) {
  if (DRY) return false;
  try {
    execSync(isWin ? `where ${cmd}` : `command -v ${cmd}`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
async function ask(question, def = 'y') {
  if (AUTO_YES) return def;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(question)).trim();
    return a || def;
  } finally {
    rl.close();
  }
}
const yes = (a) => /^y(es)?$/i.test(a);

console.log(bold('\nOpenPresence — all-in-one setup'));
console.log(dim('local, private, human-approved. This gets everything ready.\n'));

// ---- 1. Node + npm --------------------------------------------------------
step('Checking Node.js and npm');
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error(
    `\n${yellow('Node ' + process.versions.node)} is too old — OpenPresence needs Node 24+ (it uses the built-in node:sqlite, which is stable/unflagged only from Node 24).\n` +
      `Install the latest LTS from https://nodejs.org and re-run setup.`,
  );
  process.exit(1);
}
ok(`Node ${process.versions.node}`);
if (!DRY && !has('npm')) {
  console.error('npm was not found on PATH, though Node is present. Reinstall Node from https://nodejs.org (it bundles npm).');
  process.exit(1);
}
ok('npm present');

// ---- 2. Dependencies ------------------------------------------------------
step('Installing project dependencies');
try {
  run('npm install');
  ok('node modules installed');
} catch {
  console.error('\nnpm install failed — scroll up for the error, fix it, and re-run setup.');
  process.exit(1);
}

// ---- 3. Browser engines ---------------------------------------------------
step('Installing the browser engine (Playwright)');
try {
  run('npx playwright install chromium');
  ok('Chromium installed');
} catch {
  console.error('\nCould not install the Chromium engine. Check your network and re-run setup.');
  process.exit(1);
}
// Real Google Chrome makes each account launch with a genuine Chrome identity
// (channel:'chrome') instead of bundled Chromium. Best-effort — we fall back.
if (tryRun('npx playwright install chrome')) {
  ok('Google Chrome channel installed');
} else {
  warn('Could not install the Chrome channel — accounts will use bundled Chromium. That works fine.');
}

// ---- 4. Environment file --------------------------------------------------
step('Setting up your configuration (.env)');
if (DRY) {
  info('(dry-run) would create .env from .env.example if missing');
} else if (!existsSync('.env')) {
  if (existsSync('.env.example')) {
    copyFileSync('.env.example', '.env');
    ok('Created .env from .env.example');
  } else {
    warn('.env.example is missing — starting with built-in defaults (that is OK for local use).');
  }
} else {
  ok('.env already exists — left as is');
}

// ---- 5. Claude Code CLI (drafting engine) ---------------------------------
step('Setting up Claude Code (the drafting engine)');
if (!has('claude')) {
  info('Claude Code CLI not found — attempting install (npm -g @anthropic-ai/claude-code)…');
  tryRun('npm install -g @anthropic-ai/claude-code');
}
if (!has('claude') && !DRY) {
  warn('Claude Code CLI still not on PATH.');
  console.log(
    `  ${cyan('→')} Install it, then re-run setup:\n` +
      `      ${isWin ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash'}\n` +
      `    or set ${bold('CLAUDE_BIN')} in .env to the full path of the ${bold('claude')} binary.`,
  );
} else if (DRY) {
  info('(dry-run) would verify Claude Code is installed and logged in');
} else {
  ok('Claude Code CLI found');
  info('Verifying it is logged in (this runs one tiny prompt)…');
  // ONE command string, not args + shell — passing an args array with shell:true is
  // DEP0190 (Node concatenates them unescaped) and prints a deprecation warning mid
  // install. Keep the probe prompt a single bare word so there is nothing to quote,
  // which also sidesteps cmd.exe's nested-quote rules on Windows. shell is required
  // on Windows regardless: `claude` is a .cmd shim that spawn can't exec directly.
  const probe = spawnSync('claude -p ping --output-format json', {
    shell: true,
    timeout: 40000,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const loggedIn = probe.status === 0 && typeof probe.stdout === 'string' && probe.stdout.includes('"result"');
  if (loggedIn) {
    ok('Claude Code is logged in and responding');
  } else {
    warn('Claude Code is installed but not logged in yet (a one-time step).');
    console.log(`  ${cyan('→')} Log in with your Claude subscription — drafting uses it, not a metered API key.`);
    // Only offer to launch the interactive CLI from a real terminal; otherwise
    // just guide, so a non-interactive/CI run never hangs waiting on a TUI.
    const go = tty ? await ask(`    Open the Claude login now? ${dim('[Y/n]')} `, 'y') : 'n';
    if (yes(go)) {
      console.log(dim('\n  Launching Claude — complete the login in your browser, then exit Claude (Ctrl-C) to continue.\n'));
      tryRun('claude', { shell: isWin });
      info('Back in setup. If you finished logging in, drafting will work; if not, run `claude` again anytime.');
    } else {
      info('Run `claude` once and complete the login before drafting.');
    }
  }
}

// ---- 6. Background runner (pm2) -------------------------------------------
// Installed up front so "Move to running in background" / "Start at login"
// (Settings → Running & startup) just work. Best-effort: it's only needed for
// background mode, so a failure here never blocks the install.
step('Setting up the background runner (pm2)');
if (DRY) {
  info('(dry-run) would install pm2 globally (npm install -g pm2)');
} else if (has('pm2')) {
  ok('pm2 already installed');
} else {
  info('Installing pm2 — it powers "Run in background" and "Start at login"…');
  if (tryRun('npm install -g pm2') && has('pm2')) {
    ok('pm2 installed');
  } else {
    warn('Could not install pm2 — everything else still works.');
    console.log(`  ${cyan('→')} Install it later with ${bold('npm install -g pm2')} (or use the Install pm2 button in Settings → Running & startup) if you want background mode.`);
  }
}

// ---- 7. Done --------------------------------------------------------------
// `npm start`, NOT `npm run dev`. dev is the tsx file-WATCHER: it's for editing the
// code, and background mode refuses to run under it (the watcher fights pm2 for the port).
step('All set');
console.log(`\n${green(bold('OpenPresence is ready.'))}`);
console.log(`  Start it any time with:  ${bold('npm start')}`);
console.log(`  Then open:               ${cyan('http://localhost:4177')}`);
console.log(dim(`  (Working on the code? ${bold('npm run dev')} adds a file-watcher. Want it to keep`));
console.log(dim(`   running after you close the terminal? ${bold('npm run bg')}, or Settings → Running & startup.)\n`));

const launch = await ask(`Start OpenPresence now? ${dim('[Y/n]')} `, AUTO_YES ? 'n' : 'y');
if (yes(launch) && !DRY) {
  console.log(dim('\nStarting…  (Ctrl-C to stop)\n'));
  try {
    run('npm start');
  } catch {
    /* user Ctrl-C'd, or it exited — nothing to do */
  }
} else {
  console.log(dim('When you are ready:  npm start\n'));
}
