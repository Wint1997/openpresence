import { db, newId, type AccountRow } from './db.js';
import { normalize, similarity } from './guards.js';

// Storage + aggregation for the learning loop: what you posted, how it did,
// what you've already seen, subreddit rules, and observed timing. Pure DB here;
// the network fetches (stats, rules) live in the routes that call this.

export interface TrackInput {
  subreddit?: string | null;
  targetRef?: string | null;
  targetUrl?: string | null;
  targetTitle?: string | null;
  targetText?: string | null; // the LIVE post/comment text at track time
  targetAuthor?: string | null;
  yourRef?: string | null;
  yourUrl?: string | null;
  draftText?: string | null;
  postedText?: string | null;
  /** ISO time the reply actually went up on Reddit, when the caller knows it (the
   *  detect paths read it off the comment). Default is "now" — which on a detect that
   *  runs hours after the fact stamps the wrong posted_at, and the pacing pill reads
   *  MAX(posted_at) as "last posted". Unparseable → now. */
  postedAt?: string | null;
}

/** 0..1 — how much the user rewrote our draft (1 = kept nothing). The highest-
 *  signal feedback we have; computed once at track time from the two texts. */
function editRatio(draft?: string | null, posted?: string | null): number | null {
  const d = (draft ?? '').trim();
  const p = (posted ?? '').trim();
  if (!d || !p) return null;
  return Math.round((1 - similarity(normalize(d), normalize(p))) * 100) / 100;
}

