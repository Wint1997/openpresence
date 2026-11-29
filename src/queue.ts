import { db, newId } from './db.js';

// The queue/feed: items produced by background automation (opportunities from
// auto-scan, pending replies from auto-monitor), waiting for human review.
export interface QueueItem {
  id: string;
  account_id: string;
  platform: string;
  kind: string; // 'opportunity' | 'reply'
  subreddit: string | null;
  target_ref: string | null;
  target_url: string | null;
  comment_ref: string | null;
  comment_author: string | null;
  title: string | null;
  context_text: string | null;
  reason: string | null;
  draft_text: string | null;
  reply_window: number | null;
  age_hours: number | null;
  post_json: string | null; // full RadarPost snapshot, for rich rendering + rewrite context
  chain_json: string | null; // ChainItem[] — the conversation above the target, for drafting
  dup_pct: number | null;
  status: string;
  created_at: string;
}

export interface QueueInput {
  accountId: string;
  platform: string;
  kind: 'opportunity' | 'reply';
  subreddit?: string | null;
  targetRef?: string | null;
  targetUrl?: string | null;
  commentRef?: string | null;
  commentAuthor?: string | null;
  title?: string | null;
  contextText?: string | null;
  reason?: string | null;
  draftText?: string | null;
  replyWindow?: number | null; // 0..1 at scan time — for freshness prioritization
  ageHours?: number | null; // post age at scan time — for expiry
  postJson?: string | null; // JSON.stringify of the RadarPost snapshot
  chainJson?: string | null; // JSON.stringify of the ChainItem[] conversation above the target
  dupPct?: number | null; // near-duplicate signal at scan time
}

/** Add an item unless the same target was ever queued (in ANY state) for this
 *  account. Once a target is a 'new' dup, or has been handled ('done'), set aside
 *  ('dismissed'), or aged out ('expired'), it is not re-queued. This deliberately
 *  matches the scan-time `queuedRefs` predicate — a scan already filters out every
 *  queued target before drafting, so any weaker rule here would be dead code and the
 *  two would disagree. Net effect: Dismiss is permanent (a set-aside opportunity
 *  stays gone), which is the same guarantee replies have always had. */
export function add(i: QueueInput): string | null {
  if (i.targetRef && seenTarget(i.accountId, i.targetRef)) return null;
  const id = newId('q');
  db.prepare(
    `INSERT INTO queue (id, account_id, platform, kind, subreddit, target_ref, target_url, comment_ref, comment_author, title, context_text, reason, draft_text, reply_window, age_hours, post_json, chain_json, dup_pct, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)`,
  ).run(
    id,
    i.accountId,
    i.platform,
    i.kind,
    i.subreddit ?? null,
    i.targetRef ?? null,
    i.targetUrl ?? null,
    i.commentRef ?? null,
    i.commentAuthor ?? null,
    i.title ?? null,
    i.contextText ?? null,
    i.reason ?? null,
    i.draftText ?? null,
    i.replyWindow ?? null,
    i.ageHours ?? null,
    i.postJson ?? null,
    i.chainJson ?? null,
    i.dupPct ?? null,
    new Date().toISOString(),
  );
  return id;
}

// How old the POST is right now, not when we scanned it. Every freshness value on a
// queued row was computed at scan time and has been decaying ever since; this is the
// one number the rest of the live view is rebuilt from.
//
// Prefer the snapshot's absolute createdAt. Rows queued before that field was stored
// fall back to scan-age + time-since-queued — the same arithmetic expireStale has
// always used, so old and new rows agree.
export function liveAgeHours(row: { age_hours: number | null; created_at: string; post_json?: string | null }): number | null {
  try {
    const created = JSON.parse(row.post_json || '{}')?.createdAt;
    if (created) {
      const h = (Date.now() - Date.parse(created)) / 3.6e6;
      if (Number.isFinite(h) && h >= 0) return Math.round(h * 10) / 10;
    }
  } catch {
    /* fall through to the scan-age estimate */
  }
  if (row.age_hours == null) return null;
  const elapsed = (Date.now() - Date.parse(row.created_at)) / 3.6e6;
  if (!Number.isFinite(elapsed)) return null;
  return Math.round((row.age_hours + Math.max(elapsed, 0)) * 10) / 10;
}

