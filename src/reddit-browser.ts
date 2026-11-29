import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import type { BrowserContext, Page } from 'playwright';
import type { ChainItem } from './claude.js'; // type-only: erased, so no runtime import cycle

// Read-only Reddit "radar" via a browser session YOU log into once.
//
// Posture: this NEVER posts. After you log in (Connect), we keep that real,
// logged-in Chromium window open and run reads *inside the page* (fetch of
// Reddit's own public JSON), exactly what your browser does when you open
// reddit.com/r/x/hot.json yourself. Reads are paced and rate-limit aware.

const PROFILES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '.profiles');
const profileDir = (accountId: string) => join(PROFILES_DIR, accountId);

// One live, logged-in browser per Reddit account, reused for all reads.
const sessions = new Map<string, { ctx: BrowserContext; page: Page }>();

// A dedicated, reused tab per account for opening threads the user wants to VIEW
// — kept separate from the read `page` so opening a thread never disturbs (or
// waits behind) an in-flight scan.
const viewers = new Map<string, Page>();

// Serialize all page operations per account. pageFetch may navigate (page.goto)
// when the window has drifted off the reddit origin; if that goto races another
// operation's in-flight page.evaluate the second throws "Execution context was
// destroyed". The scheduler and the HTTP routes both drive the SAME page, so
// without this a scan and a user click (or two clicks) collide. One op per
// account at a time removes the race.
const pageLocks = new Map<string, Promise<unknown>>();
function withPage<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
  const prev = pageLocks.get(accountId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  pageLocks.set(accountId, next.catch(() => {}));
  return next;
}

async function playwrightModule(): Promise<typeof import('playwright')> {
  try {
    return await import('playwright');
  } catch {
    throw new Error('Playwright is not installed. Run: npm run setup');
  }
}

