import { DatabaseSync } from 'node:sqlite';
import { config, type Platform } from './config.js';

// Node 24 ships SQLite built in (node:sqlite) — no native compilation, no build
// toolchain. That keeps the app trivially installable on Windows.
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS accounts (
    id            TEXT PRIMARY KEY,
    platform      TEXT NOT NULL,
    handle        TEXT NOT NULL,
    display       TEXT,
    transport     TEXT NOT NULL DEFAULT 'api',
    persona       TEXT NOT NULL DEFAULT '',
    config        TEXT NOT NULL DEFAULT '{}',
    status        TEXT NOT NULL DEFAULT 'connected',
    created_at    TEXT NOT NULL
  );

  -- Plain activity log: what happened, especially in the background. This used to be
  -- hash-chained for tamper-EVIDENCE, but on a single-user local tool you own the
  -- SQLite file (and the chain algorithm), so it protected the log from you and
  -- nobody else. The chain is gone; it's a log, not an audit trail. Pruned by
  -- maintenance().
  --
  -- prev_hash/hash are RETIRED but deliberately KEPT. Dropping them would be an
  -- irreversible, backward-INCOMPATIBLE migration, and this app rolls CODE back
  -- (e.g. checking out an older commit) without rolling the DATABASE back — so older code would land on a
  -- schema it can't INSERT into ("no such column: hash"). Retired columns stay put and
  -- simply stop carrying meaning, exactly like tracked.tone / promo / affiliations.
  CREATE TABLE IF NOT EXISTS audit_log (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ts            TEXT NOT NULL,
    actor         TEXT NOT NULL,
    action        TEXT NOT NULL,
    entity        TEXT,
    entity_id     TEXT,
    detail        TEXT,
    prev_hash     TEXT,
    hash          TEXT NOT NULL DEFAULT ''
  );

  -- Replies you told us you posted, and how they performed over time.
  CREATE TABLE IF NOT EXISTS tracked (
    id            TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    platform      TEXT NOT NULL,
    subreddit     TEXT,
    target_ref    TEXT,   -- what you replied to (post/comment)
    target_url    TEXT,
    your_ref      TEXT,    -- your reply, if known (fullname / uri / id)
    your_url      TEXT,
    draft_text    TEXT,    -- what we suggested
    posted_text   TEXT,    -- what you actually posted (may be edited)
    posted_at     TEXT NOT NULL,
    posted_hour   INTEGER, -- local hour 0-23, for timing analysis
    last_score    INTEGER NOT NULL DEFAULT 0,
    last_replies  INTEGER NOT NULL DEFAULT 0,
    last_checked  TEXT
  );
  CREATE TABLE IF NOT EXISTS track_samples (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    tracked_id    TEXT NOT NULL REFERENCES tracked(id) ON DELETE CASCADE,
    ts            TEXT NOT NULL,
    score         INTEGER NOT NULL,
    replies       INTEGER NOT NULL
  );
  -- Posts already surfaced in a prior scan (for "new since last scan").
  CREATE TABLE IF NOT EXISTS seen_posts (
    account_id    TEXT NOT NULL,
    post_ref      TEXT NOT NULL,
    seen_at       TEXT NOT NULL,
    PRIMARY KEY (account_id, post_ref)
  );
  -- Cached subreddit rules so drafts respect them.
  CREATE TABLE IF NOT EXISTS subreddit_rules (
    subreddit     TEXT PRIMARY KEY,
    rules         TEXT NOT NULL,
    fetched_at    TEXT NOT NULL
  );
  -- Observed subreddit activity per scan (for honest timing).
  CREATE TABLE IF NOT EXISTS activity_samples (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    account_id    TEXT NOT NULL,
    ts            TEXT NOT NULL,
    hour          INTEGER NOT NULL,
    fresh         INTEGER NOT NULL,   -- posts younger than 2h in the scan
    posts         INTEGER NOT NULL
  );

  -- App-level settings (model, automation intervals, toggles).
  CREATE TABLE IF NOT EXISTS settings (
    key           TEXT PRIMARY KEY,
    value         TEXT NOT NULL
  );

  -- The queue/feed: opportunities and pending replies produced by background
  -- automation, waiting for human review.
  CREATE TABLE IF NOT EXISTS queue (
    id            TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    platform      TEXT NOT NULL,
    kind          TEXT NOT NULL,            -- 'opportunity' | 'reply'
    subreddit     TEXT,
    target_ref    TEXT,
    target_url    TEXT,
    comment_ref   TEXT,
    comment_author TEXT,
    title         TEXT,
    context_text  TEXT,
    reason        TEXT,
    draft_text    TEXT,
    status        TEXT NOT NULL DEFAULT 'new',   -- 'new' | 'done' | 'dismissed'
    created_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_queue_status ON queue (account_id, status, created_at);

  -- Knowledge base: documents/notes that ground Claude's drafts (replies AND
  -- new posts). account_id NULL = a GLOBAL doc shared by every account; a set
  -- account_id scopes the doc to that one account. enabled=0 keeps a doc around
  -- without feeding it into prompts.
  CREATE TABLE IF NOT EXISTS knowledge (
    id            TEXT PRIMARY KEY,
    account_id    TEXT REFERENCES accounts(id) ON DELETE CASCADE,
    title         TEXT NOT NULL DEFAULT '',
    content       TEXT NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_knowledge_account ON knowledge (account_id, enabled);

  -- "New posts": which proven source posts have been reworded (and, once posted,
  -- the resulting repost) so the picker can flag "already reworked" and the repost's
  -- performance can feed the learning loop. UNIQUE(source) upserts the latest reword.
  CREATE TABLE IF NOT EXISTS reposts (
    id            TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    source_ref    TEXT NOT NULL,   -- t3_ of the proven source post
    source_sub    TEXT,
    target_sub    TEXT,
    title         TEXT,
    text          TEXT,
    your_ref      TEXT,            -- your posted repost (t3_), once marked posted
    your_url      TEXT,
    created_at    TEXT NOT NULL,
    posted_at     TEXT,
    UNIQUE (account_id, source_ref)
  );
`);

// Per-account observed metadata (karma, age) — harvested from
// the live logged-in session, shown on the account card. shadow_status is RETIRED (kept, unused).
db.exec(`
  CREATE TABLE IF NOT EXISTS account_meta (
    account_id    TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    karma         INTEGER,
    age_days      REAL,
    shadow_status TEXT,          -- RETIRED: no longer read or written
    checked_at    TEXT
  );

  -- What this account has ALREADY told the world about itself, learned from its own
  -- public history. The in-thread [YOU] chain only helps in threads the account has
  -- already spoken in; this covers the rest (most Radar picks), and is the only thing
  -- that keeps facts consistent ACROSS threads.
  --
  -- The status column is the point: a profile colours EVERY draft, so it is never
  -- applied on inference alone. Learning writes a 'draft' the human edits and
  -- approves; only an 'approved' profile ever reaches a prompt.
  CREATE TABLE IF NOT EXISTS account_profile (
    account_id    TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    facts         TEXT NOT NULL DEFAULT '',   -- durable things they've SAID about themselves
    voice         TEXT NOT NULL DEFAULT '',   -- how they actually write (evidence, not aspiration)
    status        TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'approved'
    learned_at    TEXT,
    sample_n      INTEGER NOT NULL DEFAULT 0  -- how many of their own items it read (provenance)
  );
  -- Claude usage per account per LOCAL day, summed from what the CLI reports on each
  -- headless call (usage.{input,output}_tokens + total_cost_usd). NOT a quota gauge —
  -- the CLI can't report remaining Max cap headlessly (that % is TUI-only) — but a real
  -- "how hard you've driven it" figure to pace the weekly subscription cap by hand.
  CREATE TABLE IF NOT EXISTS usage_daily (
    account_id    TEXT NOT NULL,   -- NOT a FK: usage outlives an account for honest history
    day           TEXT NOT NULL,   -- YYYY-MM-DD, local time
    calls         INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_usd      REAL    NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, day)
  );
