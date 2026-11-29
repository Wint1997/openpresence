import 'dotenv/config';

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function str(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === '' ? fallback : raw;
}

function bool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return raw === '1' || raw.toLowerCase() === 'true';
}

export const config = {
  port: num('PORT', 4177),
  // Bind to loopback by default so the unauthenticated local API is never exposed
  // to the LAN. Override with HOST=0.0.0.0 only if you knowingly want that.
  host: str('HOST', '127.0.0.1'),
  dbPath: str('DB_PATH', './openpresence.db'),
  claude: {
    bin: str('CLAUDE_BIN', 'claude'),
    model: str('CLAUDE_MODEL', ''),
    // A single Claude Code CLI call carries ~40s of fixed startup + first-token
    // latency (Opus), and a radar scan drafts several replies in one call — so
    // 120s was too tight and timed out. 5 min covers the heaviest scan; fast
    // calls still return fast (this is only a ceiling).
    timeoutMs: num('CLAUDE_TIMEOUT_MS', 300_000),
    mock: bool('MOCK_CLAUDE', false),
  },
  guards: {
    draftMinIntervalMs: num('DRAFT_MIN_INTERVAL_MS', 1500),
  },
} as const;

export type Platform = 'reddit';
export const PLATFORMS: Platform[] = ['reddit'];