async function chromium() {
  return (await playwrightModule()).chromium;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const READ_TIMEOUT_MS = 20_000;

// The throttle signal, and the ONE read failure a best-effort catch must
// never swallow: the scheduler's breaker only trips on what reaches its catch. The
// status survives a Node-side throw, but an error thrown INSIDE page.evaluate reaches
// Node with only its message — hence the regex (server.ts's is429 does the same).
const isRateLimit = (e: unknown): boolean => (e as { status?: number } | undefined)?.status === 429 || /\bHTTP 429\b/.test((e as Error)?.message || '');

/** Run a fetch of a same-origin Reddit URL from *inside* the logged-in page. */
// Aggregate read counter across ALL accounts — they share this machine's single IP, so
// the budget that matters to Reddit is the total, not per-account. Rolls hourly.
let _reads = 0;
let _readsSince = Date.now();
export function readStats(): { reads: number; sinceMs: number } {
  if (Date.now() - _readsSince >= 3600_000) {
    _reads = 0;
    _readsSince = Date.now();
  }
  return { reads: _reads, sinceMs: _readsSince };
}

async function pageFetch(page: Page, url: string, opts: { anon?: boolean } = {}): Promise<any> {
  readStats(); // roll the hourly window if due
  _reads++;
  // Reads run from inside the page, so the tab must be on the reddit.com origin.
  // The user may have driven that window elsewhere — bring it back if so. A goto
  // failure is fatal for the read: continuing would run evaluate against an
  // off-origin page and produce a confusing opaque cross-origin error.
  try {
    if (new URL(page.url()).origin !== 'https://www.reddit.com') {
      await page.goto('https://www.reddit.com/', { waitUntil: 'domcontentloaded', timeout: READ_TIMEOUT_MS });
    }
  } catch (e) {
    throw new Error('Could not reach reddit.com (' + (e as Error).message + '). Re-Connect if you were logged out.');
  }
  // Politeness throttle (A15): a small randomized gap before each read so the
  // radar's own polling stays at a gentle, rate-limit-friendly pace and never batch-hammers.
  await sleep(220 + Math.floor(Math.random() * 480));
  // Time-bound the in-page read: page.evaluate waits forever on the in-page
  // promise, so a black-holed socket would hold the account's page lock (and the
  // scheduler tick) indefinitely. Race the evaluate against a timeout AND abort
  // the in-page fetch so the request is cancelled, not orphaned.
  const evaluate = page.evaluate(
    async ({ u, anon, ms }) => {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), ms);
      try {
        const r = await fetch(u, { headers: { Accept: 'application/json' }, credentials: anon ? 'omit' : 'include', signal: ctl.signal });
        if (!r.ok) {
          const err = new Error('HTTP ' + r.status) as Error & { status?: number };
          err.status = r.status; // so a 429/403 (rate limit) is distinguishable from any other read failure
          throw err;
        }
        return await r.json();
      } finally {
        clearTimeout(t);
      }
    },
    { u: url, anon: !!opts.anon, ms: READ_TIMEOUT_MS },
  );
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Reddit read timed out')), READ_TIMEOUT_MS + 2000);
  });
  try {
    return await Promise.race([evaluate, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export interface RadarPost {
  ref: string; // t3_...
  id: string;
  subreddit: string;
  title: string;
  text: string;
  author: string;
  url: string;
  score: number;
  numComments: number;
  ageHours: number;
  velocity: number; // score per hour
  commentVelocity: number; // comments per hour — a live audience discussing NOW
  momentum: number; // composite ranking signal (see scorePost)
  replyWindow: number; // 0..1: how open the "your reply will be seen" window still is
  saturated: boolean; // so many comments a new top-level reply is buried
  question: boolean; // an answerable ask — high reply-rate opportunity
  isRising: boolean; // surfaced by Reddit's own rising (accelerating) feed
  createdAt: string;
  // The comment count past which THIS post counted as saturated — 80 sub-blind, scaled
  // by the sub's baseline (up to 240). Exposed because the Inbox expires a saved pick
  // once its projected comments pass a burial line: a fixed 120 there sat BELOW the
  // Radar's line in a busy sub, so a 130-comment pick was drafted and then expired on
  // the very next Inbox read. The Inbox scales its line from this instead.
  crowdAbove: number;
}

// Grammar decides this, not vocabulary. The old alternation fired on a bare
// is/are/do/can ANYWHERE in a title ("Dogs are the best", "This is my setup"),
// flagging ~70% of posts — and a 1.15x boost that nearly everyone gets ranks no
// one. An interrogative counts only when it OPENS the title; an explicit ask
// ("looking for", "recommend", "advice") counts anywhere because it is one.
// The lead list is every auxiliary English inverts to ask: the first cut had
// is/are/does/do/can and missed "Has anyone tried", "Did anyone else get", "Will
// this work" — common real questions with no question mark. "anyone"/"anybody"
// counts anywhere for the same reason "looking for" does: it addresses the room
// ("Has anyone…", "…anyone else?"). "need help" is the other spelling of "help me".
// An auxiliary alone is not a question: English INVERTS it over the subject to ask one.
// "Has anyone tried…" asks; "Has been a rough year", "Have a great weekend", "Did it!
// First marathon", "Was in Denver last week", "Will Smith is overrated" do not — and
// accepting a bare lead brought back exactly the over-flagging this rewrite removed. So
// wh-words and anyone/anybody open a question on their own; every other auxiliary has to
// be followed by a subject it inverted over (and not be a possessive, "Will's cake").
const QUESTION_WH_RE = /^\s*(how|why|what|when|where|which|who|should|any(?:one|body))\b/i;
// …and the clause has to continue: "Did it work" asks, "Did it!" celebrates.
const QUESTION_INVERTED_RE = /^\s*(is|are|am|was|were|does|do|did|has|have|can|could|would|will)(?!['’])\s+(any(?:one|body)|some(?:one|body)|every(?:one|body)|you|u|i|we|they|he|she|it|there|this|that|my|your|these|those|the)\b(?=\s+[a-z0-9])/i;
const QUESTION_ASK_RE = /\b(recommend\w*|advice|suggestions?|thoughts on|eli5|help me|need help|looking for|tips?|any(?:one|body))\b/i;
const QUESTION_LEAD_RE = { test: (t: string) => QUESTION_WH_RE.test(t) || QUESTION_INVERTED_RE.test(t) };
export function isQuestion(title: string, body: string): boolean {
  if (title.includes('?')) return true;
  return QUESTION_LEAD_RE.test(title) || QUESTION_ASK_RE.test(title) || /\?/.test(body.slice(0, 400));
}

export interface RadarComment {
  ref: string; // t1_...
  parentRef: string; // parent_id — the post (t3_) or comment (t1_) this hangs off.
  // ^ Load-bearing: it's what lets us walk a target comment back up to the post and
  // feed the WHOLE conversation to the drafter. Do NOT try to re-derive parentage from
  // `depth`: `more` placeholders are skipped below, which leaves holes that make the
  // nearest-shallower comment the WRONG parent.
  author: string;
  text: string;
  depth: number;
  score: number;
  ageHours?: number; // for reply-window reasoning on the comment itself
  replies?: number; // DIRECT replies visible in the fetched tree (t1 children only) — a lower bound when the tree was cut
  under?: number; // every comment under it (visible + what the `more` stubs hide) — set only when it differs from `replies`
  rank?: number; // 1-based position in Reddit's sort=best order — what the audience sees first
  url?: string; // the comment's OWN permalink, so "open" lands on this comment
}

/** What a subreddit normally looks like, from the posts fetched for it in this scan.
 *  scorePost is sub-blind without it: a 10-minute-old, 0-comment post in a sub that
 *  reliably draws 40 comments has a lifetime velocity of 0 and sits at the bottom,
 *  while the fixed crowd thresholds treat a 35-comment thread in r/smallniche (a
 *  monster there) the same as in r/askreddit (dead quiet). */
export interface SubBaseline {
  baseCV: number; // typical comments/hour for the sub — the prior a fresh post's velocity is shrunk toward
  medComments: number; // median comment count — what "crowded" means HERE
}

// A baseline is only as good as its sample. Under this many posts the median IS one
// of the posts, so a lone megathread was its own "normal" (unsaturated, x4 momentum);
// below it scorePost runs sub-blind, which at least can't be fooled.
const MIN_BASELINE_POSTS = 5;
// Comments/hour is only measurable once a post has had time to collect comments: a
// /new page of 10-minute-old posts has a median of 0 comments and would call the sub
// dead. The rate is therefore taken from posts at least this old.
const MATURE_HOURS = 1;

/** Median comment count and comments/hour of a sub's posts, or null when there are too
 *  few to trust (then scorePost runs sub-blind, exactly as before). Medians, not means:
 *  one megathread would otherwise define "normal" for the whole sub. */
export function subBaseline(posts: { numComments: number; ageHours: number }[]): SubBaseline | null {
  if (posts.length < MIN_BASELINE_POSTS) return null;
  const median = (xs: number[]): number => {
    const s = [...xs].sort((a, b) => a - b);
    const mid = s.length >> 1;
    return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  };
  const medComments = median(posts.map((p) => p.numComments));
  // Per-post rates, not median-count over median-age: the median-comment post and the
  // median-age post are rarely the same post. Same floor as the group — one mature
  // megathread among young posts would otherwise be the whole rate. A 0 here is
  // harmless: scorePost never ranks below the observed velocity.
  const mature = posts.filter((p) => p.ageHours >= MATURE_HOURS);
  const baseCV = mature.length >= MIN_BASELINE_POSTS ? median(mature.map((p) => p.numComments / p.ageHours)) : 0;
  return { baseCV, medComments };
}

function ageHoursOf(d: any): number {
  return Math.max((Date.now() - (d.created_utc ?? 0) * 1000) / 3.6e6, 0.05);
}

// The sub-blind crowd thresholds (comments): saturation damping starts, the reply
// window's crowd term starts, and `saturated` flips. With a baseline the three
// scale together from `crowd` at these same 60:30:80 ratios.
const CROWD_DEFAULT = 30;
const SAT_START = 60;
const SATURATED_ABOVE = 80;
// How far a baseline may scale `crowd` above the default. Unbounded, a sample of
// megathreads (a sub that IS its daily thread) called a 500-comment thread open —
// and no reply is visible under 240 comments whatever the sub's normal.
const CROWD_SCALE_MAX = 3;

export function scorePost(d: any, baseline?: SubBaseline): RadarPost {
  const created = (d.created_utc ?? 0) * 1000;
  const ageHours = ageHoursOf(d);
  const score = d.score ?? 0;
  const numComments = d.num_comments ?? 0;
  const title = d.title ?? '';
  const text = d.selftext ?? '';
  const commentVelocity = numComments / ageHours;
  const question = isQuestion(title, text);

  // With a baseline, rank on a Bayesian velocity: half an hour of the sub's typical
  // rate is added as a prior, so a 10-minute-old post is judged by where its sub
  // usually goes rather than by the 0 comments it has had time to collect — and a
  // post that IS outpacing its sub still pulls ahead as real comments arrive. The
  // REPORTED commentVelocity stays the observed rate: the card and the Inbox's
  // comment projection read it as "what this thread is doing", not a prior.
  // Floored at the observed rate: a prior can only LIFT. Without the floor a quiet
  // sub's baseline (baseCV 0) shrank every live post there BELOW its sub-blind score —
  // the sub-aware scorer ranking a small sub's own activity under a blind one.
  const rankCV = baseline ? Math.max(commentVelocity, (numComments + 0.5 * baseline.baseCV) / (ageHours + 0.5)) : commentVelocity;
  // "Crowded" is relative to the sub. The 30-comment floor keeps a tiny sub's
  // thresholds from collapsing to single digits, which would call every thread there
  // saturated; the cap keeps a sub of megathreads from calling nothing saturated.
  const crowd = baseline ? Math.min(CROWD_SCALE_MAX * CROWD_DEFAULT, Math.max(CROWD_DEFAULT, 1.5 * baseline.medComments)) : CROWD_DEFAULT;
  const satStart = baseline ? (SAT_START / CROWD_DEFAULT) * crowd : SAT_START;
  const saturatedAbove = baseline ? (SATURATED_ABOVE / CROWD_DEFAULT) * crowd : SATURATED_ABOVE;

  // Momentum, re-shaped to match the honest promise ("adds value AND likely to
  // be SEEN") instead of the old linear (score + 3*comments)/(age+2):
  //  - LOG-weight score (Reddit's Hot sort is log10-weighted; the first 10
  //    upvotes ≈ the next 100, so linear scoring over-ranks big-total posts
  //    whose early window has already closed);
  //  - reward comment VELOCITY (a live audience discussing now) over raw count;
  //  - DAMPEN saturation (a top-level reply in an 800-comment thread is invisible);
  //  - decay with age and treat >24h threads as near-dead (necroposts).
  const scoreTerm = Math.log2(Math.max(score, 1) + 1);
  const cvTerm = Math.log2(rankCV + 1);
  const satFactor = numComments <= satStart ? 1 : Math.max(0.25, satStart / numComments);
  const ageDecay = 1 / (1 + ageHours / 6);
  // Softer necro decay than the old hard >24h => 0.15 cliff, which unfairly
  // zeroed slow-burn niche/technical subs whose discussion window runs 2-3 days.
  const necro = ageHours <= 24 ? 1 : Math.max(0.12, 1 - (ageHours - 24) / 48);
  // Controversy penalty: a brigaded/contested thread (low upvote ratio) buries a
  // reply in pile-on downvotes — don't send the account into a fight it can't win.
  const ratio = typeof d.upvote_ratio === 'number' ? d.upvote_ratio : 1;
  const controversy = ratio >= 0.75 ? 1 : Math.max(0.4, ratio / 0.75);
  const momentum = (scoreTerm + 1.6 * cvTerm) * satFactor * ageDecay * necro * controversy * (question ? 1.15 : 1);

  // Reply window: high when the thread is YOUNG and NOT yet crowded — the slot
  // where a reply both adds value and lands near the top.
  const replyWindow = Math.max(0, 1 - ageHours / 4) * (numComments < crowd ? 1 : Math.max(0.2, crowd / numComments));

  return {
    ref: d.name,
    id: d.id,
    subreddit: d.subreddit ?? '',
    title,
    text,
    author: d.author ?? '[deleted]',
    url: d.permalink ? `https://www.reddit.com${d.permalink}` : d.url ?? '',
    score,
    numComments,
    ageHours: Math.round(ageHours * 10) / 10,
    velocity: Math.round((score / ageHours) * 10) / 10,
    commentVelocity: Math.round(commentVelocity * 10) / 10,
    momentum: Math.round(momentum * 100) / 100,
    replyWindow: Math.round(replyWindow * 100) / 100,
    saturated: numComments > saturatedAbove,
    question,
    isRising: false, // set by listing() for posts from the rising feed
    createdAt: new Date(created).toISOString(),
    crowdAbove: saturatedAbove,
  };
}

/** Mark a post as surfaced by Reddit's own `rising` feed. That feed is Reddit's
 *  acceleration detector — the low-competition slot between invisible `new` and
 *  crowded `hot` — and it was only a x1.25 nudge, easily out-scored by a 3h-old
 *  thread with settled upvotes. The window floor says the same thing from the other
 *  side: a rising post is by definition still open, whatever its clock age. */
export function boostRising(p: RadarPost): RadarPost {
  p.isRising = true;
  p.momentum = Math.round(p.momentum * 1.75 * 100) / 100;
  p.replyWindow = Math.max(p.replyWindow, 0.5);
  return p;
}

async function launchContext(cx: any, dir: string): Promise<BrowserContext> {
  // Prefer the installed Chrome (channel:'chrome'); fall back to bundled Chromium.
  try {
    return await cx.launchPersistentContext(dir, { channel: 'chrome', headless: false });
  } catch {
    return await cx.launchPersistentContext(dir, { headless: false });
  }
}

async function launch(accountId: string): Promise<{ ctx: BrowserContext; page: Page }> {
  // Close any surviving context first, so a stale Chromium process can't keep the
  // profile-dir lock and deadlock the relaunch.
  const prev = sessions.get(accountId);
  if (prev) await prev.ctx.close().catch(() => {});
  const cx = await chromium();
  const ctx = await launchContext(cx, profileDir(accountId));
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  const s = { ctx, page };
  sessions.set(accountId, s);
  return s;
}

/** Whether an account currently has a live logged-in browser session. */
export function isConnected(accountId: string): boolean {
  const s = sessions.get(accountId);
  return !!s && !s.page.isClosed();
}

/** Open (or reuse) the logged-in browser and confirm we're signed in. */
export async function connect(accountId: string): Promise<{ user: string }> {
  return withPage(accountId, async () => {
    let s = sessions.get(accountId);
    if (!s || s.page.isClosed()) s = await launch(accountId);
    await s.page.goto('https://www.reddit.com/login', { waitUntil: 'domcontentloaded' }).catch(() => {});
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      if (s.page.isClosed()) break;
      await sleep(3000);
      try {
        const me = await pageFetch(s.page, 'https://www.reddit.com/api/me.json');
        if (me?.data?.name) {
          await s.page.goto('https://www.reddit.com', { waitUntil: 'domcontentloaded' }).catch(() => {});
          return { user: me.data.name };
        }
      } catch {
        /* not logged in yet */
      }
    }
    throw new Error('Timed out (or the window was closed) before Reddit login completed. Click Connect and log in within 3 minutes.');
  });
}

function live(accountId: string): { ctx: BrowserContext; page: Page } {
  const s = sessions.get(accountId);
  if (!s || s.page.isClosed()) {
    sessions.delete(accountId);
    throw new Error('Not connected to Reddit. Click Connect to open a browser and log in first.');
  }
  return s;
}

/** Your username if this session is still logged IN, or null if the read SUCCEEDED
 *  but nobody is logged in. THROWS if the read itself failed (offline, 429, timeout).
 *  That distinction is load-bearing: a caller must never treat "couldn't check" as
 *  "logged out" — doing so would disable an account's automation over a network blip. */
export async function checkSession(accountId: string): Promise<string | null> {
  const s = sessions.get(accountId);
  if (!s || s.page.isClosed()) return null;
  return withPage(accountId, async () => {
    const me = await pageFetch(s.page, 'https://www.reddit.com/api/me.json'); // throws on a failed read
    return me?.data?.name ?? null;
  });
}

/** Whether a persisted, previously-logged-in profile exists on disk. */
export function hasProfile(accountId: string): boolean {
  return existsSync(profileDir(accountId));
}

/** Relaunch an account's persisted browser context (cookies are on disk) and
 *  verify it's still logged in — WITHOUT any interactive login. Returns the
 *  username if the session is live, else null (caller marks reconnect_required).
 *  Never attempts programmatic login: credentials/CAPTCHA are the user's job. */
export async function resume(accountId: string): Promise<string | null> {
  if (!hasProfile(accountId)) return null;
  return withPage(accountId, async () => {
    let s = sessions.get(accountId);
    if (!s || s.page.isClosed()) {
      try {
        s = await launch(accountId);
      } catch {
        return null;
      }
    }
    try {
      const me = await pageFetch(s.page, 'https://www.reddit.com/api/me.json');
      return me?.data?.name ?? null;
    } catch {
      return null;
    }
  });
}

export async function disconnect(accountId: string): Promise<void> {
  // Behind the page lock so we don't close the context out from under an
  // in-flight read.
  return withPage(accountId, async () => {
    const s = sessions.get(accountId);
    sessions.delete(accountId);
    viewers.delete(accountId);
    if (s) await s.ctx.close().catch(() => {});
  });
}

/** Close every live browser session — used on a clean server shutdown/restart.
 *  Closes contexts DIRECTLY (not through the per-account page lock): a stalled
 *  in-flight read holds that lock, and closing the context is exactly what
 *  aborts it — routing through the lock would deadlock against that read. */
export async function closeAll(): Promise<void> {
  const contexts = [...sessions.values()].map((s) => s.ctx);
  sessions.clear();
  viewers.clear();
  pageLocks.clear();
  await Promise.all(contexts.map((ctx) => ctx.close().catch(() => {})));
}

/** Open `url` in THIS account's own logged-in browser window and bring it to the
 *  front, so a multi-account user always lands in the correct session (not their
 *  default browser, which may be logged in as someone else — or nobody). Uses a
 *  dedicated viewer tab so it never waits behind, or interferes with, a scan. */
export async function openThread(accountId: string, url: string): Promise<void> {
  const target = /^https?:\/\/(www\.|old\.)?reddit\.com\//i.test(url) ? url : '';
  if (!target) throw new Error('Refusing to open a non-Reddit URL in the account window.');
  const s = sessions.get(accountId);
  if (!s || s.page.isClosed()) throw new Error("Not connected — click Connect to open this account's browser first.");
  let v = viewers.get(accountId);
  if (!v || v.isClosed()) {
    v = await s.ctx.newPage();
    viewers.set(accountId, v);
  }
  await v.goto(target, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {});
  await v.bringToFront().catch(() => {});
}

// A multireddit page is dominated by its busiest member, so the per-sub /new read
// below is what gets a small sub's fresh posts into the pool at all. Capped by sub
// count: it's one read per sub, and past a dozen subs the reads outweigh the gain.
const PER_SUB_NEW_MAX_SUBS = 12;
const PER_SUB_NEW_LIMIT = 10;

export interface ListingOptions {
  // The per-sub /new reads — one per sub, up to PER_SUB_NEW_MAX_SUBS on top of the 3
  // multi reads. Off for a caller that only counts young posts (the activity sampler):
  // 15 reads to learn "3 posts under 2h" was most of an hour's budget for nothing.
  perSubNew?: boolean;
}

/** The scan over an injectable JSON read, so the read-failure policy — which errors
 *  are best-effort and which MUST reach the breaker — is pinned by a stub, not a live
 *  session. `fetchJson` throws like pageFetch: an Error whose message carries
 *  'HTTP <status>'. */
export async function listingVia(fetchJson: (url: string) => Promise<any>, subs: string[], limit = 100, opts: ListingOptions = {}): Promise<RadarPost[]> {
  if (!subs.length) return [];
  const multi = subs.join('+');
  const feedLimit = Math.max(limit, 100);
  const raw = new Map<string, any>(); // ref -> Reddit's t3 data; scored only once every sub's baseline is known
  const risingRefs = new Set<string>();
  const take = (j: any, rising = false): void => {
    for (const child of j?.data?.children ?? []) {
      if (child.kind !== 't3' || child.data?.stickied) continue;
      const ref = child.data?.name;
      if (!ref) continue;
      if (rising) risingRefs.add(ref);
      if (!raw.has(ref)) raw.set(ref, child.data);
    }
  };
  // The message keeps the 'HTTP <status>' so the scheduler's is429 still matches it.
  const readFailed = (e: unknown, what: string): Error => {
    const err = new Error(`Reddit read failed (${(e as Error).message}) for ${what}. Re-Connect if you were logged out.`) as Error & { status?: number };
    const status = (e as { status?: number } | undefined)?.status;
    if (typeof status === 'number') err.status = status;
    return err;
  };
  // 'rising' (A1) is Reddit's own accelerating-velocity feed — the low-competition
  // window between invisible `new` and crowded `hot`. Best-effort: a rising feed
  // can be empty/unavailable for a multi, and that must not fail the scan. A 429 is
  // not "unavailable": swallowed here it never reaches the scheduler's catch, the
  // breaker never trips, and the scan keeps reading while throttled.
  for (const sort of ['rising', 'hot', 'new'] as const) {
    let j: any;
    try {
      j = await fetchJson(`https://www.reddit.com/r/${multi}/${sort}.json?limit=${feedLimit}&raw_json=1`);
    } catch (e) {
      if (sort === 'rising' && !isRateLimit(e)) continue;
      throw readFailed(e, `r/${multi}/${sort}`);
    }
    take(j, sort === 'rising');
  }
  // Best-effort per sub: a private/banned/misspelled sub 404s on its own even when
  // the multi tolerated it, and that must not fail the scan either. Same 429 rule.
  if (opts.perSubNew !== false && subs.length <= PER_SUB_NEW_MAX_SUBS) {
    for (const s of subs) {
      try {
        take(await fetchJson(`https://www.reddit.com/r/${s}/new.json?limit=${PER_SUB_NEW_LIMIT}&raw_json=1`));
      } catch (e) {
        if (isRateLimit(e)) throw readFailed(e, `r/${s}/new`);
        /* skip this sub's /new */
      }
    }
  }
  // Group by the sub Reddit reports (not the watched name — case differs), so each
  // post is scored against ITS community's normal.
  const bySub = new Map<string, any[]>();
  for (const d of raw.values()) {
    const key = String(d.subreddit ?? '').toLowerCase();
    const arr = bySub.get(key) ?? [];
    arr.push(d);
    bySub.set(key, arr);
  }
  const byRef = new Map<string, RadarPost>();
  for (const datas of bySub.values()) {
    const baseline = subBaseline(datas.map((d) => ({ numComments: d.num_comments ?? 0, ageHours: ageHoursOf(d) }))) ?? undefined;
    for (const d of datas) byRef.set(d.name, scorePost(d, baseline));
  }
  for (const ref of risingRefs) {
    const p = byRef.get(ref);
    if (p) boostRising(p);
  }
  return [...byRef.values()].sort((a, b) => b.momentum - a.momentum);
}

/** New + hot posts across the watched subreddits, ranked by momentum. `limit` is
 *  floored at 100 (Reddit's page cap): the per-sub baseline is measured from these
 *  same pages, and a 40-post multi page gives a small sub 2-3 samples. */
export async function listing(accountId: string, subs: string[], limit = 100, opts: ListingOptions = {}): Promise<RadarPost[]> {
  if (!subs.length) return [];
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    return listingVia((url) => pageFetch(page, url), subs, limit, opts);
  });
}

// A proven top post considered as a REPOST source (richer than RadarPost; a repost
// cares about post type + evergreen-ness, not the radar's age-decayed momentum).
export interface TopSourcePost {
  ref: string; // t3_...
  id: string;
  subreddit: string;
  title: string;
  text: string;
  author: string;
  url: string; // external URL for link posts, else the permalink
  permalink: string;
  score: number;
  numComments: number;
  upvoteRatio: number;
  ageHours: number;
  type: 'text' | 'link' | 'image' | 'gallery' | 'video';
  question: boolean;
  timeSensitive: boolean; // dated / news / seasonal — reposts badly
  repostScore: number;
}

// Titles that signal time-sensitive / dated / event content (reposts badly).
const TIME_SENSITIVE_RE =
  /\b(19|20)\d{2}\b|\b(today|yesterday|tomorrow|tonight|breaking|updated?|update[sd]|megathread|daily|weekly|live|announce\w*|just (happened|released|launched|dropped|announced)|new (release|update|version|patch)|sale|discount|giveaway|deal|q[1-4]|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|monday|tuesday|wednesday|thursday|friday|saturday|sunday|christmas|halloween|thanksgiving|easter|black friday|cyber monday|election)\b/i;
export function isTimeSensitive(title: string): boolean {
  return TIME_SENSITIVE_RE.test(title || '');
}
export function classifyType(d: any): TopSourcePost['type'] {
  if (d.is_self) return 'text';
  if (d.is_gallery) return 'gallery';
  if (d.is_video || d.post_hint === 'hosted:video' || d.post_hint === 'rich:video') return 'video';
  if (d.post_hint === 'image' || /\.(jpe?g|png|gif|webp)$/i.test(d.url ?? '')) return 'image';
  return 'link';
}
// Repost-specific score: log-weighted score + comment engagement, quality-gated by
// upvote ratio, boosted for evergreen questions, demoted for time-sensitive titles.
// Deliberately NOT scorePost.momentum — that decays to ~0 for the old posts this
// feature targets.
export function repostabilityScore(d: any, question: boolean, timeSensitive: boolean): number {
  const score = d.score ?? 0;
  const numComments = d.num_comments ?? 0;
  const ratio = typeof d.upvote_ratio === 'number' ? d.upvote_ratio : 1;
  const scoreTerm = Math.log2(Math.max(score, 1) + 1);
  const engagement = Math.log2((numComments / Math.max(score, 1)) * 100 + 1); // discussion, not just a meme
  const quality = ratio < 0.7 ? 0.5 : 1;
  const evergreen = question ? 1.25 : 1;
  const timePenalty = timeSensitive ? 0.35 : 1;
  return Math.round((scoreTerm + 0.7 * engagement) * quality * evergreen * timePenalty * 100) / 100;
}

const topCache = new Map<string, { at: number; posts: TopSourcePost[] }>();
const TOP_TTL_MS = 5 * 60_000;

/** Top posts of the given subreddits over a time window, scored for REPOSTABILITY
 *  and filtered by a minimum age. One flaky sub can't fail the whole read; results
 *  are briefly cached (age filter re-applied on read so it survives a min-age change). */
export async function subredditTopPosts(
  accountId: string,
  subs: string[],
  opts: { t?: 'week' | 'month' | 'year' | 'all'; limit?: number; minAgeHours?: number } = {},
): Promise<TopSourcePost[]> {
  if (!subs.length) return [];
  const t = opts.t ?? 'year';
  const limit = Math.min(opts.limit ?? 25, 100);
  const minAgeHours = opts.minAgeHours ?? 0;
  const cacheKey = `${accountId}|${[...subs].sort().join('+')}|${t}|${limit}`;
  const cached = topCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TOP_TTL_MS) return cached.posts.filter((p) => p.ageHours >= minAgeHours);

  const posts = await withPage(accountId, async () => {
    const { page } = live(accountId);
    const collect = async (path: string): Promise<any[]> => {
      try {
        const j: any = await pageFetch(page, path);
        return j?.data?.children ?? [];
      } catch {
        return [];
      }
    };
    // Multireddit first; if it yields nothing (a single bad sub can break a multi),
    // fall back to reading each sub on its own so one flaky sub can't fail the route.
    let children = await collect(`https://www.reddit.com/r/${subs.join('+')}/top.json?t=${t}&limit=${limit}&raw_json=1`);
    if (!children.length && subs.length > 1) {
      const per = Math.ceil(limit / subs.length) + 5;
      for (const s of subs) children = children.concat(await collect(`https://www.reddit.com/r/${s}/top.json?t=${t}&limit=${per}&raw_json=1`));
    }
    const seen = new Set<string>();
    const out: TopSourcePost[] = [];
    for (const child of children) {
      if (child.kind !== 't3' || child.data?.stickied) continue;
      const d = child.data;
      if (seen.has(d.name)) continue;
      seen.add(d.name);
      const created = (d.created_utc ?? 0) * 1000;
      const ageHours = Math.round(Math.max((Date.now() - created) / 3.6e6, 0.05) * 10) / 10;
      const title = d.title ?? '';
      const text = d.selftext ?? '';
      const question = isQuestion(title, text);
      const timeSensitive = isTimeSensitive(title);
      out.push({
        ref: d.name,
        id: d.id,
        subreddit: d.subreddit ?? '',
        title,
        text,
        author: d.author ?? '[deleted]',
        url: d.url ?? (d.permalink ? `https://www.reddit.com${d.permalink}` : ''),
        permalink: d.permalink ? `https://www.reddit.com${d.permalink}` : '',
        score: d.score ?? 0,
        numComments: d.num_comments ?? 0,
        upvoteRatio: typeof d.upvote_ratio === 'number' ? d.upvote_ratio : 1,
        ageHours,
        type: classifyType(d),
        question,
        timeSensitive,
        repostScore: repostabilityScore(d, question, timeSensitive),
      });
    }
    return out.sort((a, b) => b.repostScore - a.repostScore);
  });
  topCache.set(cacheKey, { at: Date.now(), posts });
  return posts.filter((p) => p.ageHours >= minAgeHours);
}

/** Post + flattened comments, for reading a thread and drafting a comment reply.
 *  With `focusCommentId`, fetches THAT comment's permalink JSON so the comment
 *  (plus its ancestors via context and its replies) is guaranteed in the result —
 *  the plain post fetch is top-sorted and capped, so a linked deep/low comment is
 *  otherwise often absent. */
export async function comments(
  accountId: string,
  postId: string,
  limit = 50,
  focusCommentId?: string,
  // How many comments to keep. The chain builder passes a bigger cap: when we ask for a
  // focused comment Reddit returns its ancestors, and truncating THOSE would silently
  // degrade a draft back to post-only context — the whole bug we're fixing.
  cap = 40,
): Promise<{ post: RadarPost | null; comments: RadarComment[] }> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const id = postId.replace(/^t3_/, '');
    const fid = focusCommentId ? focusCommentId.replace(/^t1_/, '') : '';
    const url = fid
      ? `https://www.reddit.com/comments/${id}/_/${fid}.json?context=8&limit=${limit}&raw_json=1`
      : `https://www.reddit.com/comments/${id}.json?limit=${limit}&sort=top&raw_json=1`;
    const j: any = await pageFetch(page, url);
    const postData = j?.[0]?.data?.children?.[0]?.data;
    const post = postData ? scorePost(postData) : null;
    const out: RadarComment[] = [];
    const walk = (children: any[] | undefined, depth: number): void => {
      for (const c of children ?? []) {
        if (out.length >= cap) return;
        if (c.kind !== 't1') continue; // skips `more` placeholders — see parentRef's note
        const d = c.data;
        out.push({ ref: d.name, parentRef: d.parent_id ?? '', author: d.author ?? '[deleted]', text: d.body ?? '', depth, score: d.score ?? 0, url: d.permalink ? `https://www.reddit.com${d.permalink}` : undefined });
        if (d.replies && typeof d.replies === 'object') walk(d.replies?.data?.children, depth + 1);
      }
    };
    walk(j?.[1]?.data?.children, 0);
    return { post, comments: out };
  });
}

