import { db } from './db.js';
import { config } from './config.js';

// App-level settings, DB-backed so the web UI can change them at runtime.
export interface Settings {
  model: string; // '' = inherit Claude Code's default, else a model id/alias
  rankingModel: string; // '' = use `model`; a cheaper model for radar selection
  autoScan: boolean;
  autoScanMinutes: number;
  autoMonitor: boolean;
  autoMonitorMinutes: number;
  activityAwareScan: boolean; // scan more in the account's observed active hours
  autoDetectPosted: boolean; // watch your account for replies/posts you actually made, auto-track them
  resumeSessions: boolean; // relaunch logged-in browser sessions after a restart
  notifications: boolean;
  paused: boolean;
  topK: number; // radar picks per scan (4-12): how many of the candidates the ranking call returns as picks
}

const DEFAULTS: Settings = {
  model: config.claude.model || 'claude-opus-5', // pinned to Opus 5 by default (best-quality tier)
  rankingModel: '', // '' = same as model; set e.g. 'claude-haiku-4-5' to cheapen selection
  autoScan: false,
  autoScanMinutes: 20,
  autoMonitor: false,
  autoMonitorMinutes: 15,
  activityAwareScan: false,
  autoDetectPosted: true,
  resumeSessions: true,
  notifications: true,
  paused: false,
  topK: 6, // the old hard-coded pick count; raise it to see more per scan (a longer ranking call)
};

// A model id/alias is a bounded token — never let arbitrary text reach the CLI
// argv (it is spawned through a shell on Windows). '' is allowed (inherit default).
const MODEL_RE = /^[A-Za-z0-9._:-]{0,64}$/;
const MODEL_KEYS = new Set<keyof Settings>(['model', 'rankingModel']);
export function isValidModel(v: string): boolean {
  return MODEL_RE.test(v);
}

function raw(key: string): string | null {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return r ? r.value : null;
}

export function all(): Settings {
  const out = { ...DEFAULTS } as unknown as Record<string, unknown>;
  for (const key of Object.keys(DEFAULTS)) {
    const v = raw(key);
    if (v == null) continue;
    const d = (DEFAULTS as unknown as Record<string, unknown>)[key];
    if (typeof d === 'boolean') out[key] = v === 'true' || v === '1';
    else if (typeof d === 'number') {
      const n = Number(v);
      if (Number.isFinite(n)) out[key] = n;
    } else out[key] = v;
  }
  return out as unknown as Settings;
}

// Scan/monitor cadences below this drain the Max quota; enforce it at the
// storage boundary so a direct PUT can't persist junk either.
const MIN_MINUTES = 5;
const MINUTE_KEYS = new Set<keyof Settings>(['autoScanMinutes', 'autoMonitorMinutes']);

export function update(patch: Partial<Settings>): Settings {
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULTS)) continue;
    // Reject a model value that isn't a bounded token — it must not reach argv.
    if (MODEL_KEYS.has(k as keyof Settings) && !isValidModel(String(v))) continue;
    let val: unknown = v;
    if (MINUTE_KEYS.has(k as keyof Settings)) {
      const n = Number(v);
      val = Number.isFinite(n) ? Math.max(MIN_MINUTES, Math.floor(n)) : (DEFAULTS as unknown as Record<string, number>)[k];
    }
    // Picks per scan: bounded so a stray value can't ask the ranking call for 0 (nothing
    // ever surfaces) or 100 (a prompt the 1..n numbering guard can't keep reliable).
    if (k === 'topK') {
      const n = Number(v);
      val = Number.isFinite(n) ? Math.min(12, Math.max(4, Math.floor(n))) : DEFAULTS.topK;
    }
    up.run(k, typeof val === 'boolean' ? (val ? 'true' : 'false') : String(val));
  }
  return all();
}

export function getModel(): string {
  const m = raw('model');
  const v = m == null ? DEFAULTS.model : m;
  return isValidModel(v) ? v : ''; // defense-in-depth: never hand argv an unvalidated value
}

/** The model for radar SELECTION (cheaper is fine); falls back to the draft model. */
export function getRankingModel(): string {
  const m = raw('rankingModel');
  const v = (m == null ? DEFAULTS.rankingModel : m) || getModel();
  return isValidModel(v) ? v : '';
}