export function recordTracked(account: AccountRow, t: TrackInput): string {
  const id = newId('trk');
  const now = t.postedAt && !Number.isNaN(Date.parse(t.postedAt)) ? new Date(t.postedAt) : new Date();
  // posted_hour is RETIRED: it fed timingSummary.bestReplyHours, which averaged
  // last_score per hour with no N floor — "your best replies were posted around 3pm"
  // off a single +2 comment. Nothing reads it now. It is still WRITTEN because
  // checking out older CODE does not roll the DB back, and the older build that
  // still reads it should find real values, not a column that went dark.
  // Retire in place, never drop.
  db.prepare(
    `INSERT INTO tracked (id, account_id, platform, subreddit, target_ref, target_url, target_title, target_text, target_author, your_ref, your_url, draft_text, posted_text, posted_at, posted_hour, edit_ratio)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    account.id,
    account.platform,
    t.subreddit ?? null,
    t.targetRef ?? null,
    t.targetUrl ?? null,
    t.targetTitle ?? null,
    t.targetText ?? null,
    t.targetAuthor ?? null,
    t.yourRef ?? null,
    t.yourUrl ?? null,
    t.draftText ?? null,
    t.postedText ?? null,
    now.toISOString(),
    now.getHours(),
    editRatio(t.draftText, t.postedText),
  );
  return id;
}

/** Mark a tracked item as removed/deleted (gone from Reddit) — the strongest
 *  negative signal; excluded from few-shot winners and timing. */
export function markRemoved(trackedId: string): void {
  db.prepare('UPDATE tracked SET removed = 1 WHERE id = ?').run(trackedId);
}

/** Refresh the stored live text of what was tracked (post may be edited later). */
export function updateTargetText(trackedId: string, title: string | null, text: string | null, author: string | null): void {
  db.prepare('UPDATE tracked SET target_title = ?, target_text = ?, target_author = ? WHERE id = ?').run(title, text, author, trackedId);
}

export interface TrackedRow {
  id: string;
  account_id: string;
  platform: string;
  subreddit: string | null;
  target_ref: string | null;
  target_url: string | null;
  target_title: string | null;
  target_text: string | null;
  target_author: string | null;
  your_ref: string | null;
  your_url: string | null;
  draft_text: string | null;
  posted_text: string | null;
  posted_at: string;
  posted_hour: number | null; // RETIRED — written, never read (see recordTracked)
  last_score: number;
  last_replies: number;
  last_checked: string | null;
  edit_ratio: number | null;
  removed: number;

}

export function listTracked(accountId: string): (TrackedRow & { samples: { ts: string; score: number; replies: number }[] })[] {
  const rows = db.prepare('SELECT * FROM tracked WHERE account_id = ? ORDER BY posted_at DESC').all(accountId) as unknown as TrackedRow[];
  return rows.map((r) => ({
    ...r,
    samples: db.prepare('SELECT ts, score, replies FROM track_samples WHERE tracked_id = ? ORDER BY ts').all(r.id) as unknown as {
      ts: string;
      score: number;
      replies: number;
    }[],
  }));
}

export function trackedForRefresh(accountId: string, maxAgeDays = 7): TrackedRow[] {
  // Age-capped. This used to re-fetch EVERY reply ever tracked, forever, on every 2h
  // tick — two Reddit fetches per comment, growing without bound as the table does, to
  // re-learn a score that stopped moving days ago. A Reddit comment's score is settled
  // well inside a week; past that we're paying fetches (and 429 risk on an account we
  // care about) for a number that will never change again.
  return db
    .prepare("SELECT * FROM tracked WHERE account_id = ? AND your_ref IS NOT NULL AND your_ref != '' AND removed = 0 AND posted_at >= ?")
    .all(accountId, new Date(Date.now() - maxAgeDays * 864e5).toISOString()) as unknown as TrackedRow[];
}

/** Young tracked items due for a DENSE early-velocity sample (Reddit's first
 *  30-90 min are decisive). Returns items posted within `maxAgeMin` whose last
 *  check is older than `minGapMin` — sampled every scheduler tick, cheaply. */
export function youngTracked(accountId: string, maxAgeMin = 90, minGapMin = 8): TrackedRow[] {
  const now = Date.now();
  // The age window is in the SQL, not just the JS filter: this runs every scheduler tick
  // and used to SELECT * over the whole (ever-growing) table to keep a handful of rows.
  // posted_at is ISO-8601, so string comparison is chronological.
  const since = new Date(now - maxAgeMin * 60000).toISOString();
  return (
    db
      .prepare("SELECT * FROM tracked WHERE account_id = ? AND your_ref IS NOT NULL AND your_ref != '' AND removed = 0 AND posted_at >= ?")
      .all(accountId, since) as unknown as TrackedRow[]
  ).filter((t) => {
    const ageMin = (now - Date.parse(t.posted_at)) / 60000;
    if (ageMin > maxAgeMin) return false;
    const gap = t.last_checked ? (now - Date.parse(t.last_checked)) / 60000 : Infinity;
    return gap >= minGapMin;
  });
}

export function addSample(trackedId: string, score: number, replies: number): void {
  const now = new Date().toISOString();
  db.prepare('INSERT INTO track_samples (tracked_id, ts, score, replies) VALUES (?, ?, ?, ?)').run(trackedId, now, score, replies);
  db.prepare('UPDATE tracked SET last_score = ?, last_replies = ?, last_checked = ? WHERE id = ?').run(score, replies, now, trackedId);
}

export function deleteTracked(trackedId: string): void {
  db.prepare('DELETE FROM tracked WHERE id = ?').run(trackedId);
}

/** Recent replies this account actually POSTED — real samples of how it writes in a
 *  given community, for few-shot conditioning of new drafts.
 *
 *  RETIRED: this used to be `winningExamples`, ranked by `last_score`. The score is
 *  still tracked and still shown in Activity; it just no longer decides what Claude
 *  sees, for three measured reasons:
 *   - "Winning" meant `last_score > 1`, and Reddit auto-upvotes your own comment to +1.
 *     The bar was literally "one stranger clicked".
 *   - The global fallback's "normalisation" was inverted. Each row sat inside its own
 *     baseline, so a single-row subreddit was structurally capped below 1.0 — on real
 *     data the account's best-ever reply (+6) ranked THIRD, below two +4s. Community
 *     size never entered the formula at all, despite the comment claiming it did.
 *   - At the magnitudes involved, a comment's score is mostly thread timing and early
 *     visibility, not text quality. Ranking on it fed noise to the model as signal.
 *  What survives is the honest part: you chose to publish these. That's the filter.
 *
 *  `crossSub` exists because the old fallback silently topped a sparse subreddit's
 *  quota up with OTHER subreddits' replies — which the Radar prompt then rendered under
 *  an `r/<thatsub>:` heading telling the model to match that sub's voice. Callers
 *  building per-subreddit blocks MUST pass false; a thin block beats a mislabelled one. */
export function recentExamples(accountId: string, subreddit?: string | null, n = 3, opts: { crossSub?: boolean } = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (rows: { posted_text: string }[]) => {
    for (const r of rows) {
      const t = (r.posted_text ?? '').trim();
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t);
      }
      if (out.length >= n) break;
    }
  };
  // removed = 0 stays: a comment Reddit removed genuinely failed, and holding it up as
  // an example of how to write here would be exactly backwards.
  // edit_ratio > 0.05 is the other half of the same idea — a draft the user pasted
  // through untouched is OUR text, and feeding it back as evidence of how they write is
  // a closed loop. Only replies they actually put their hands on count. (NULL = tracked
  // without a draft on record, i.e. genuinely theirs.)
  // your_ref NOT LIKE 't3_%': tracked POSTS (submissions) live in the same table, and
  // the block that renders this says "replies". A post title is not a reply sample.
  const WHERE =
    "removed = 0 AND posted_text IS NOT NULL AND posted_text != '' AND (edit_ratio IS NULL OR edit_ratio > 0.05) AND (your_ref IS NULL OR your_ref NOT LIKE 't3_%')";
  if (subreddit) {
    push(
      db
        .prepare(`SELECT posted_text FROM tracked WHERE account_id = ? AND subreddit = ? AND ${WHERE} ORDER BY posted_at DESC LIMIT ?`)
        .all(accountId, subreddit, n) as unknown as { posted_text: string }[],
    );
  }
  if (out.length < n && (opts.crossSub ?? true)) {
    push(
      db.prepare(`SELECT posted_text FROM tracked WHERE account_id = ? AND ${WHERE} ORDER BY posted_at DESC LIMIT ?`).all(accountId, n) as unknown as {
        posted_text: string;
      }[],
    );
  }
  return out;
}

/** The writing samples for ONE drafting context: the right examples, minus anything the
 *  editPairs block is already showing.
 *
 *  This exists as its own function because the two decisions in it are exactly the kind
 *  that get silently mis-made at a call site, where nothing can test them:
 *   - crossSub must be OFF when we have a subreddit (the prompt block claims the samples
 *     were posted "in this community"), and ON only when we're claiming nothing.
 *   - examples and editPairs read the SAME tracked rows, so a heavily-rewritten reply
 *     lands in both and the model sees it twice. editPairs wins — it carries the
 *     before/after that makes the text instructive.
 *  Over-fetch first so the dedup trims the tail instead of eating the quota. */
export function examplesFor(accountId: string, subreddit: string | null, pairs: { draft: string; final: string }[], n = 3): string[] {
  const shown = new Set(pairs.map((p) => p.final.trim()));
  return recentExamples(accountId, subreddit, n + 2, { crossSub: !subreddit })
    .filter((e) => !shown.has(e.trim()))
    .slice(0, n);
}

/** Draft→final pairs where the user rewrote our draft heavily — an explicit
 *  "write more like the right column" steer for future drafts.
 *
 *  The best signal in the app: same thread, same sub, same moment, labelled by the only
 *  judge who matters. Ordered by edit_ratio — it used to lead with `last_score DESC`,
 *  which at the default n=2 let a noisy upvote count displace the most heavily-rewritten
 *  (i.e. most informative) pairs. Don't rank the good signal by the bad one.
 *
 *  Per-sub first, then topped up cross-sub. Unlike `recentExamples`, topping up is
 *  honest here: the prompt block says "the account owner rewrote our past drafts like
 *  this" and claims nothing about where — so the reply path (which asks per-sub) used to
 *  get NOTHING for every sub without a pair while Radar got the account's best, for no
 *  reason the prompt could tell. Same rows, same rule, both paths.
 *
 *  length(trim(posted_text)) >= 25: a one-line replacement ("this, thanks" for a paragraph)
 *  scores ~0.96 and would sit at the top of the list forever, yet it teaches nothing
 *  about how they write — it says "didn't want this one". A rewrite has to be a rewrite
 *  to be an exemplar. The floor is ABSOLUTE, not a fraction of the draft: it shipped as
 *  `>= 0.4 * length(draft_text)`, which threw out every rewrite where the human kept
 *  under 40% — cutting a 450-char draft to one real 150-char sentence, the exact habit
 *  the Shorter button exists for — so an account whose heavy edits were all shortenings
 *  lost its best signal entirely. Sixty characters is a sentence; "this, thanks" is not.
 *  The /learning route in server.ts duplicates this predicate inline; keep them in step.
 *  One WHERE feeds both passes below, so the floor cannot drift between them. */
export function editPairs(accountId: string, subreddit?: string | null, n = 2): { draft: string; final: string }[] {
  type Row = { id: string; draft_text: string; posted_text: string };
  const WHERE =
    'account_id = ? AND removed = 0 AND edit_ratio IS NOT NULL AND edit_ratio >= 0.35 ' +
    "AND draft_text IS NOT NULL AND draft_text != '' AND posted_text IS NOT NULL AND posted_text != '' " +
    'AND length(trim(posted_text)) >= 25';
  const ORDER = 'ORDER BY edit_ratio DESC, posted_at DESC LIMIT ?';
  const out: Row[] = [];
  if (subreddit) {
    out.push(...(db.prepare(`SELECT id, draft_text, posted_text FROM tracked WHERE ${WHERE} AND subreddit = ? ${ORDER}`).all(accountId, subreddit, n) as unknown as Row[]));
  }
  if (out.length < n) {
    const taken = out.map((r) => r.id);
    const notTaken = taken.length ? `AND id NOT IN (${taken.map(() => '?').join(',')}) ` : '';
    out.push(...(db.prepare(`SELECT id, draft_text, posted_text FROM tracked WHERE ${WHERE} ${notTaken}${ORDER}`).all(accountId, ...taken, n - out.length) as unknown as Row[]));
  }
  return out.map((r) => ({ draft: r.draft_text, final: r.posted_text }));
}


/** Is the current local hour one of this account's observed active hours? True
 *  when there isn't enough data to tell (never suppress on ignorance). */
export function isActiveHour(accountId: string): boolean {
  // Rate, not raw count: `fresh` scales with how many subs a scan covered, so a
  // wide scan at a dead hour would otherwise outrank a narrow scan at a busy one.
  const hours = db
    .prepare('SELECT hour, AVG(fresh * 1.0 / NULLIF(posts, 0)) AS avgFresh FROM activity_samples WHERE account_id = ? AND posts > 0 GROUP BY hour')
    .all(accountId) as unknown as { hour: number; avgFresh: number }[];
  if (hours.length < 4) return true; // not enough distinct hours sampled yet
  const sorted = hours.map((h) => h.avgFresh).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
  const now = new Date().getHours();
  const cur = hours.find((h) => h.hour === now);
  return cur ? cur.avgFresh >= median : true; // no sample for this hour → don't suppress
}

/** Persisted per-subreddit house-style voice profile (accumulated across scans). */
export function getVoice(subreddit: string, maxAgeDays = 30): string | null {
  const row = db.prepare('SELECT voice_profile, voice_at FROM subreddit_rules WHERE subreddit = ?').get(subreddit) as
    | { voice_profile: string | null; voice_at: string | null }
    | undefined;
  if (!row?.voice_profile || !row.voice_at) return null;
  if (Date.now() - Date.parse(row.voice_at) > maxAgeDays * 864e5) return null;
  return row.voice_profile;
}

export function setVoice(subreddit: string, voice: string): void {
  // subreddit_rules row may not exist yet (rules not fetched) — upsert.
  db.prepare(
    "INSERT INTO subreddit_rules (subreddit, rules, fetched_at, voice_profile, voice_at) VALUES (?, '', ?, ?, ?) " +
      'ON CONFLICT(subreddit) DO UPDATE SET voice_profile = excluded.voice_profile, voice_at = excluded.voice_at',
  ).run(subreddit, new Date().toISOString(), voice, new Date().toISOString());
}

/** This account's most RECENT original posts (Reddit t3_ fullnames; a manually
 *  tracked post keeps its content in target_title/target_text). The only consumer is
 *  the "recreate top posts" near-duplicate check, which reads `.text` as a corpus of
 *  what you've already published.
 *
 *  Newest-first, not `last_score DESC` as it was: the caller caps at 30, so the sort
 *  decided WHICH of your posts the dup check could see — and an upvote count is the
 *  wrong thing to decide that. Recency is: a post you made last week is the one a new
 *  reword is most likely to collide with. score/replies/url are gone from the return
 *  for the same reason — nothing read them, and leaving a score on a corpus row invites
 *  the next caller to rank on it. */
export function topTrackedPosts(accountId: string, n = 15): { ref: string; text: string }[] {
  const rows = db
    .prepare(
      'SELECT your_ref, posted_text, target_text, target_title FROM tracked ' +
        "WHERE account_id = ? AND your_ref LIKE 't3_%' AND COALESCE(posted_text, target_text, target_title, '') != '' " +
        'ORDER BY posted_at DESC LIMIT ?',
    )
    .all(accountId, n) as unknown as {
    your_ref: string;
    posted_text: string | null;
    target_text: string | null;
    target_title: string | null;
  }[];
  return rows.map((r) => ({
    ref: r.your_ref,
    text: (r.posted_text || r.target_text || r.target_title || '').trim(),
  }));
}

/** Is this body (a comment pulled from the account's PUBLIC history) something the app
 *  wrote? The learn route builds a voice profile from what the account has posted; if
 *  our own drafts count as evidence of "how they write", the profile converges on the
 *  model's voice instead of the human's — a closed loop that gets tighter every cycle.
 *
 *  Two ways a public comment is ours:
 *   - it IS a tracked reply the user pasted through untouched (edit_ratio <= 0.05, the
 *     same bar recentExamples uses to exclude "our text"), or
 *   - it reads like one of our drafts (bigram similarity >= 0.8), which also catches a
 *     draft posted from the Copy button without ever being tracked.
 *  A heavily rewritten reply is theirs on both tests — the point of the edit_ratio
 *  gate, and exactly the sample a voice profile SHOULD learn from. NULL edit_ratio
 *  (tracked with no draft on record) is genuinely theirs too.
 *
 *  `appWrittenMatcher` is the form to use over a corpus: it reads and normalizes the
 *  account's tracked rows ONCE and returns the predicate. `isAppWritten` is the same
 *  test for a single body — per call it re-reads and re-normalizes every row, so a
 *  `samples.filter((s) => isAppWritten(id, s.text))` does rows × samples regex passes. */
export function appWrittenMatcher(accountId: string): (body: string) => boolean {
  const rows = db
    .prepare(
      'SELECT draft_text, posted_text, edit_ratio FROM tracked WHERE account_id = ? ' +
        "AND (COALESCE(draft_text, '') != '' OR COALESCE(posted_text, '') != '')",
    )
    .all(accountId) as unknown as { draft_text: string | null; posted_text: string | null; edit_ratio: number | null }[];
  // Normalized once here, not per body. `pasted` is only the untouched-paste rows (the
  // exact-match path); `drafts` is every draft on record (the near-match path).
  const pasted = new Set<string>();
  const drafts: string[] = [];
  for (const r of rows) {
    if (r.edit_ratio !== null && r.edit_ratio <= 0.05 && r.posted_text) {
      const p = normalize(r.posted_text);
      if (p) pasted.add(p);
    }
    if (r.draft_text) {
      const d = normalize(r.draft_text);
      if (d) drafts.push(d);
    }
  }
  return (body: string) => {
    const b = normalize(body);
    if (!b) return false;
    if (pasted.has(b)) return true;
    const lb = b.length - 1; // bigram count
    for (const d of drafts) {
      // Dice over bigrams is at most 2·min/(|A|+|B|): two texts whose lengths are outside
      // a 2:3 ratio cannot reach 0.8 however much they share, so skip the bigram walk.
      // Written as a product so a zero total falls through to `similarity` unchanged.
      const ld = d.length - 1;
      if (Math.min(lb, ld) * 2 < 0.8 * (lb + ld)) continue;
      if (similarity(b, d) >= 0.8) return true;
    }
    return false;
  };
}

export function isAppWritten(accountId: string, body: string): boolean {
  return appWrittenMatcher(accountId)(body);
}

// --- Reposts ("New posts" tab): which sources have been reworded/posted ------
// Only the fields anything actually READS are written: source_ref + target_sub +
// title feed the repost auto-detect matcher (bestRepostMatch); posted_at gates it.
// (source_sub / text / your_ref / your_url were write-only — nothing selected them.)
export function recordRepost(accountId: string, r: { sourceRef: string; targetSub?: string | null; title?: string | null }): void {
  db.prepare(
    `INSERT INTO reposts (id, account_id, source_ref, target_sub, title, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id, source_ref) DO UPDATE SET target_sub = excluded.target_sub, title = excluded.title, created_at = excluded.created_at`,
  ).run(newId('rp'), accountId, r.sourceRef, r.targetSub ?? null, r.title ?? null, new Date().toISOString());
}
export function markRepostPosted(accountId: string, sourceRef: string): void {
  db.prepare('UPDATE reposts SET posted_at = ? WHERE account_id = ? AND source_ref = ?').run(new Date().toISOString(), accountId, sourceRef);
}
/** Have we already tracked a reply/post to this exact target? Prevents auto-detect
 *  from double-recording something already marked posted. */
export function alreadyTracked(accountId: string, targetRef: string): boolean {
  if (!targetRef) return false;
  return !!db.prepare('SELECT 1 FROM tracked WHERE account_id = ? AND target_ref = ? LIMIT 1').get(accountId, targetRef);
}

/** Source refs this account has already reworded — for the "already reworked" badge. */
export function repostedSources(accountId: string): Set<string> {
  const rows = db.prepare('SELECT source_ref FROM reposts WHERE account_id = ?').all(accountId) as unknown as { source_ref: string }[];
  return new Set(rows.map((r) => r.source_ref));
}

// --- Seen posts (new-since-last-scan) ---------------------------------------
export function seenSet(accountId: string, refs: string[]): Set<string> {
  if (!refs.length) return new Set();
  const ph = refs.map(() => '?').join(',');
  const rows = db.prepare(`SELECT post_ref FROM seen_posts WHERE account_id = ? AND post_ref IN (${ph})`).all(accountId, ...refs) as unknown as {
    post_ref: string;
  }[];
  return new Set(rows.map((r) => r.post_ref));
}

export function markSeen(accountId: string, refs: string[]): void {
  const ins = db.prepare('INSERT OR IGNORE INTO seen_posts (account_id, post_ref, seen_at) VALUES (?, ?, ?)');
  const now = new Date().toISOString();
  for (const r of refs) ins.run(accountId, r, now);
}

// --- Subreddit rules cache ---------------------------------------------------
export function getRules(subreddit: string, maxAgeDays = 7): string | null {
  const row = db.prepare('SELECT rules, fetched_at FROM subreddit_rules WHERE subreddit = ?').get(subreddit) as
    | { rules: string; fetched_at: string }
    | undefined;
  // Empty rules = a row seeded by setVoice before rules were ever fetched (or a
  // stale/empty fetch): treat as a miss so real rules still get fetched.
  if (!row || !row.rules) return null;
  if (Date.now() - Date.parse(row.fetched_at) > maxAgeDays * 864e5) return null;
  return row.rules;
}

export function setRules(subreddit: string, rules: string): void {
  db.prepare(
    'INSERT INTO subreddit_rules (subreddit, rules, fetched_at) VALUES (?, ?, ?) ON CONFLICT(subreddit) DO UPDATE SET rules = excluded.rules, fetched_at = excluded.fetched_at',
  ).run(subreddit, rules, new Date().toISOString());
}

// --- Timing observation ------------------------------------------------------
export function recordActivity(accountId: string, fresh: number, posts: number): void {
  db.prepare('INSERT INTO activity_samples (account_id, ts, hour, fresh, posts) VALUES (?, ?, ?, ?, ?)').run(
    accountId,
    new Date().toISOString(),
    new Date().getHours(),
    fresh,
    posts,
  );
}

// There is deliberately no "best reply hours" here any more. It averaged last_score by
// posted_hour with no N floor, so one +2 comment made 3pm "your best hour" — the same
// noise-as-evidence the examples block was cured of. Active hours survive because they
// measure the SUBREDDIT (fresh posts per scan), not a handful of your own upvotes.
export interface TimingSummary {
  activeHours: { hour: number; avgFresh: number; n: number }[];
  activitySamples: number;
  trackedCount: number;
}

export function timingSummary(accountId: string): TimingSummary {
  // Only surface an "active hours" ranking once scans span enough distinct hours
  // to be a real comparison — otherwise it just reflects when you happen to scan.
  const distinctHours = (db.prepare('SELECT COUNT(DISTINCT hour) AS d FROM activity_samples WHERE account_id = ?').get(accountId) as { d: number }).d;
  const activeHours =
    distinctHours >= 3
      ? (db
          // Rate (fresh per post seen), not a raw count — see isActiveHour.
          .prepare('SELECT hour, AVG(fresh * 1.0 / NULLIF(posts, 0)) AS avgFresh, COUNT(*) AS n FROM activity_samples WHERE account_id = ? AND posts > 0 GROUP BY hour ORDER BY avgFresh DESC LIMIT 3')
          .all(accountId) as unknown as { hour: number; avgFresh: number; n: number }[])
      : [];
  const activitySamples = (db.prepare('SELECT COUNT(*) AS c FROM activity_samples WHERE account_id = ?').get(accountId) as { c: number }).c;
  const trackedCount = (db.prepare('SELECT COUNT(*) AS c FROM tracked WHERE account_id = ?').get(accountId) as { c: number }).c;
  return { activeHours, activitySamples, trackedCount };
}

// --- Per-subreddit yield -----------------------------------------------------
/** Where this account's effort actually converts, per subreddit, from the two
 *  score-free outcome signals the app has: what the human did with each Inbox pick
 *  (done / dismissed) and whether a posted reply survived moderation.
 *  Nothing here touches last_score — at real counts an upvote tally is thread timing,
 *  but "you chose to post it" and "a mod removed it" are judgements by people.
 *
 *  Only a HUMAN decision counts toward acceptRate, and only a decision about THIS sub:
 *   - kind = 'opportunity' only. Monitor reply-drafts (kind 'reply') sit in the same
 *     table with a subreddit; they are answers to people in your own threads, not
 *     radar picks, and their done/dismissed says nothing about whether the sub pays.
 *   - 'expired' is not a decision. expireStale flips every untouched row after the
 *     4h window, on every GET /api/queue — so someone who triages once a day has most
 *     picks in EVERY sub expire unseen, and "expired counts as rejected" demoted every
 *     sub they had. It is reported, because "your picks here mostly expire" is worth
 *     knowing; it just doesn't vote.
 *   - a dismissal whose target another of your accounts marked done is a cross-account
 *     dup — the human dismissed the second copy BECAUSE the first account already posted
 *     there. That is a decision about the thread, not the sub. Not counted anywhere.
 *   - 30-day window on created_at. Without one a demotion could only recover when the
 *     rows were pruned (also at 30 days), so a sub that came good stayed demoted. */
export interface SubYield {
  /** Every radar pick for this sub in the window: done + dismissed + expired + pending. */
  picks: number;
  done: number;
  /** Human dismissals, minus cross-account dups (see above). */
  dismissed: number;
  /** Timed out untouched — informational, never a vote. */
  expired: number;
  /** Still 'new' — no outcome yet. */
  pending: number;
  /** The acceptRate denominator: done + dismissed. */
  decided: number;
  tracked: number;
  removed: number;
  /** done / decided, or null under the N floor — 11 decisions is an anecdote. */
  acceptRate: number | null;
  /** removed / tracked, or null under the N floor. */
  removedPct: number | null;
}

const YIELD_MIN_DECIDED = 12;
const YIELD_MIN_TRACKED = 5;
const YIELD_WINDOW_DAYS = 30;

export function subYield(accountId: string): Record<string, SubYield> {
  // Keyed case-insensitively: Reddit sub names are, and a reply tracked by hand as
  // r/askreddit must land in the scanner's r/AskReddit bucket or one sub silently
  // splits into two, each under the N floor. First-seen casing is the display key.
  const byKey = new Map<string, { name: string; y: SubYield }>();
  const bucket = (name: string) => {
    const k = name.toLowerCase();
    let e = byKey.get(k);
    if (!e) {
      e = { name, y: { picks: 0, done: 0, dismissed: 0, expired: 0, pending: 0, decided: 0, tracked: 0, removed: 0, acceptRate: null, removedPct: null } };
      byKey.set(k, e);
    }
    return e.y;
  };
  // created_at is ISO-8601, so string comparison is chronological. The NOT EXISTS is the
  // cross-account-dup rule: any done row for the same target on a DIFFERENT account.
  const picks = db
    .prepare(
      'SELECT subreddit, status, COUNT(*) AS n FROM queue q ' +
        "WHERE q.account_id = ? AND q.kind = 'opportunity' AND COALESCE(q.subreddit, '') != '' AND q.created_at >= ? " +
        "AND NOT (q.status = 'dismissed' AND EXISTS (SELECT 1 FROM queue o WHERE o.target_ref = q.target_ref AND o.account_id != q.account_id AND o.status = 'done')) " +
        'GROUP BY q.subreddit, q.status',
    )
    .all(accountId, new Date(Date.now() - YIELD_WINDOW_DAYS * 864e5).toISOString()) as unknown as { subreddit: string; status: string; n: number }[];
  for (const r of picks) {
    const y = bucket(r.subreddit);
    if (r.status === 'done') y.done += r.n;
    else if (r.status === 'dismissed') y.dismissed += r.n;
    else if (r.status === 'expired') y.expired += r.n;
    else y.pending += r.n; // 'new'
    y.picks += r.n;
  }
  const posted = db
    .prepare("SELECT subreddit, COUNT(*) AS n, COALESCE(SUM(removed), 0) AS removed FROM tracked WHERE account_id = ? AND COALESCE(subreddit, '') != '' GROUP BY subreddit")
    .all(accountId) as unknown as { subreddit: string; n: number; removed: number }[];
  for (const r of posted) {
    const y = bucket(r.subreddit);
    y.tracked += r.n;
    y.removed += r.removed;
  }
  const out: Record<string, SubYield> = {};
  for (const { name, y } of byKey.values()) {
    y.decided = y.done + y.dismissed;
    y.acceptRate = y.decided >= YIELD_MIN_DECIDED ? y.done / y.decided : null;
    y.removedPct = y.tracked >= YIELD_MIN_TRACKED ? y.removed / y.tracked : null;
    out[name] = y;
  }
  return out;
}