/** The pure walk that turns a fetched {post, comments} payload into the conversation chain,
 *  oldest first. Extracted from server.ts's buildChain so it is testable with a fixture —
 *  no browser, no network. Returns a REASON instead of a bare [] so the caller can say why
 *  it gave up, rather than failing silently (which is how the empty-chain bug hid). */
export function assembleChain(
  data: { post: RadarPost; comments: RadarComment[] },
  opts: { target?: string; isMine: (author: string | null | undefined) => boolean },
): { chain: ChainItem[]; reason?: string } {
  const p = data.post;
  const target = opts.target;
  const chain: ChainItem[] = [
    { kind: 'post', author: p.author, text: p.text ?? '', title: p.title, subreddit: p.subreddit, mine: opts.isMine(p.author), target: !target },
  ];
  if (target) {
    const byRef = new Map(data.comments.map((c) => [c.ref, c]));
    const up: ChainItem[] = [];
    let cur = byRef.get(target);
    const seen = new Set<string>(); // a malformed parentRef cycle must not hang the loop
    let reachedPost = false;
    while (cur && !seen.has(cur.ref)) {
      seen.add(cur.ref);
      up.push({ kind: 'comment', author: cur.author, text: cur.text, mine: opts.isMine(cur.author), target: cur.ref === target });
      if (!cur.parentRef || /^t3_/i.test(cur.parentRef)) {
        reachedPost = true;
        break;
      }
      const next = byRef.get(cur.parentRef);
      if (!next) break; // ancestor missing (deeper than Reddit's context window)
      cur = next;
    }
    up.reverse(); // walked child→parent; the prompt wants oldest→newest
    // We couldn't walk all the way to the post, so the oldest comment we DO have is not
    // actually a reply to it. Say so, rather than implying a parentage that would make the
    // conversation read as something it isn't.
    if (!reachedPost && up[0]) up[0].gapBefore = true;
    chain.push(...up);
    // The target itself isn't here (deleted, pruned, or below the context window). A
    // post-only chain would REPLACE a context string that at least carried the reply body —
    // strictly worse than doing nothing. Bail so the caller falls back.
    if (!chain.some((c) => c.target)) return { chain: [], reason: 'target_not_in_context' };
  }
  return { chain };
}

