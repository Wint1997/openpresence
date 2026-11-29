import { createHash } from 'node:crypto';
import { db } from './db.js';

// Append-only-by-convention log with optional hash-chaining so post-hoc edits
// are *detectable*. This is not tamper-proof — the user owns the SQLite file —
// but it makes silent rewriting of history visible.
export function audit(
  action: string,
  opts: { actor?: string; entity?: string; entityId?: string; detail?: unknown } = {},
): void {
  const ts = new Date().toISOString();
  const prev = db
    .prepare('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1')
    .get() as { hash: string } | undefined;
  const prevHash = prev?.hash ?? '';
  const actor = opts.actor ?? 'user';
  const detail = opts.detail === undefined ? null : JSON.stringify(opts.detail);
  const hash = createHash('sha256')
    .update(`${prevHash}|${ts}|${actor}|${action}|${opts.entity ?? ''}|${opts.entityId ?? ''}|${detail ?? ''}`)
    .digest('hex');
  db.prepare(
    `INSERT INTO audit_log (ts, actor, action, entity, entity_id, detail, prev_hash, hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(ts, actor, action, opts.entity ?? null, opts.entityId ?? null, detail, prevHash, hash);
}

export function recentAudit(limit = 100): unknown[] {
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
}