/** The reply window RIGHT NOW: scorePost's age × crowding formula (reddit-browser.ts)
 *  re-run with a live age, plus boostRising's floor. It is NOT an exact mirror: scorePost
 *  scales "crowded" to the subreddit (1.5× its median comments, floored at 30) and the
 *  snapshot doesn't carry that baseline, so this side uses the 30 floor for every sub —
 *  a big sub's item reads slightly more crowded here than on Radar, which errs toward
 *  "act sooner". Age dominates the term anyway: it alone zeroes the window at 4h.
 *
 *  The rising floor DOES have to match. Radar shows a rising post at ≥0.5 whatever its
 *  clock age (the feed itself says it's still open); without the same floor here, the
 *  identical 3.5h post read "window closed" the moment it was saved to the Inbox. */
export function liveReplyWindow(ageHours: number, numComments: number | null, isRising = false): number {
  const n = numComments ?? 0;
  const w = Math.max(0, 1 - ageHours / 4) * (n < 30 ? 1 : Math.max(0.2, 30 / n));
  return Math.round(Math.max(w, isRising ? 0.5 : 0) * 100) / 100;
}

// Velocity-projected staleness. A saved opportunity decays two ways: the post AGES (reply
// window closes at 4h — already recomputed live) AND the thread FILLS with comments (a new
// reply lands buried). We can't see new comments without a Reddit read, but we CAN estimate
// them from the comments/hour the thread was doing when scanned — free, and it's the number
// that was actually missing: a frozen scan count is why an hour-old Inbox item still read
// "fresh" after the thread had filled up.
const REPLY_WINDOW_MAX_H = 4; // matches scorePost / liveReplyWindow's age term
// The sub-blind crowd thresholds. scorePost scales "crowded" to the subreddit (its
// saturatedAbove is 80 with no baseline, up to 240 for a sub of megathreads) and the Radar
// stores the value it judged the post against as the snapshot's `crowdAbove`; these are the
// defaults for rows written before that field existed — see thresholds().
const PROJECTED_CROWDED = 80; // scorePost's SATURATED_ABOVE — badge the card "saturating"
const PROJECTED_BURIED = 120; // projected comments past which a reply is buried → auto-expire
const BURIED_OVER_CROWDED = PROJECTED_BURIED / PROJECTED_CROWDED; // 1.5: burial scales with crowding at the old ratio
// "Quiet and aging" — the slow-subreddit case: a post that's a few hours old with only a
// handful of comments isn't a fresh opportunity, it's a thread whose small audience already
// came and went (a reply lands where nobody's looking). Low comments means OPPORTUNITY when
// young and DEAD when old, so gate the removal on both: past QUIET_MAX_AGE_H AND under
// QUIET_CV comments/hour. A young quiet thread (audience may still arrive) and a still-busy
// old thread are both kept.
const QUIET_CV = 4; // comments/hour below which a thread has little live audience
const QUIET_MAX_AGE_H = 2.5; // a quiet thread older than this has exhausted its audience → stale
// Below this snapshot age the stored comments/hour is a count divided by MINUTES, not a
// pace: 4 comments at 3 minutes scans as "80/h", and projecting that forward marked the
// youngest RISING picks buried at ~1.5h — silently, unread, and `add` never re-queues a
// target it has seen. Under the floor the projection re-derives its velocity over half an
// hour, and the expiry rule treats the result as a hint for a Re-check, not as evidence.
const YOUNG_SNAPSHOT_H = 0.5;

/** The snapshot blob as an object — `{}` when absent or unparseable, so every reader can
 *  index it and fall through to its own "no signal" answer. */
function parseSnap(row: { post_json?: string | null }): Record<string, any> {
  try {
    const p = JSON.parse(row.post_json || '{}');
    return p && typeof p === 'object' ? p : {};
  } catch {
    return {};
  }
}