export interface MyReply {
  ref: string; // t1_ (your comment)
  parentRef: string; // parent_id — the post (t3_) or comment (t1_) you replied to
  url: string;
  body: string;
  createdUtc: number;
  subreddit: string;
}
/** YOUR recent comments — each carries parent_id, so a drafted reply can be
 *  auto-matched to the reply you actually posted (no manual "Mark posted"). */
export async function myRecentReplies(accountId: string, username: string, limit = 50): Promise<MyReply[]> {
  const u = username.replace(/[^A-Za-z0-9_-]/g, '');
  if (!u) return [];
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const j: any = await pageFetch(page, `https://www.reddit.com/user/${u}/comments.json?limit=${Math.min(limit, 100)}&raw_json=1`);
    const out: MyReply[] = [];
    for (const c of j?.data?.children ?? []) {
      if (c.kind !== 't1') continue;
      const d = c.data;
      out.push({ ref: d.name, parentRef: d.parent_id ?? '', url: d.permalink ? `https://www.reddit.com${d.permalink}` : '', body: d.body ?? '', createdUtc: d.created_utc ?? 0, subreddit: d.subreddit ?? '' });
    }
    return out;
  });
}

/** Of an account's recent comments, the bodies it has ALREADY posted in ONE thread — so a
 *  reply draft can be told what it said ELSEWHERE in the SAME thread, not just on the direct
 *  ancestor path the chain walks. Pure over a pre-fetched listing (one read, reused across a
 *  sweep); filters by the post id in each comment's permalink and drops any body the chain
 *  already shows, so nothing is duplicated. */
