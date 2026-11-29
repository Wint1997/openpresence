import { db } from './db.js';

// Claude usage accounting. Every headless CLI call returns its own token counts +
// total_cost_usd in the --output-format json envelope (see claude.ts); we sum those per
// account per LOCAL day so the Accounts view can show how hard each account has driven
// the subscription today / this week.
//
// This is deliberately NOT sold as "quota remaining": the CLI exposes no such number
// headlessly (the /usage percentage is interactive-TUI-only), and on a Max plan the
// cost is notional (subscription, not metered). It's a self-pacing activity figure —
// "you've done a lot today, ease off" — not a fuel gauge.

export interface CallUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

// Local calendar day (not UTC) — the user pacing against a weekly cap thinks in their
// own days. Derived without Date formatting locale surprises.
function localDay(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Non-negative integer. NOT `| 0` — that truncates to int32 and wraps a token count
// above 2^31 negative; real counts never reach that, but the guard shouldn't be the
// thing that could.
const int = (n: number): number => Math.max(0, Math.floor(Number(n)) || 0);

/** Add one real Claude call's usage to today's row for this account. Best-effort:
 *  accounting must never break drafting, so a failure here is swallowed. */
export function record(accountId: string, u: CallUsage): void {
  if (!accountId) return;
  try {
    db.prepare(
      `INSERT INTO usage_daily (account_id, day, calls, input_tokens, output_tokens, cost_usd)
       VALUES (?, ?, 1, ?, ?, ?)
       ON CONFLICT(account_id, day) DO UPDATE SET
         calls = calls + 1,
         input_tokens = input_tokens + excluded.input_tokens,
         output_tokens = output_tokens + excluded.output_tokens,
         cost_usd = cost_usd + excluded.cost_usd`,
    ).run(accountId, localDay(), int(u.inputTokens), int(u.outputTokens), Math.max(0, u.costUsd || 0));
  } catch {
    /* usage accounting is never allowed to break a draft */
  }
}

export interface UsageWindow {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}
const ZERO: UsageWindow = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };

function sumSince(accountId: string, sinceDay: string): UsageWindow {
  const r = db
    .prepare(
      `SELECT COALESCE(SUM(calls),0) calls, COALESCE(SUM(input_tokens),0) input_tokens,
              COALESCE(SUM(output_tokens),0) output_tokens, COALESCE(SUM(cost_usd),0) cost_usd
         FROM usage_daily WHERE account_id = ? AND day >= ?`,
    )
    .get(accountId, sinceDay) as { calls: number; input_tokens: number; output_tokens: number; cost_usd: number } | undefined;
  if (!r) return { ...ZERO };
  return { calls: r.calls, inputTokens: r.input_tokens, outputTokens: r.output_tokens, costUsd: r.cost_usd };
}

/** Today + the trailing 7 local days for one account — the two windows the UI shows. */
export function forAccount(accountId: string): { today: UsageWindow; week: UsageWindow } {
  const now = new Date();
  const weekAgo = new Date(now.getTime() - 6 * 864e5); // inclusive 7-day window (today + 6)
  return { today: sumSince(accountId, localDay(now)), week: sumSince(accountId, localDay(weekAgo)) };
}

/** Reddit replies/posts YOU recorded as posted today, per account — the account-safety
 *  side of the meter (posting too much too fast from one account draws bans). Read from
 *  `tracked`, which is where a "Mark posted" lands. */
export function postsToday(accountId: string): number {
  const n = new Date();
  // Local midnight, expressed as the UTC instant posted_at (an ISO/UTC string) is stored in.
  const startLocal = new Date(n.getFullYear(), n.getMonth(), n.getDate(), 0, 0, 0, 0).toISOString();
  const r = db.prepare('SELECT COUNT(*) c FROM tracked WHERE account_id = ? AND posted_at >= ?').get(accountId, startLocal) as { c: number } | undefined;
  return r?.c ?? 0;
}