/** The crowd thresholds a row is judged against. A snapshot that carries `crowdAbove` (the
 *  per-sub saturatedAbove the Radar judged THIS post against) scales both lines from it;
 *  burial sits 1.5× above crowding, the old 120/80. A fixed 120 was the regression: a busy
 *  sub's pick chosen at 130 comments (its sub calls that mid-thread) was drafted and then
 *  expired on the very next Inbox read. Rows from before the field existed keep 120/80. */
function thresholds(snap: Record<string, any>): { crowdAbove: number; buriedAbove: number } {
  const c = snap.crowdAbove;
  if (typeof c === 'number' && Number.isFinite(c) && c > 0) return { crowdAbove: c, buriedAbove: Math.round(BURIED_OVER_CROWDED * c) };
  return { crowdAbove: PROJECTED_CROWDED, buriedAbove: PROJECTED_BURIED };
}

/** The burial line for one row — for a caller holding a LIVE count (the Re-check routes) to
 *  pass into isBuried, so a real read is judged by the same per-sub line as the projection. */
export function buriedAboveFor(row: { post_json?: string | null }): number {
  return thresholds(parseSnap(row)).buriedAbove;
}

/** A row's comment-count projection: the count NOW (`projected`), whether that number may
 *  be acted on (`trusted` — the snapshot was at least YOUNG_SNAPSHOT_H old), the stored
 *  pace taken at face value (`raw`), and the thresholds the projection is measured against
 *  (so the card's badge and the expiry rule read ONE resolved line). `raw` is never used for
 *  expiry; it exists so liveView can say "if this thread kept the pace we saw, it's crowded
 *  by now — re-check", which is exactly the information the floor throws away. */
function projection(
  row: { post_json?: string | null },
  liveAge: number | null,
): { projected: number; raw: number; trusted: boolean; crowdAbove: number; buriedAbove: number } | null {
  if (liveAge == null) return null;
  const s = parseSnap(row);
  if (typeof s.numComments !== 'number' || typeof s.commentVelocity !== 'number' || typeof s.ageHours !== 'number') return null;
  const sinceScan = Math.max(0, Math.min(liveAge - s.ageHours, REPLY_WINDOW_MAX_H));
  const trusted = s.ageHours >= YOUNG_SNAPSHOT_H;
  const cv = trusted ? s.commentVelocity : s.numComments / Math.max(s.ageHours, YOUNG_SNAPSHOT_H);
  return {
    projected: Math.round(s.numComments + cv * sinceScan),
    raw: Math.round(s.numComments + s.commentVelocity * sinceScan),
    trusted,
    ...thresholds(s),
  };
}

/** Estimate a thread's comment count NOW: the scan-time count plus the comments/hour it was
 *  doing then, over the time SINCE that scan (the post aged from snap.ageHours to liveAge).
 *  Linear but capped at the reply-window horizon so a fast thread can't project to infinity;
 *  deliberately conservative (real threads decelerate). A snapshot younger than
 *  YOUNG_SNAPSHOT_H gets its velocity re-derived over a floored denominator (see there).
 *  Returns null without the snapshot's commentVelocity/ageHours — legacy rows then fall
 *  back to the scan count, unchanged. */
export function projectedComments(row: { post_json?: string | null }, liveAge: number | null): number | null {
  return projection(row, liveAge)?.projected ?? null;
}

function scanCount(row: { post_json?: string | null }): number | null {
  const n = parseSnap(row).numComments;
  return typeof n === 'number' ? n : null;
}

/** Best current estimate of a thread's comment count: the velocity projection when we have
 *  the signal, else the scan-time count. So the freshness window and every expiry rule read
 *  ONE number, and legacy rows (no velocity) still get a count to reason about. */
export function liveComments(row: { post_json?: string | null }, liveAge: number | null): number | null {
  return projectedComments(row, liveAge) ?? scanCount(row);
}