export function ownThreadComments(myComments: { url?: string; body: string }[], postRef: string, excludeTexts: string[] = []): string[] {
  const id = (postRef || '').replace(/^t3_/i, '');
  if (!id) return [];
  const exclude = new Set(excludeTexts.map((t) => (t || '').trim()).filter(Boolean));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of myComments) {
    const cid = /\/comments\/([a-z0-9]+)/i.exec(String(c.url || ''))?.[1];
    if (cid !== id) continue;
    const body = (c.body || '').trim();
    if (!body || exclude.has(body) || seen.has(body)) continue;
    seen.add(body);
    out.push(body);
  }
  return out;
}

export interface MyPost {
  ref: string; // t3_ (your post)
  title: string;
  text: string; // selftext — where a self-post actually says who you are ("34F, 3 months in")
  url: string;
  subreddit: string;
  createdUtc: number;
}
/** YOUR recent submissions — to auto-match a reworded "New post" to the post you
 *  actually submitted (by subreddit + title). */
export async function myRecentPosts(accountId: string, username: string, limit = 25): Promise<MyPost[]> {
  const u = username.replace(/[^A-Za-z0-9_-]/g, '');
  if (!u) return [];
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const j: any = await pageFetch(page, `https://www.reddit.com/user/${u}/submitted.json?limit=${Math.min(limit, 100)}&raw_json=1`);
    const out: MyPost[] = [];
    for (const c of j?.data?.children ?? []) {
      if (c.kind !== 't3') continue;
      const d = c.data;
      out.push({ ref: d.name, title: d.title ?? '', text: d.selftext ?? '', url: d.permalink ? `https://www.reddit.com${d.permalink}` : d.url ?? '', subreddit: d.subreddit ?? '', createdUtc: d.created_utc ?? 0 });
    }
    return out;
  });
}

