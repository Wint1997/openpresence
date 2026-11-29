import { db } from './db.js';

// A plain activity log: what the app did, especially in the background (auto-scan,
// monitor, detect, errors), so you can see what happened while you were away without
// tailing logs. This was an "audit log" with a SHA-256 chain so post-hoc edits were
// detectable — which made sense for the multi-account compliance tool the design doc
// imagined, and none here: single-user and local, you own the SQLite file AND the
// chaining algorithm, so the chain only ever protected the log from you and there was
// nobody to show it to. The chain, its verifier, and the audit framing are gone.
//
// TWO deliberate leftovers, both load-bearing for COMPATIBILITY — not oversights:
//   • the table is still physically named `audit_log`, and
//   • prev_hash/hash are still written (as '').
// Renaming the table or dropping those columns would be a backward-INCOMPATIBLE
// migration: CODE can be rolled back (e.g. checking out an older commit)
// while nothing rolls the DATABASE back. Older code would
// then hit "no such table/column" on every write — which is exactly the outage this
// already caused once. `hash` is also NOT NULL with no DEFAULT on any database an
// older build created, so omitting it fails there. Writing '' works on every schema
// (original, repaired, fresh) and keeps old and new code interoperable on one file.
export function logActivity(action: string, opts: { actor?: string; entity?: string; entityId?: string; detail?: unknown } = {}): void {
  db.prepare(
    `INSERT INTO audit_log (ts, actor, action, entity, entity_id, detail, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, '', '')`,
  ).run(new Date().toISOString(), opts.actor ?? 'user', action, opts.entity ?? null, opts.entityId ?? null, opts.detail === undefined ? null : JSON.stringify(opts.detail));
}

export function recentActivity(limit = 100): unknown[] {
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
}
