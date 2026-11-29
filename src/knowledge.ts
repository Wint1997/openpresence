import { db, newId } from './db.js';

// The knowledge base: user-supplied documents/notes that ground Claude's drafts.
// A doc is GLOBAL (account_id = null → shared by every account) or scoped to one
// account. Enabled docs for an account are gathered, relevance-ranked against
// the thing being drafted, and injected into the prompt up to a char budget so a
// big library can't blow past the model's useful context.

export interface KnowledgeRow {
  id: string;
  account_id: string | null;
  title: string;
  content: string;
  enabled: number; // 0 | 1
  created_at: string;
  updated_at: string;
}

/** Docs visible to an account: its own + all globals. Newest first.
 *  Omit accountId to list EVERY doc (for the management UI). */
export function list(accountId?: string | null, opts: { enabledOnly?: boolean } = {}): KnowledgeRow[] {
  const where: string[] = [];
  const params: (string | null)[] = [];
  if (accountId !== undefined) {
    where.push('(account_id IS NULL OR account_id = ?)');
    params.push(accountId);
  }
  if (opts.enabledOnly) where.push('enabled = 1');
  const sql = `SELECT * FROM knowledge${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC`;
  return db.prepare(sql).all(...params) as unknown as KnowledgeRow[];
}

export function get(id: string): KnowledgeRow | undefined {
  return db.prepare('SELECT * FROM knowledge WHERE id = ?').get(id) as KnowledgeRow | undefined;
}

export function add(input: { accountId?: string | null; title?: string; content: string; enabled?: boolean }): KnowledgeRow {
  const content = (input.content ?? '').trim();
  if (!content) throw new Error('A knowledge document needs some content.');
  const id = newId('kb');
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO knowledge (id, account_id, title, content, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.accountId ?? null, (input.title ?? '').trim(), content, input.enabled === false ? 0 : 1, now, now);
  return get(id)!;
}

export function update(id: string, patch: { title?: string; content?: string; enabled?: boolean; accountId?: string | null }): KnowledgeRow {
  const row = get(id);
  if (!row) throw new Error('Knowledge document not found.');
  const title = patch.title !== undefined ? patch.title.trim() : row.title;
  const content = patch.content !== undefined ? patch.content.trim() : row.content;
  if (!content) throw new Error('A knowledge document needs some content.');
  const enabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled;
  const accountId = patch.accountId !== undefined ? patch.accountId : row.account_id;
  db.prepare('UPDATE knowledge SET title = ?, content = ?, enabled = ?, account_id = ?, updated_at = ? WHERE id = ?').run(
    title,
    content,
    enabled,
    accountId,
    new Date().toISOString(),
    id,
  );
  return get(id)!;
}

export function remove(id: string): void {
  db.prepare('DELETE FROM knowledge WHERE id = ?').run(id);
}

/** Lowercase word tokens (length ≥ 3). */
function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
}

/** Split a doc into ~500-char passages on paragraph/sentence boundaries, so a
 *  long doc contributes only its RELEVANT passage instead of a mid-sentence cut. */
function chunkDoc(d: KnowledgeRow, size = 500): { title: string; text: string }[] {
  const title = d.title || '';
  const content = d.content.trim();
  if (content.length <= size) return [{ title, text: content }];
  const units = content.split(/\n{2,}|(?<=[.!?])\s+(?=[A-Z0-9])/); // paragraphs, then sentences
  const chunks: { title: string; text: string }[] = [];
  let buf = '';
  for (const u of units) {
    if (buf && (buf.length + u.length + 1) > size) {
      chunks.push({ title, text: buf.trim() });
      buf = '';
    }
    buf += (buf ? ' ' : '') + u;
    while (buf.length > size * 1.5) {
      chunks.push({ title, text: buf.slice(0, size).trim() });
      buf = buf.slice(size);
    }
  }
  if (buf.trim()) chunks.push({ title, text: buf.trim() });
  return chunks;
}

/**
 * Build the knowledge-base block injected into a drafting prompt for `accountId`,
 * or '' if nothing is enabled. Docs are chunked into passages and ranked by BM25
 * against `query` (IDF-weighted + length-normalized — matches or beats embeddings
 * for exact/technical terms on a small local KB, with no pipeline), then packed
 * to a character budget. Ranking is ALWAYS applied so the most relevant material
 * leads; with no query, newest-first ordering is used.
 */
export function contextFor(accountId: string, opts: { query?: string; budget?: number } = {}): string {
  const budget = opts.budget ?? 6000;
  const docs = list(accountId, { enabledOnly: true });
  if (!docs.length) return '';

  const chunks = docs.flatMap((d) => chunkDoc(d));
  const q = tokenize(opts.query ?? '');
  let ordered = chunks;

  if (q.length) {
    // BM25 over the chunk corpus.
    const N = chunks.length;
    const docTokens = chunks.map((c) => tokenize(c.title + ' ' + c.text));
    const avgLen = docTokens.reduce((n, t) => n + t.length, 0) / (N || 1);
    const df = new Map<string, number>();
    for (const toks of docTokens) for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
    const k1 = 1.5;
    const b = 0.75;
    const qset = [...new Set(q)];
    ordered = chunks
      .map((c, i) => {
        const toks = docTokens[i]!;
        const tf = new Map<string, number>();
        for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
        let score = 0;
        for (const term of qset) {
          const f = tf.get(term) ?? 0;
          if (!f) continue;
          const idf = Math.log(1 + (N - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
          score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * (toks.length / (avgLen || 1))));
        }
        return { c, score };
      })
      .sort((a, b2) => b2.score - a.score)
      .map((x) => x.c);
  }

  const parts: string[] = [];
  let used = 0;
  for (const c of ordered) {
    if (used >= budget) break;
    let block = c.title ? `### ${c.title}\n${c.text}` : c.text;
    const remaining = budget - used;
    if (block.length > remaining) block = block.slice(0, Math.max(0, remaining - 1)) + '…';
    parts.push(block);
    used += block.length + 2;
  }
  return parts.join('\n\n');
}