/** Expire opportunities whose reply window has effectively closed. Two independent closers,
 *  either of which removes an item — recoverably (status 'expired', not deleted): the post
 *  AGED past the reply window, or the thread is PROJECTED to be so crowded a new reply is
 *  buried. Replies (follow-ups to you) are conversations, not time-boxed, so they're never
 *  auto-expired.
 *
 *  The three closers (all in isBuried, on the live comment count): the post aged past the
 *  reply window (4h is not a taste call — replyWindow is max(0, 1 - ageHours/4), exactly zero
 *  at 4h); the thread is PROJECTED so crowded a reply is buried; or the post is quiet AND
 *  aging (the slow-subreddit case — its small audience is gone). The projection is free (no
 *  Reddit read) and conservative; a live Re-check confirms with the real count.
 *
 *  Computed in JS, not one SQL UPDATE, because the projection reuses liveAgeHours' same
 *  createdAt-else-scan-age preference — keeping the card and the expiry rule reading ONE
 *  number. (They used to diverge: a Save-to-Inbox from an hours-old Radar tab showed
 *  'late · window 0' on the card while a scan-age-only SQL rule kept it alive for hours.) */
export function expireStale(maxEffectiveAgeH = REPLY_WINDOW_MAX_H): void {
  const rows = db
    .prepare("SELECT id, age_hours, created_at, post_json FROM queue WHERE status = 'new' AND kind = 'opportunity'")
    .all() as unknown as { id: string; age_hours: number | null; created_at: string; post_json: string | null }[];
  const expired: string[] = [];
  for (const r of rows) {
    const age = liveAgeHours(r);
    if (age == null) continue; // no age basis — leave it (matches the old ELSE NULL, never expired)
    if (age > maxEffectiveAgeH) {
      expired.push(r.id);
      continue;
    }
    // A young snapshot's projection is a guess, not evidence (see YOUNG_SNAPSHOT_H), and
    // expiring on it removed the youngest RISING picks before anyone read them. Those rows
    // leave only on the age cap above; liveView flags them "may be crowded" so the human
    // Re-checks with a real read instead of the scheduler guessing.
    const p = projection(r, age);
    if (p && !p.trusted) continue;
    // With a comment count, apply the full rule (crowding + quiet-aging); without one (a
    // snapshot-less legacy row), only the age cap — those rows behave as before.
    const scanN = scanCount(r);
    const nNow = p ? p.projected : scanN;
    if (nNow == null) continue;
    const buriedAbove = p ? p.buriedAbove : thresholds(parseSnap(r)).buriedAbove;
    // The Radar picked this row KNOWING its count was already past the burial line, so
    // projecting that same count forward and expiring on it would undo the pick with no new
    // information. Those rows leave on the age cap only (a count that high cannot read as
    // quiet); a live Re-check with a real count is the place to second-guess them.
    const pickedPastLine = scanN != null && scanN > buriedAbove;
    if (isBuried(nNow, age, pickedPastLine ? Infinity : buriedAbove)) expired.push(r.id);
  }
  if (!expired.length) return;
  const ph = expired.map(() => '?').join(',');
  db.prepare(`UPDATE queue SET status = 'expired' WHERE id IN (${ph})`).run(...expired);
}

/** A queued row with its time-derived fields rebuilt as of NOW. The stored snapshot is
 *  a scan-time photograph; this is what's true when you're actually looking at it.
 *  Score/comment counts stay as scanned — those would each cost a Reddit fetch, and the
 *  UI labels them as scan-time rather than passing them off as live.
 *
 *  `edited` is the human's rewrite of the draft, saved from the Radar tab alongside the
 *  MACHINE draft (`draft_text` stays the machine's, so the learning signal — how the human
 *  changed us — survives the save). It rides in post_json as `edited` and is surfaced as
 *  a top-level field so the card seeds its textarea from it without digging in the blob. */