`);

// The ONLY error a guarded additive ALTER is allowed to swallow: the column is already
// there. A bare `catch {}` also hides a locked / disk-full / corrupt DB, letting the app
// boot on a half-migrated schema and fail later at an unrelated query, far from the cause.
export function isDuplicateColumnError(msg: string): boolean {
  return /duplicate column name|already exists/i.test(msg);
}

// Additive column migrations. ALTER throws if the column already exists, so each
// is guarded — idempotent across any prior schema version. (New DBs run the base
// CREATEs above, then these ADD the extra columns; old DBs get only what's missing.)
for (const alter of [
  `ALTER TABLE accounts ADD COLUMN config TEXT NOT NULL DEFAULT '{}'`,
  // The live post/comment we replied to — re-read at track time so we store what
  // was ACTUALLY on Reddit when posted, not a possibly-stale copied draft.
  `ALTER TABLE tracked ADD COLUMN target_title TEXT`,
  `ALTER TABLE tracked ADD COLUMN target_text TEXT`,
  `ALTER TABLE tracked ADD COLUMN target_author TEXT`,
  // Learning-loop signals: how heavily you rewrote our draft, and whether the thing
  // got removed.
  `ALTER TABLE tracked ADD COLUMN edit_ratio REAL`,
  // RETIRED columns — nothing reads or writes these any more (`tone`: we no longer ask
  // which tone you kept; `promo`/`affiliations`: the promo-disclosure machinery is gone).
  // The ALTERs stay so existing DBs keep a stable schema; new rows just leave them at
  // their defaults.
  `ALTER TABLE tracked ADD COLUMN tone TEXT`,
  `ALTER TABLE tracked ADD COLUMN removed INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE tracked ADD COLUMN promo INTEGER NOT NULL DEFAULT 0`,
  // Persisted per-subreddit house-style voice profile (accumulated across scans).
  `ALTER TABLE subreddit_rules ADD COLUMN voice_profile TEXT`,
  `ALTER TABLE subreddit_rules ADD COLUMN voice_at TEXT`,
  // RETIRED (see above): the affiliations/promo feature was removed.
  `ALTER TABLE accounts ADD COLUMN affiliations TEXT NOT NULL DEFAULT ''`,
  // Freshness fields so the queue can prioritize and expire by reply window.
  `ALTER TABLE queue ADD COLUMN reply_window REAL`,
  `ALTER TABLE queue ADD COLUMN age_hours REAL`,
  // Full post snapshot (JSON) + near-duplicate signal, so a queued opportunity can
  // render the same why-metrics/freshness/dup% Radar shows and rebuild draft context.
  `ALTER TABLE queue ADD COLUMN post_json TEXT`,
  `ALTER TABLE queue ADD COLUMN dup_pct INTEGER`,
  // The conversation above the target (ChainItem[]) captured at produce time, so an
  // Inbox item drafts with the real thread even hours later or with no live session.
  // Its own column, NOT folded into post_json (that blob has a documented RadarPost
  // contract the client parses) and NOT replacing context_text (that stays as the
  // legacy fallback — retire in place, never rewrite).
  `ALTER TABLE queue ADD COLUMN chain_json TEXT`,
  // Repair: an earlier build DROPped these retired columns, which broke any older
  // code still writing them ("no such column: hash") — a rollback-hostile migration.
  // Put them back (with a DEFAULT so a writer may omit them). No-ops when present.
  `ALTER TABLE audit_log ADD COLUMN prev_hash TEXT`,
  `ALTER TABLE audit_log ADD COLUMN hash TEXT NOT NULL DEFAULT ''`,
]) {
  try {
    db.exec(alter);
  } catch (e) {
    // Expected: the column is already present. Anything else (locked/full/corrupt) must
    // surface now, not silently boot a half-migrated schema.
    if (!isDuplicateColumnError((e as Error).message || '')) throw e;
  }
}

// Forward-only migration runner keyed on PRAGMA user_version, for changes that a
// guarded ALTER can't express (renames, backfills, indexes). The additive columns
// above are already idempotent, so the baseline is stamped to 1; future structural
// migrations append to this list at their version index.
const MIGRATIONS: Array<() => void> = [
  // v1: baseline (schema established by the CREATEs + guarded ALTERs above).
  () => {
    db.exec('CREATE INDEX IF NOT EXISTS idx_tracked_account ON tracked (account_id, subreddit)');
  },
];
{
  const cur = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  for (let v = cur; v < MIGRATIONS.length; v++) {
    // Body + version bump in ONE transaction: a crash between them used to re-run the
    // migration on the next boot (a backfill would double-apply). SQLite makes DDL and
    // `PRAGMA user_version` transactional, so a failure rolls back to a clean prior state.
    db.exec('BEGIN');
    try {
      MIGRATIONS[v]!();
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

/** How many activity-log rows to keep. The view shows the last 100; this leaves
 *  plenty of history while stopping an append-only table from growing forever. */
const ACTIVITY_KEEP = 2000;
/** Append-only sample/tracking tables have no natural bound. Their data is only useful
 *  fresh (timing patterns, recent-scan novelty, a reply's early score curve), so age
 *  them out. Generous windows — this is a growth ceiling, not a feature limit. */
const SEEN_POSTS_DAYS = 45; // "new since last scan" only needs the recent past
const ACTIVITY_SAMPLE_DAYS = 120; // active-hours histogram
const TRACK_SAMPLE_DAYS = 30; // a comment's score is settled well inside a month
const TERMINAL_QUEUE_DAYS = 30; // dismissed/expired rows kept only as a de-dup memory

/** Periodic DB maintenance: prune append-only tables, bound the WAL, refresh plans.
 *  Only `audit_log` was pruned before; `seen_posts` (read on EVERY scan), the sample
 *  tables, and terminal queue rows grew without limit and slowly taxed a long-running
 *  instance. Each prune is independent + best-effort so one failure can't block the rest. */
export function maintenance(): void {
  const iso = (days: number) => new Date(Date.now() - days * 864e5).toISOString();
  const prune = (sql: string, arg?: string) => {
    try {
      arg === undefined ? db.exec(sql) : db.prepare(sql).run(arg);
    } catch {
      /* best-effort — a locked table this tick prunes next tick */
    }
  };
  prune(`DELETE FROM audit_log WHERE id <= (SELECT MAX(id) - ${ACTIVITY_KEEP} FROM audit_log)`);
  prune('DELETE FROM seen_posts WHERE seen_at < ?', iso(SEEN_POSTS_DAYS));
  prune('DELETE FROM activity_samples WHERE ts < ?', iso(ACTIVITY_SAMPLE_DAYS));
  prune('DELETE FROM track_samples WHERE ts < ?', iso(TRACK_SAMPLE_DAYS));
  // Terminal queue rows only linger so a dismissed/expired target isn't re-queued; once
  // old enough that Reddit thread is long dead, the memory is moot. 'new'/'done' stay.
  prune("DELETE FROM queue WHERE status IN ('dismissed', 'expired') AND created_at < ?", iso(TERMINAL_QUEUE_DAYS));
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA optimize');
  } catch {
    /* best-effort */
  }
}

export interface AccountRow {
  id: string;
  platform: Platform;
  handle: string;
  display: string | null;
  persona: string;
  config: string;
  status: string;
  created_at: string;
}

/** Short random id without external deps. */
export function newId(prefix: string): string {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  const b64 = Buffer.from(bytes).toString('base64url');
  return `${prefix}_${b64}`;
}