/** Follow a Reddit share shortlink (/r/x/s/CODE, the mobile "Copy link" format) or
 *  any redirect to its canonical URL, so the post/comment id can be extracted from
 *  it. Same-origin fetch from the logged-in page follows the 302. Best-effort. */
export async function resolveUrl(accountId: string, url: string): Promise<string | null> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    try {
      return await page.evaluate(async (u: string) => {
        const r = await fetch(u, { redirect: 'follow' });
        return r.url || null;
      }, url);
    } catch {
      return null;
    }
  });
}

// Reddit never returns a whole comment tree: past the requested depth (or the comment
// budget) a subtree collapses to ONE `more` stub whose `count` is how many comments it
// stands for — the whole SUBTREE, at every depth, never a direct-reply count. So a walk
// that skips stubs reads a 40-reply comment as 0 or 1, and a walk that adds a stub to
// the direct figure calls a 3-reply comment with a 40-deep argument under it "43
// direct". The three counters keep three questions apart: what the drafter's "8 or
// more direct replies" rule reads (visible direct only), the subtree size, and the
// Tracked pill's "how many replied" (repliedCount), where a stub at the child level IS
// people who replied — reading it as 0 froze the pill.

/** Replies DIRECTLY under a comment: its visible t1 children only. A lower bound when
 *  the tree was cut — how many of a stub's comments are direct is unknowable here. */
export function directReplyCount(replies: unknown): number {
  const kids = (replies as any)?.data?.children;
  if (!Array.isArray(kids)) return 0;
  let n = 0;
  for (const c of kids) if (c?.kind === 't1') n++;
  return n;
}

/** Every comment under a list of children, recursively, stub-aware — the subtree size. */
export function descendantCount(children: unknown): number {
  let n = 0;
  for (const c of Array.isArray(children) ? children : []) {
    if (c?.kind === 'more') n += Number(c.data?.count) || 0;
    else if (c?.kind === 't1') n += 1 + descendantCount(c.data?.replies?.data?.children);
  }
  return n;
}

/** How many replied to a comment: its visible t1 children plus what the `more` stubs
 *  at that SAME level stand for. Unlike directReplyCount a stub counts here — a cut tree
 *  must not read as "nobody replied" — and unlike descendantCount a grandchild's own
 *  stubs do not: the fetch is depth-limited so those never arrive. A slight over-count
 *  when a child-level stub hides a subtree; an honest lower bound was the alternative. */
export function repliedCount(replies: unknown): number {
  const kids = (replies as any)?.data?.children;
  if (!Array.isArray(kids)) return 0;
  let n = 0;
  for (const c of kids) {
    if (c?.kind === 't1') n++;
    else if (c?.kind === 'more') n += Number(c.data?.count) || 0;
  }
  return n;
}

// The focused listing can carry ancestors (Reddit adds context on its own for some
// comments); the target is found by name, never assumed to be the root.
function findComment(children: unknown, name: string): any {
  for (const c of Array.isArray(children) ? children : []) {
    if (c?.kind !== 't1') continue;
    if (String(c.data?.name ?? '').toLowerCase() === name) return c.data;
    const hit = findComment(c.data?.replies?.data?.children, name);
    if (hit) return hit;
  }
  return null;
}

/** A comment's reply count over an injectable read (see commentReplyCount). `commentRef`
 *  is a t1_ fullname (TWO reads: info.json for the post id, then the focused thread —
 *  info.json carries no reply count for a comment and nothing resolves a t1_ alone to
 *  its tree) or the comment's permalink URL (ONE read). Contract matches accountMetaVia:
 *  THROWS on 429 so the scheduler's breaker sees it; null on any other failed read, an
 *  unknown ref, or a comment the read no longer finds — none of which is evidence. */