export function liveView(it: QueueItem): QueueItem & { queued_hours: number; mayBeCrowded: boolean; edited: string | null } {
  const age = liveAgeHours(it);
  const proj = projection(it, age); // from the ORIGINAL snapshot (scan-time ageHours)
  const projected = proj?.projected ?? null;
  // The scan-time pace, taken at face value, says the thread is crowded by now — but the
  // snapshot was too young for that pace to count as evidence, so expireStale left the row
  // alone. The card says "may be crowded — re-check"; the Re-check route settles it with a
  // real read. Trusted snapshots never set this: their projection carries `saturated`.
  // "Crowded" is the projection's per-sub line (the Radar's crowdAbove), not a fixed 80: a
  // busy sub's 130-comment pick the Radar called open must not badge "saturating" here.
  const mayBeCrowded = !!proj && !proj.trusted && proj.raw > proj.crowdAbove;
  let snap: Record<string, any> | null = null;
  try {
    const p = JSON.parse(it.post_json || '{}');
    if (p && typeof p === 'object') snap = p;
  } catch {
    /* unparseable snapshot — leave it be; the card just renders less */
  }
  let post_json = it.post_json;
  let window: number | null = null;
  if (age != null && snap) {
    // Window from the PROJECTED comment count (scan count + observed comments/hour), so a
    // thread that has since filled up reads as closing instead of frozen wide-open — the
    // frozen count was why an hour-old item still looked "fresh". Legacy rows with no
    // velocity fall back to the scan count. The rising flag is the snapshot's: Radar floors
    // a rising post's window at 0.5, and the Inbox must say the same about the same post.
    window = liveReplyWindow(age, projected ?? snap.numComments, !!snap.isRising);
    // Overwrite the decayed values in the snapshot the card renders from, so the
    // shared oppCardBody shows the truth without every consumer re-deriving it.
    // Pure — the corrected blob is never written back to the row.
    post_json = JSON.stringify({
      ...snap,
      ageHours: age,
      replyWindow: window,
      projectedComments: projected ?? undefined,
      saturated: !!snap.saturated || (proj != null && proj.projected > proj.crowdAbove),
      mayBeCrowded: mayBeCrowded || undefined, // absent, not false, so untouched snapshots stay byte-identical
    });
  }
  return {
    ...it,
    post_json,
    reply_window: window ?? it.reply_window, // the live sort key AND what the card reads
    queued_hours: Math.round(Math.max((Date.now() - Date.parse(it.created_at)) / 3.6e6, 0) * 10) / 10,
    mayBeCrowded,
    edited: typeof snap?.edited === 'string' ? snap.edited : null,
  };
}

export function listNew(opts: { interleaveAccounts?: boolean } = {}): QueueItem[] {
  expireStale();
  // Replies (someone's waiting on you) first, then opportunities by how open their
  // reply window still is, then recency.
  //
  // Ordered in JS on the LIVE window, not SQL's stored reply_window: the stored value
  // is frozen at scan time, so an item scanned when it was fresh outranked a genuinely
  // fresher one queued later. Sorting by a decayed number is its own bug.
  const rows = (db.prepare("SELECT * FROM queue WHERE status = 'new' ORDER BY created_at DESC").all() as unknown as QueueItem[]).map(liveView);
  const sorted = rows.sort((a, b) => {
    const kind = Number(b.kind === 'reply') - Number(a.kind === 'reply');
    if (kind) return kind;
    const w = (b.reply_window ?? 0.4) - (a.reply_window ?? 0.4);
    if (w) return w;
    return Date.parse(b.created_at) - Date.parse(a.created_at);
  });
  return opts.interleaveAccounts ? interleaveByAccount(sorted) : sorted;
}

/** Round-robin an already-sorted list across accounts: each account's rows keep their
 *  relative order, and accounts take turns in the order they first appear (so whichever
 *  account holds the top item leads). One busy account's scan otherwise fills the whole
 *  first screen and the others' fresh picks sit below the fold — the Inbox is supposed to
 *  keep EVERY account moving. Replies stay ahead of opportunities as a group: "someone's
 *  waiting on you" outranks alternation. Opt-in, because the default order is what every
 *  other caller (bulk Re-check's oldest-first slice included) reasons about. */
function interleaveByAccount<T extends { account_id: string; kind: string }>(rows: T[]): T[] {
  const out: T[] = [];
  for (const group of [rows.filter((r) => r.kind === 'reply'), rows.filter((r) => r.kind !== 'reply')]) {
    const lanes = new Map<string, T[]>();
    for (const r of group) {
      const lane = lanes.get(r.account_id) ?? [];
      lane.push(r);
      lanes.set(r.account_id, lane);
    }
    const queues = [...lanes.values()];
    for (let i = 0; queues.some((q) => i < q.length); i++) for (const q of queues) if (i < q.length) out.push(q[i]!);
  }
  return out;
}

/** The Inbox's change key. The browser skips its (destructive, scroll-resetting) rebuild
 *  when the counts it last rendered are unchanged — but a tick that adds one pick while
 *  one rendered row expires nets to the SAME counts, so the Inbox kept the expired row and
 *  never showed the new one. `newest` (the latest 'new' row's created_at) moves on every
 *  add, so an add-plus-expire can no longer look like nothing happened. */
export function countNew(): { total: number; opportunities: number; replies: number; newest: string | null } {
  expireStale();
  const row = db
    .prepare("SELECT COUNT(*) AS total, SUM(kind = 'opportunity') AS o, SUM(kind = 'reply') AS r, MAX(created_at) AS newest FROM queue WHERE status = 'new'")
    .get() as { total: number; o: number | null; r: number | null; newest: string | null };
  return { total: row.total ?? 0, opportunities: row.o ?? 0, replies: row.r ?? 0, newest: row.newest ?? null };
}

export function setStatus(id: string, status: 'new' | 'done' | 'dismissed'): void {
  db.prepare('UPDATE queue SET status = ? WHERE id = ?').run(status, id);
}

/** Mark every 'new' queued opportunity for this target as done. Called whenever a reply
 *  to the target is recorded as posted — from Radar, a thread view, or the Inbox itself —
 *  so "Mark posted" ANYWHERE reconciles the Inbox, not just the auto-detect scheduler.
 *  Returns how many rows it closed. */
export function markDoneByTarget(accountId: string, targetRef: string): number {
  if (!targetRef) return 0;
  const r = db.prepare("UPDATE queue SET status = 'done' WHERE account_id = ? AND target_ref = ? AND status = 'new'").run(accountId, targetRef);
  return Number(r.changes || 0);
}

/** One queued row by id (any status), for the per-item live Re-check. */
export function getById(id: string): QueueItem | null {
  return (db.prepare('SELECT * FROM queue WHERE id = ?').get(id) as QueueItem | undefined) ?? null;
}

/** Expire a single 'new' item (a live Re-check found it buried). Recoverable — status
 *  'expired', not deleted — and a no-op if it already left 'new'. */
export function expireById(id: string): void {
  db.prepare("UPDATE queue SET status = 'expired' WHERE id = ? AND status = 'new'").run(id);
}

/** The removal rule on a live comment count + age. A saved opportunity is stale once ANY of:
 *  the thread is so crowded a reply is buried; the post aged past the reply window; or the
 *  post is aging AND quiet — few comments/hour means its small audience has already come and
 *  gone, so a reply lands where nobody is looking (the slow-subreddit "5 comments at 3h"
 *  case). One rule, so a live Re-check and the auto-expire always agree.
 *
 *  `buriedAbove` is the row's per-sub burial line (buriedAboveFor); the default is the
 *  sub-blind 120, which a busy sub's pick sails past while its sub still calls it open. */
export function isBuried(numComments: number, ageHours: number, buriedAbove = PROJECTED_BURIED): boolean {
  const cv = ageHours > 0 ? numComments / ageHours : Infinity;
  return numComments > buriedAbove || ageHours > REPLY_WINDOW_MAX_H || (ageHours > QUIET_MAX_AGE_H && cv < QUIET_CV);
}