export async function commentReplyCountVia(fetchJson: (url: string) => Promise<any>, commentRef: string): Promise<number | null> {
  const raw = (commentRef ?? '').trim();
  let name = '';
  let url = '';
  try {
    if (/^https?:\/\//i.test(raw)) {
      const clean = (raw.split('?')[0] ?? raw).replace(/\/+$/, '');
      const m = /\/comments\/[a-z0-9]+\/[^/]+\/([a-z0-9]+)$/i.exec(clean);
      if (!m) return null; // a share link or a post URL is not a comment permalink
      name = 't1_' + m[1]!.toLowerCase();
      url = clean + '.json';
    } else if (/^t1_[a-z0-9]+$/i.test(raw)) {
      name = raw.toLowerCase();
      const j: any = await fetchJson(`https://www.reddit.com/api/info.json?id=${encodeURIComponent(name)}&raw_json=1`);
      const d = j?.data?.children?.[0]?.data;
      const link = String(d?.link_id ?? '').replace(/^t3_/, '');
      if (!link) return null;
      url = `https://www.reddit.com/comments/${link}/_/${name.slice(3)}.json`;
    } else {
      return null;
    }
    // depth=2, as topComments: at depth=1 the focused comment's OWN replies collapse to a
    // single stub, so its count would be the whole subtree. limit is a precision knob
    // only — past it the rest is a child-level stub, which repliedCount still counts.
    const t: any = await fetchJson(`${url}?depth=2&limit=100&raw_json=1`);
    const target = findComment(t?.[1]?.data?.children, name);
    return target ? repliedCount(target.replies) : null;
  } catch (e) {
    if (isRateLimit(e)) throw e;
    return null;
  }
}

/** How many replied to one of your tracked comments — the Tracked page's "N replies"
 *  pill. thingStatsMany (the scheduler's batched score read) cannot supply it: info.json
 *  has no reply count for a t1_, and dropping thingStats's thread walk froze the pill.
 *  Throws on 429 (and when not connected), null otherwise — see commentReplyCountVia. */
export async function commentReplyCount(accountId: string, commentRef: string): Promise<number | null> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    return commentReplyCountVia((url) => pageFetch(page, url), commentRef);
  });
}

/** Current score + reply count for one of your posted things (for tracking). */
export async function thingStats(accountId: string, fullname: string): Promise<{ score: number; replies: number; url?: string } | null> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const j: any = await pageFetch(page, `https://www.reddit.com/api/info.json?id=${encodeURIComponent(fullname)}&raw_json=1`);
    const d = j?.data?.children?.[0]?.data;
    if (!d) return null;
    let replies = d.num_comments ?? 0; // correct for posts (t3_)
    if (fullname.startsWith('t1_') && d.permalink) {
      // Comments carry no reply count in info.json — count descendants from the thread.
      try {
        const t: any = await pageFetch(page, `https://www.reddit.com${d.permalink}.json?raw_json=1&limit=500`);
        const target = t?.[1]?.data?.children?.[0]?.data;
        replies = descendantCount(target?.replies?.data?.children);
      } catch {
        /* keep the num_comments fallback */
      }
    }
    return { score: d.score ?? 0, replies, url: d.permalink ? `https://www.reddit.com${d.permalink}` : undefined };
  });
}

const INFO_BATCH = 100; // Reddit's cap on ids per /api/info call

/** Split fullnames into /api/info-sized batches. Drops anything that isn't a t1_/t3_
 *  fullname (a stray permalink or '' would 400 the WHOLE batch) and dedupes, so the
 *  call count is a function of distinct valid ids, not of what the caller passed. */
export function chunkFullnames(fullnames: string[], size = INFO_BATCH): string[][] {
  const ids = [...new Set(fullnames.map((f) => (f ?? '').trim()).filter((f) => /^t[13]_[a-z0-9]+$/i.test(f)))];
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

/** One /api/info page → fullname → live score (+ num_comments for posts). Pure, so the
 *  batch path is testable from a fixture. */
export function parseInfoStats(json: unknown, into = new Map<string, { score: number; numComments?: number }>()): Map<string, { score: number; numComments?: number }> {
  for (const c of (json as any)?.data?.children ?? []) {
    const d = c?.data;
    if (!d?.name) continue;
    const row: { score: number; numComments?: number } = { score: d.score ?? 0 };
    if (c.kind === 't3') row.numComments = d.num_comments ?? 0;
    into.set(d.name, row);
  }
  return into;
}

/** Live scores for MANY tracked things in one read per 100 — the scheduler's path.
 *  thingStats walks a comment's thread for its reply count, a second read per item;
 *  across a few hundred tracked replies that is the whole hourly read budget. Here
 *  a comment gets its score only (a post also gets num_comments). Contract matches
 *  thingStats: a THROW means the read failed and says nothing about any item; an id
 *  ABSENT from the map means Reddit answered and didn't return it — which is why one
 *  failed batch throws rather than silently leaving its 100 ids absent as "gone". */
export async function thingStatsMany(accountId: string, fullnames: string[]): Promise<Map<string, { score: number; numComments?: number }>> {
  const batches = chunkFullnames(fullnames);
  const out = new Map<string, { score: number; numComments?: number }>();
  if (!batches.length) return out;
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    for (const ids of batches) {
      parseInfoStats(await pageFetch(page, `https://www.reddit.com/api/info.json?id=${encodeURIComponent(ids.join(','))}&raw_json=1`), out);
    }
    return out;
  });
}

/** A subreddit's rules, formatted for a drafting prompt (cached by the caller). */
export async function subredditRules(accountId: string, sub: string): Promise<string> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const j: any = await pageFetch(page, `https://www.reddit.com/r/${sub.replace(/[^A-Za-z0-9_]/g, '')}/about/rules.json?raw_json=1`);
    const lines: string[] = [];
    for (const r of j?.rules ?? []) {
      const name = r.short_name || r.violation_reason || '';
      const desc = (r.description || '').replace(/\s+/g, ' ').trim();
      lines.push(`- ${name}${desc ? ': ' + desc.slice(0, 240) : ''}`);
    }
    return lines.join('\n');
  });
}

export interface InboxReply {
  ref: string; // t1_...
  parentRef: string; // what they replied TO (your post t3_, or your comment t1_)
  linkRef: string; // the t3_ of the thread, so we can fetch the whole chain
  author: string;
  text: string;
  subreddit: string;
  linkTitle: string;
  url?: string;
  unread: boolean;
}

/** Parse an inbox listing into replies. Pure + exported so a FIXTURE can pin the linkRef
 *  recovery below — the bug it fixes survived for days precisely because this parsing lived
 *  inside a browser callback that nothing could test.
 *
 *  THE TRAP: /message/inbox.json returns comment replies with kind 't1' but the MESSAGE
 *  serialization — they carry context / subject / was_comment / link_title / parent_id and
 *  NOT the comment-only link_id (or link_author). So `d.link_id ?? ''` was permanently '',
 *  and buildChain bailed at its very first guard on EVERY reply: drafts silently fell back
 *  to a one-line context string instead of the real thread — the exact regression the chain
 *  was built to fix. Recover the thread ref from what a message DOES carry. (PRAW reads
 *  `context` before `link_id` for the same reason.) */
export function parseInbox(json: unknown): InboxReply[] {
  const j = json as any;
  const out: InboxReply[] = [];
  for (const child of j?.data?.children ?? []) {
    if (child?.kind !== 't1') continue; // comment/post replies; skip PMs (t4)
    const d = child.data ?? {};
    const parent: string = d.parent_id ?? '';
    const ctxId = /\/comments\/([a-z0-9]+)/i.exec(String(d.context ?? ''))?.[1];
    out.push({
      ref: d.name,
      parentRef: parent,
      // link_id FIRST so this stays correct if Reddit ever starts sending it; then a t3_
      // parent (they replied to your POST); then the post id inside the context permalink.
      linkRef: d.link_id || (/^t3_/i.test(parent) ? parent : ctxId ? `t3_${ctxId}` : ''),
      author: d.author ?? '[deleted]',
      text: d.body ?? '',
      subreddit: d.subreddit ?? '',
      linkTitle: d.link_title ?? '',
      url: d.context ? `https://www.reddit.com${d.context}` : undefined,
      unread: !!d.new,
    });
  }
  return out;
}