/** Overwrite a row's snapshot with a fresh live observation (from a Re-check) so the card
 *  shows the TRUE current count AND future projection restarts from now (sinceScan ≈ 0 →
 *  projected ≈ this count) instead of re-projecting off the stale scan. Keeps the identity
 *  fields (ref/title/url/createdAt/…) from the existing snapshot; overrides the volatile
 *  metrics, and syncs the reply_window/age_hours columns so the legacy read path agrees. */
export function refreshSnapshot(
  id: string,
  fresh: {
    numComments: number;
    ageHours: number;
    commentVelocity?: number;
    velocity?: number;
    momentum?: number;
    replyWindow: number;
    saturated?: boolean;
    score?: number;
    createdAt?: string;
    crowdAbove?: number;
  },
): void {
  const r = db.prepare('SELECT post_json FROM queue WHERE id = ?').get(id) as { post_json: string | null } | undefined;
  if (!r) return;
  const snap: Record<string, unknown> = parseSnap(r); // unparseable — start from the fresh metrics alone
  const merged = {
    ...snap,
    // Carry the absolute createdAt from the live read so liveAgeHours prefers it and the
    // projection baseline actually resets (sinceScan ≈ 0). Without it, a row whose snapshot
    // never had createdAt falls back to scan-age+elapsed and re-projects growth on top of
    // the count we just confirmed — defeating the re-check. Same value for normal rows.
    createdAt: fresh.createdAt ?? snap.createdAt,
    // The crowd line is a property of the PICK, not of the re-check: the Radar judged this
    // post against its sub's baseline, while a single-post live read has no baseline and
    // would report the sub-blind 80. Keeping the pick's value is what stops a re-check from
    // quietly lowering a busy sub's line to the default and expiring the row on the next
    // pass. A row that never had one takes whatever the read offers.
    crowdAbove: snap.crowdAbove ?? fresh.crowdAbove,
    numComments: fresh.numComments,
    ageHours: fresh.ageHours, // the new projection baseline: "as of this re-check"
    commentVelocity: fresh.commentVelocity ?? snap.commentVelocity,
    velocity: fresh.velocity ?? snap.velocity,
    momentum: fresh.momentum ?? snap.momentum,
    replyWindow: fresh.replyWindow,
    saturated: fresh.saturated ?? snap.saturated,
    score: fresh.score ?? snap.score,
  };
  db.prepare('UPDATE queue SET post_json = ?, reply_window = ?, age_hours = ? WHERE id = ?').run(JSON.stringify(merged), fresh.replyWindow, fresh.ageHours, id);
}

/** Attach (or clear) an angle-check verdict on a row's snapshot, so the card can badge
 *  "angle partly covered". Merges into post_json (liveView preserves it); null clears it. */
export function setAngle(id: string, angle: { verdict: string; why: string } | null): void {
  const r = db.prepare('SELECT post_json FROM queue WHERE id = ?').get(id) as { post_json: string | null } | undefined;
  if (!r) return;
  let snap: Record<string, unknown> = {};
  try {
    const p = JSON.parse(r.post_json || '{}');
    if (p && typeof p === 'object') snap = p as Record<string, unknown>;
  } catch {
    return; // unparseable — nothing to annotate
  }
  if (angle) snap.angle = angle;
  else delete snap.angle;
  db.prepare('UPDATE queue SET post_json = ? WHERE id = ?').run(JSON.stringify(snap), id);
}

/** Dismiss every 'new' item at once (optionally scoped to one kind and/or one
 *  account), for one-click Inbox triage. Selecting by predicate — not by an id list
 *  the client sends — is deliberate: it dismisses ONLY rows still 'new' (so an item
 *  a background detect-posted just flipped to 'done' can't be clobbered), needs no
 *  id-count cap, and returns exactly the affected ids so the bulk Undo restores
 *  precisely what this cleared. The account scope is what lets the Inbox's per-account
 *  facet dismiss just that account's shown items instead of every account's. */