/** Replies to YOUR posts/comments — to keep conversations going. */
export async function inbox(accountId: string, limit = 25): Promise<InboxReply[]> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    return parseInbox(await pageFetch(page, `https://www.reddit.com/message/inbox.json?limit=${limit}&raw_json=1`));
  });
}

/** Resolve a pasted comment permalink to its t1_ fullname (best-effort). */
export async function resolveThing(accountId: string, url: string, expectAuthor?: string): Promise<string | null> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const clean = (url.split('?')[0] ?? url).replace(/\/+$/, '');
    try {
      const j: any = await pageFetch(page, `${clean}.json?raw_json=1&limit=1`);
      if (!Array.isArray(j)) return null;
      const post = j?.[0]?.data?.children?.[0]?.data; // t3_ submission
      const comment = j?.[1]?.data?.children?.[0]?.data; // t1_ linked/top comment
      const norm = (s?: string) => (s ?? '').replace(/^\/?u\//i, '').toLowerCase();
      if (expectAuthor) {
        const want = norm(expectAuthor);
        if (comment && norm(comment.author) === want) return comment.name;
        if (post && norm(post.author) === want) return post.name;
        return null; // never store a thing the user didn't author (e.g. a stranger's top comment)
      }
      // No author known: only trust a genuine comment permalink, not a thread URL.
      const isCommentPermalink = /\/comments\/[^/]+\/[^/]+\/[^/]+/.test(clean);
      return isCommentPermalink ? comment?.name ?? null : null;
    } catch {
      return null;
    }
  });
}

// 400 chars cut a long answer mid-sentence — Claude then "improved on" points the
// comment had actually made further down. 1500 holds the whole of most.
const TOP_COMMENT_CHARS = 1500;

/** The top-level comments of a fetched thread, in feed order, as the drafter sees them.
 *  Pure + exported so the reply counting (the `more`-stub trap above) is pinned by a
 *  fixture rather than by a live thread. */
export function parseTopComments(json: unknown, n: number, now = Date.now()): RadarComment[] {
  const out: RadarComment[] = [];
  for (const c of (json as any)?.[1]?.data?.children ?? []) {
    if (c?.kind !== 't1') continue; // a trailing `more` stub isn't a comment anyone reads
    const d = c.data ?? {};
    const ageHours = d.created_utc ? Math.round(Math.max((now - d.created_utc * 1000) / 3.6e6, 0.05) * 10) / 10 : undefined;
    // The drafter's "8 or more direct replies" rule reads `replies`, so it must be the
    // direct count; the subtree a stub hides is a separate fact, reported as `under`.
    const replies = directReplyCount(d.replies);
    const under = descendantCount(d.replies?.data?.children);
    out.push({
      ref: d.name,
      parentRef: d.parent_id ?? '',
      author: d.author ?? '[deleted]',
      text: String(d.body ?? '').slice(0, TOP_COMMENT_CHARS),
      depth: 0,
      score: d.score ?? 0,
      ageHours,
      replies,
      ...(under !== replies ? { under } : {}),
      rank: out.length + 1,
      url: d.permalink ? `https://www.reddit.com${d.permalink}` : undefined,
    });
    if (out.length >= n) break;
  }
  return out;
}

/** A few top comments for a post, to give Claude comment-level context. */
export async function topComments(accountId: string, postId: string, n = 3): Promise<RadarComment[]> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const id = postId.replace(/^t3_/, '');
    // sort=best is what real readers see first (Wilson lower-bound), so Claude
    // reasons against the same comments the audience does — not raw `top`.
    // depth=2 (not 1): at depth=1 every top comment's replies collapse to a single
    // `more` stub, so its reply count read as 0 or 1 no matter the thread. One read
    // either way. `limit` counts comments at EVERY depth, so at depth=2 the top
    // comment's own replies eat a budget sized for depth=1 (n*2) and the 2nd/3rd top
    // comments never arrive — hence a floor and six per wanted comment.
    const j: any = await pageFetch(page, `https://www.reddit.com/comments/${id}.json?limit=${Math.max(20, n * 6)}&sort=best&raw_json=1&depth=2`);
    return parseTopComments(j, n);
  });
}

export interface FetchedThing {
  ref: string; // t3_ or t1_
  kind: 'post' | 'comment';
  subreddit: string;
  title: string;
  text: string;
  author: string;
  url: string;
  score: number;
  replies: number;
}

/** Read a post/comment's CURRENT content from a pasted permalink or a fullname.
 *  Used to manually add something to tracking, and to re-read the live text at
 *  track time (so we store what's actually on Reddit, not a stale copied draft). */
export async function fetchThing(accountId: string, urlOrRef: string): Promise<FetchedThing | null> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    const raw = (urlOrRef ?? '').trim();
    if (!raw) return null;
    const fromData = (d: any, kind: 'post' | 'comment'): FetchedThing => ({
      ref: d.name,
      kind,
      subreddit: d.subreddit ?? '',
      title: d.title ?? '',
      text: (d.selftext ?? d.body ?? '') as string,
      author: d.author ?? '[deleted]',
      url: d.permalink ? `https://www.reddit.com${d.permalink}` : raw,
      score: d.score ?? 0,
      replies: d.num_comments ?? (d.replies && typeof d.replies === 'object' ? d.replies?.data?.children?.length ?? 0 : 0),
    });
    if (/^t[13]_[a-z0-9]+$/i.test(raw)) {
      const j: any = await pageFetch(page, `https://www.reddit.com/api/info.json?id=${encodeURIComponent(raw)}&raw_json=1`);
      const d = j?.data?.children?.[0]?.data;
      return d ? fromData(d, raw.startsWith('t1_') ? 'comment' : 'post') : null;
    }
    try {
      const clean = (raw.split('?')[0] ?? raw).replace(/\/+$/, '');
      const j: any = await pageFetch(page, `${clean}.json?raw_json=1&limit=1`);
      if (!Array.isArray(j)) return null;
      const post = j?.[0]?.data?.children?.[0]?.data;
      const comment = j?.[1]?.data?.children?.[0]?.data;
      const isCommentPermalink = /\/comments\/[^/]+\/[^/]+\/[^/]+/.test(clean);
      if (isCommentPermalink && comment) return fromData(comment, 'comment');
      if (post) return fromData(post, 'post');
      return comment ? fromData(comment, 'comment') : null;
    } catch {
      return null;
    }
  });
}

export interface AccountMeta {
  user: string;
  karma: number;
  ageDays: number;
}

/** The account's live karma + age over an injectable read. Contract: THROWS on 429,
 *  null otherwise — any other failed read, or a page nobody is logged into. The
 *  scheduler's meta-refresh loop is one of its callers, and a blanket catch here kept
 *  its 429 from ever reaching the breaker. */
export async function accountMetaVia(fetchJson: (url: string) => Promise<any>): Promise<AccountMeta | null> {
  let me: any;
  try {
    me = await fetchJson('https://www.reddit.com/api/me.json');
  } catch (e) {
    if (isRateLimit(e)) throw e;
    return null;
  }
  const d = me?.data;
  if (!d?.name) return null;
  const karma = d.total_karma ?? (d.link_karma ?? 0) + (d.comment_karma ?? 0);
  const created = (d.created_utc ?? 0) * 1000;
  const ageDays = created ? Math.round(Math.max(0, (Date.now() - created) / 864e5) * 10) / 10 : 0;
  return { user: d.name, karma, ageDays };
}

/** The account's live karma + age, for subreddit eligibility hints (A11/A12).
 *  Throws on 429 (and when not connected), null otherwise — see accountMetaVia. */
export async function accountMeta(accountId: string): Promise<AccountMeta | null> {
  return withPage(accountId, async () => {
    const { page } = live(accountId);
    return accountMetaVia((url) => pageFetch(page, url));
  });
}