export function dismissAll(kind?: 'opportunity' | 'reply', accountId?: string): string[] {
  const conds = ["status = 'new'"];
  const params: string[] = [];
  if (kind) {
    conds.push('kind = ?');
    params.push(kind);
  }
  if (accountId) {
    conds.push('account_id = ?');
    params.push(accountId);
  }
  const rows = db.prepare(`SELECT id FROM queue WHERE ${conds.join(' AND ')}`).all(...params) as unknown as { id: string }[];
  const ids = rows.map((r) => r.id);
  setStatusMany(ids, 'dismissed');
  return ids;
}

/** Set status on many ids at once (for bulk dismiss / bulk Undo). */
export function setStatusMany(ids: string[], status: 'new' | 'done' | 'dismissed'): void {
  if (!ids.length) return;
  const ph = ids.map(() => '?').join(',');
  db.prepare(`UPDATE queue SET status = ? WHERE id IN (${ph})`).run(status, ...ids);
}

/** True if this target was ever queued (any status) — so monitoring doesn't
 *  re-draft an item you already saw, handled, or dismissed. */
export function seenTarget(accountId: string, targetRef: string): boolean {
  if (!targetRef) return false;
  return !!db.prepare('SELECT 1 FROM queue WHERE account_id = ? AND target_ref = ? LIMIT 1').get(accountId, targetRef);
}

// A Reddit post id, bare or as a t3_ fullname. Reddit ids are base36 and case-insensitive
// in URLs, so everything below compares lowercase.
const POST_ID_RE = /^(?:t3_)?([a-z0-9]+)$/i;
function bareId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const m = POST_ID_RE.exec(v.trim());
  return m && m[1] ? m[1].toLowerCase() : null;
}

/** The Reddit post a row is about, as a bare id — from the snapshot's ref/id, else the
 *  /comments/<id>/ segment of the URL, else a t3_ target_ref. One shape for all three
 *  sources so queue rows (either kind) and tracked rows compare ACROSS accounts: every
 *  dedup in this module is per-account, and a reply row's target_ref is the t1_ comment —
 *  only its URL or snapshot says which post it sits in. */
export function postIdFromRow(row: { target_url?: string | null; post_json?: string | null; target_ref?: string | null }): string | null {
  try {
    const s = JSON.parse(row.post_json || '{}');
    const fromSnap = bareId(s?.ref) ?? bareId(s?.id);
    if (fromSnap) return fromSnap;
  } catch {
    /* unparseable snapshot — the url / ref may still know */
  }
  const m = /\/comments\/([a-z0-9]+)/i.exec(row.target_url ?? '');
  if (m && m[1]) return m[1].toLowerCase();
  return row.target_ref?.startsWith('t3_') ? bareId(row.target_ref) : null;
}

/** The latest queue status for each of the given targets — so Radar can badge a
 *  pick that's already in the Inbox (new / done / dismissed / expired) instead of
 *  presenting it as fresh. Only the most recent row per target is reported. */
export function statusesFor(accountId: string, targetRefs: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const uniq = [...new Set(targetRefs.filter(Boolean))];
  if (!uniq.length) return out;
  const placeholders = uniq.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT target_ref, status, created_at FROM queue WHERE account_id = ? AND target_ref IN (${placeholders}) ORDER BY created_at ASC`)
    .all(accountId, ...uniq) as unknown as { target_ref: string; status: string; created_at: string }[];
  for (const r of rows) out[r.target_ref] = r.status; // ASC → last write wins = latest
  return out;
}

/** Of the given refs, those already present in the queue for this account (any
 *  status) — lets a scan treat an already-queued post as "not new", unifying the
 *  seen/new predicate across the seen_posts ledger and the queue table. */
export function queuedRefs(accountId: string, refs: string[]): Set<string> {
  const uniq = [...new Set(refs.filter(Boolean))];
  if (!uniq.length) return new Set();
  const placeholders = uniq.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT DISTINCT target_ref FROM queue WHERE account_id = ? AND target_ref IN (${placeholders})`)
    .all(accountId, ...uniq) as unknown as { target_ref: string }[];
  return new Set(rows.map((r) => r.target_ref));
}

