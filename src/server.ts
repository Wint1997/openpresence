import express from 'express';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { utimesSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { config, PLATFORMS, type Platform } from './config.js';
import { db, newId, maintenance, type AccountRow } from './db.js';
import { adapterFor } from './adapters/index.js';
import { draftReplies, analyzeReddit, rewordPosts, refineDraft, learnAccount, checkAngles, verdictsAligned, type ChainItem, type AngleItem, type RadarOptions } from './claude.js';
import * as redditBrowser from './reddit-browser.js';
import * as tracking from './tracking.js';
import * as profile from './profile.js';
import * as usage from './usage.js';
import * as queue from './queue.js';
import * as settings from './settings.js';
import * as knowledge from './knowledge.js';
import * as events from './events.js';
import { draftLimiter, humanLimiter, claudeQueueCounts, maxSimilarity, bestByKind, bestRepostMatch } from './guards.js';
import { logActivity, recentActivity } from './activity.js';
import { TELL_RULES } from './linter.js';
import { readFileSync } from 'node:fs';

const APP_VERSION: string = (() => {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

export const app = express();

// --- Local-only access guard (first middleware) -----------------------------
// The API is unauthenticated by design (single-user local tool). Defend it two
// ways without adding an auth system: (1) reject any request whose Host header
// isn't our loopback address — defeats DNS-rebinding attacks from a web page the
// user visits; (2) reject cross-site state-changing requests via Sec-Fetch-Site
// — stops body-less cross-site POSTs to shutdown/restart/run-automation.
const loopbackBound = config.host === '127.0.0.1' || config.host === 'localhost' || config.host === '::1';
const ALLOWED_HOSTS = new Set([`localhost:${config.port}`, `127.0.0.1:${config.port}`, `[::1]:${config.port}`]);
app.use((req, res, next) => {
  if (loopbackBound && !ALLOWED_HOSTS.has(req.headers.host ?? '')) {
    res.status(403).json({ error: 'Forbidden host.' });
    return;
  }
  const m = req.method.toUpperCase();
  // Cross-site check for every state-changing method AND every /api/ read. The heavy
  // GETs here (radar/comments/thread/top-posts) drive live authenticated Reddit fetches,
  // so a cross-site GET from any page you visit could make your account emit read bursts
  // you never asked for. Static assets
  // (the UI itself) and direct navigation stay open: 'none' is a typed URL/bookmark, and
  // a missing header means a non-browser client (e.g. curl), which isn't a CSRF
  // vector. Only a real cross-site browser request carries 'cross-site'/'same-site'.
  const guarded = req.path.startsWith('/api/') || (m !== 'GET' && m !== 'HEAD');
  if (guarded) {
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') {
      res.status(403).json({ error: 'Cross-site request blocked.' });
      return;
    }
  }
  next();
});

app.use(express.json({ limit: '1mb' }));

const publicDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
app.use(express.static(publicDir));

// Wrap async handlers so thrown errors become clean 400/500 JSON.
type Handler = (req: express.Request, res: express.Response) => Promise<unknown>;
const h = (fn: Handler): express.RequestHandler => (req, res) => {
  Promise.resolve(fn(req, res)).catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) res.status(400).json({ error: message });
  });
};

function accountRow(id: string): AccountRow {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as AccountRow | undefined;
  if (!row) throw new Error('Account not found.');
  return row;
}

function parseConfig(row: AccountRow): Record<string, unknown> {
  try {
    return JSON.parse(row.config || '{}');
  } catch {
    return {};
  }
}

function ctxFor(row: AccountRow) {
  return { accountId: row.id, handle: row.handle, config: parseConfig(row) };
}

// Knowledge-base material to ground a draft for this account, relevance-ranked
// against `query` (the thread/topic being drafted for). '' when nothing enabled.
function kbFor(accountId: string, query?: string): string {
  return knowledge.contextFor(accountId, { query });
}

// The full grounding context for drafting a REPLY — assembled once so every
// drafting path (on-demand /reddit/draft AND auto-monitor) gets the same signals
// (per-sub winners, knowledge, per-sub voice, edit-pairs) instead of
// dropping them on two of three paths. Exported so a test can drive THIS supplier into
// buildPrompt and assert the assembled string (the renderer-only tests can't fail when a
// key here is misnamed — the bug that has shipped three times in this repo).
export function replyCtx(
  row: AccountRow,
  subreddit: string | null,
  query: string,
  extra: { avoidTells?: string[]; chain?: ChainItem[]; threadSelf?: string[]; topComments?: { author: string; text: string; score?: number }[] } = {},
) {
  const sub = subreddit || null;
  const pairs = tracking.editPairs(row.id, sub);
  return {
    examples: tracking.examplesFor(row.id, sub, pairs), // owns the crossSub + dedup rules, and is tested

    knowledge: kbFor(row.id, query),
    voiceProfile: sub ? tracking.getVoice(sub) ?? undefined : undefined,
    editPairs: pairs,
    avoidTells: extra.avoidTells,
    chain: extra.chain,
    threadSelf: extra.threadSelf, // the account's OTHER comments in this thread — don't contradict them
    topComments: extra.topComments, // what's ALREADY been said in the thread — don't restate it (the angle check used to find this out only after the draft was spent)
    selfName: accountUsername(row) || undefined,
    usageTag: row.id, // attribute this draft's Claude tokens/cost to the account
    ...profile.approved(row.id), // selfFacts/selfVoice — only if the human approved them
  };
}

/** Everything this account has ALREADY said in a thread, so a reply can't contradict a
 *  comment it left OFF the ancestor path (the chain only walks the reply's ancestors). One
 *  read of the account's own recent comments — or reuse a per-sweep cache. Deduped against
 *  the chain's own [YOU] items so nothing repeats. 429 propagates (breaker); other failures
 *  degrade to none. */
async function ownThreadSelf(row: AccountRow, postRef: unknown, chain: ChainItem[], cache?: { url?: string; body: string }[]): Promise<string[]> {
  const user = accountUsername(row);
  const postId = typeof postRef === 'string' ? postRef : '';
  if (!user || !postId) return [];
  let mine = cache;
  if (!mine) {
    try {
      mine = await redditBrowser.myRecentReplies(row.id, user, 100);
    } catch (e) {
      if (is429(e)) throw e;
      return [];
    }
  }
  return redditBrowser.ownThreadComments(
    mine,
    postId,
    chain.filter((c) => c.mine).map((c) => c.text),
  );
}

/** Resolve the conversation for a drafting request, best source first:
 *   1. build it LIVE from {postRef,targetRef} — always current, always correct;
 *   2. a chain the client persisted (an Inbox row drafted hours later / no session);
 *   3. nothing — the caller's plain `context` string, i.e. exactly today's behavior.
 *  A client-supplied chain is never trusted: bounded, sliced, and `mine` is recomputed
 *  server-side from the account handle. */
async function resolveChain(
  row: AccountRow,
  b: { postRef?: unknown; targetRef?: unknown; chain?: unknown },
  sink?: { topComments?: { author: string; text: string; score?: number }[] }, // filled by buildChain's live read — see there
): Promise<ChainItem[]> {
  const postRef = typeof b.postRef === 'string' ? b.postRef : '';
  const targetRef = typeof b.targetRef === 'string' ? b.targetRef : null;
  if (postRef) {
    const live = await buildChain(row, { postRef, targetRef }, sink).catch(() => []);
    if (live.length) return live;
  }
  if (!Array.isArray(b.chain)) return [];
  // Bound it, but keep BOTH ends: the chain is oldest-first, so a plain slice(0,12)
  // would throw away the target (it's last) and keep only ancient ancestors.
  const arr = b.chain as Record<string, unknown>[];
  const bounded = arr.length <= 12 ? arr : [arr[0]!, ...arr.slice(-11)];
  return bounded.map((c) => ({
    kind: c.kind === 'post' ? 'post' : 'comment',
    author: String(c.author ?? '').slice(0, 40),
    text: String(c.text ?? '').slice(0, 2500),
    title: c.title ? String(c.title).slice(0, 300) : undefined,
    subreddit: c.subreddit ? String(c.subreddit).slice(0, 40) : undefined,
    mine: isMine(row, String(c.author ?? '')), // recomputed — never trust the client
    target: !!c.target,
  }));
}

/** Is this author the account itself? Case-insensitive; never true for a blank handle
 *  (an unconnected account would otherwise "own" every [deleted] author). */
function isMine(row: AccountRow, author: string | null | undefined): boolean {
  const me = accountUsername(row).toLowerCase();
  return !!me && (author ?? '').trim().toLowerCase().replace(/^u\//, '') === me;
}

/** The post + every comment above `targetRef`, oldest first, each marked with whether
 *  THIS account wrote it. The single source of truth for reply context: six paths used
 *  to hand-build their own string and had drifted into seven different ones.
 *  Reddit's `?context=8` focus fetch returns exactly these ancestors, so this is one
 *  read. Degrades to post-only rather than throwing — a partial chain still beats the
 *  title-only string this replaces. */
async function buildChain(
  row: AccountRow,
  opts: { postRef: string; targetRef?: string | null },
  // Optional side channel: the thread's top-level comments from the SAME read, so a reply
  // draft can see what has already been said (assembleChain keeps only the ancestor path,
  // so the draft restated the +120 top comment and got buried; the angle check only found
  // out after the draft was spent). A side channel, not a changed return type, so every
  // existing caller stays exactly as it is.
  sink?: { topComments?: { author: string; text: string; score?: number }[] },
): Promise<ChainItem[]> {
  // Every giving-up path says WHY. This returned a bare [] from four places with no signal,
  // so when it started failing on 100% of replies (an inbox payload with no link_id) nothing
  // reported it — the drafts just quietly got worse. Same return values; now it narrates.
  const bail = (reason: string, extra: Record<string, unknown> = {}): ChainItem[] => {
    slog('chain.empty', { account: row.id, postRef: opts.postRef, target: opts.targetRef ?? null, reason, ...extra });
    return [];
  };
  const postId = (opts.postRef || '').replace(/^t3_/i, '');
  // Split deliberately: these two had entirely different remedies and were indistinguishable.
  if (!postId) return bail('no_post_ref');
  if (!redditBrowser.isConnected(row.id)) return bail('not_connected');
  const target = opts.targetRef && /^t1_/i.test(opts.targetRef) ? opts.targetRef : undefined;
  const data = await redditBrowser.comments(row.id, postId, 100, target, 80).catch((e) => {
    // A blanket catch here defeats the caller's deliberate .catch(rethrow429): a rate-limited
    // sweep would silently degrade every draft instead of tripping the breaker. Same bug
    // CLAUDE.md records for detectPosted.
    if (is429(e)) throw e;
    bail('fetch_failed', { err: String((e as Error)?.message ?? e).slice(0, 200) });
    return null;
  });
  if (!data?.post) return bail('no_post_data');
  if (sink) {
    // Top-level, not the target, not this account's own, best-scored first. Bounded so the
    // block stays a summary of "what's taken", not a second copy of the thread.
    // For a COMMENT target the read above is Reddit's focused (?context=8) listing, which
    // holds only the ancestor path plus the focused subtree — never the sibling top-level
    // comments — so the sink came back empty, or as one duplicate of the chain, on every
    // reply-to-a-comment draft. Take one extra plain read of the thread's best comments
    // there; the post-target read already has the whole first level.
    let pool: { ref: string; author: string; text: string; score?: number }[] = data.comments.filter((c) => c.depth === 0);
    if (target) {
      pool = await redditBrowser.topComments(row.id, postId, 6).catch((e) => {
        if (is429(e)) throw e;
        return [];
      });
    }
    sink.topComments = pool
      .filter((c) => c.ref !== target && !isMine(row, c.author) && c.text.trim())
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, 5)
      .map((c) => ({ author: c.author, text: c.text.slice(0, 600), score: c.score }));
  }
  // Pass the narrowed post explicitly — the guard above narrows data.post, but not when the
  // whole object is handed over.
  const { chain, reason } = redditBrowser.assembleChain({ post: data.post, comments: data.comments }, { target, isMine: (a) => isMine(row, a) });
  if (reason) return bail(reason, { comments: data.comments.length });
  return chain;
}

// --- Metadata ---------------------------------------------------------------
app.get('/api/platforms', h(async (_req, res) => {
  res.json(
    PLATFORMS.map((p) => ({
      platform: p,
      configFields: adapterFor(p).configFields ?? [], // the only field the UI reads
    })),
  );
}));

// --- Accounts ---------------------------------------------------------------
app.get('/api/accounts', h(async (_req, res) => {
  const rows = db
    .prepare('SELECT id, platform, handle, display, persona, config, status, created_at FROM accounts ORDER BY created_at')
    .all() as unknown as AccountRow[];
  const metaRows = new Map(
    (db.prepare('SELECT account_id, karma, age_days FROM account_meta').all() as unknown as {
      account_id: string;
      karma: number | null;
      age_days: number | null;
    }[]).map((m) => [m.account_id, m]),
  );
  res.json(
    rows.map((r) => {
      const meta = metaRows.get(r.id);
      return {
        ...r,
        config: parseConfig(r),
        connected: r.platform === 'reddit' ? redditBrowser.isConnected(r.id) : undefined,
        resuming: r.platform === 'reddit' ? resumingSessions.has(r.id) : undefined, // boot-resume in flight → "connecting…", not "not connected"
        // Has this account EVER logged in (a saved profile on disk)? Lets the UI tell
        // "brand new, needs onboarding" from "set up already, just not connected" —
        // otherwise closing a window re-runs the first-run checklist at you.
        hasProfile: r.platform === 'reddit' ? redditBrowser.hasProfile(r.id) : undefined,
        // Status only — the profile text itself is a separate fetch. The card just needs
        // to say learned / needs review / not yet.
        learned: r.platform === 'reddit' ? profile.get(r.id)?.status ?? null : undefined,
        // Usage meter (today + trailing 7 days of Claude tokens/cost, + posts recorded
        // today). Activity, NOT remaining quota — the CLI can't report the Max cap.
        usage: r.platform === 'reddit' ? { ...usage.forAccount(r.id), postsToday: usage.postsToday(r.id) } : undefined,
        // Last post / posts this hour / the karma-tiered gap the card should ask you to wait.
        pacing: r.platform === 'reddit' ? pacingFor(r.id) : undefined,
        meta: r.platform === 'reddit' && meta ? meta : undefined,
      };
    }),
  );
}));

app.post('/api/accounts', h(async (req, res) => {
  const { platform, persona } = req.body as { platform: Platform; persona?: string };
  if (!PLATFORMS.includes(platform)) throw new Error('Unknown platform.');
  const adapter = adapterFor(platform);
  const id = newId('acct');
  const info = await adapter.verify({ accountId: id, handle: '' }); // verify BEFORE persisting
  db.prepare(
    `INSERT INTO accounts (id, platform, handle, display, persona, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'connected', ?)`,
  ).run(id, platform, info.handle, info.display, (persona ?? '').toString(), new Date().toISOString());
  logActivity('account.add', { entity: 'account', entityId: id, detail: { platform, handle: info.handle } });
  res.json({ id, platform, handle: info.handle, display: info.display });
}));

// --- Learn account ----------------------------------------------------------
// Read the account's OWN public history and describe who it has said it is + how it
// actually writes. One ~40s call, amortised over every future draft (vs. the per-draft
// spend elsewhere). Lands as a DRAFT: nothing here touches a prompt until approved.
app.post('/api/accounts/:id/learn', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  // isConnected (page OPEN) is the right gate here, NOT the sessionState login gate: a
  // user's own post/comment history is PUBLIC JSON. We need a live page to fetch
  // through, not a logged-in session — requiring 'live' would only add a failure mode.
  if (!redditBrowser.isConnected(row.id)) throw new Error('Open this account first (Radar → Connect) — its history is read through its own browser window.');
  const user = accountUsername(row);
  if (!user) throw new Error('This account has no Reddit username yet — connect it first.');
  // A failed READ must never look like "this account has no history" (hazard #5's shape:
  // a 429 or a blip becoming a fact about the account). Learning from a half-read would
  // silently bake a partial voice into every future draft, so any fetch error fails the
  // whole route and the user retries — no guessing at what got through.
  const [comments, posts] = await Promise.all([redditBrowser.myRecentReplies(row.id, user, 100), redditBrowser.myRecentPosts(row.id, user, 25)]).catch((e) => {
    throw new Error(`Couldn't read this account's history from Reddit: ${e?.message ?? e}. Try again in a moment.`);
  });
  const samples = [
    // A self-post's BODY is the densest source of both signals — it's where someone says
    // "34F, 3 months in" and where their unprompted, unreplying voice shows. Link posts
    // have no body; their title is all there is, and it still says something.
    ...posts.map((p) => ({ kind: 'post' as const, subreddit: p.subreddit, title: p.title, text: p.text.trim() || p.title })),
    ...comments.map((c) => ({ kind: 'comment' as const, subreddit: c.subreddit, text: c.body })),
  ].filter((s) => (s.text ?? '').trim());
  // Keep the app's OWN output out of the corpus. For an account run through this tool,
  // its recent history IS this tool's drafts — profiling them read the prompt's own
  // instructions back ("opens with a concrete detail, confident, no slang"), got
  // approved, and then OUTRANKED the anti-AI rules as "how this account really writes":
  // a ratchet that entrenched the tells instead of learning the human's real voice.
  const isOurs = tracking.appWrittenMatcher(row.id); // one read + normalize of the tracked corpus, not one per sample
  const organic = samples.filter((s) => !isOurs(s.text));
  const appWritten = samples.length - organic.length;
  if (!organic.length) {
    throw new Error(appWritten ? 'Everything this account has posted recently was written by this tool — nothing organic to learn a voice from yet.' : "Couldn't find any posts or comments from this account to learn from.");
  }
  const mostlyAppWritten = organic.length < 10; // thin corpus: the UI should not default to approving it
  const learned = await humanLimiter.schedule(() => learnAccount(organic, row.id)); // a click — the human lane, never behind a background scan
  profile.saveDraft(row.id, { facts: learned.facts, voice: learned.voice, sampleN: organic.length });
  logActivity('account.learn', { entity: 'account', entityId: row.id, detail: { samples: organic.length, appWritten, mostlyAppWritten } });
  res.json({ ...profile.get(row.id), sampleComments: comments.length, samplePosts: posts.length, organic: organic.length, appWritten, mostlyAppWritten });
}));

app.get('/api/accounts/:id/profile', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  res.json(profile.get(row.id));
}));

// Save the human's edits + whether it goes live. The model's read is a starting point;
// this is where it becomes something the app is allowed to act on.
app.put('/api/accounts/:id/profile', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const b = req.body as { facts?: unknown; voice?: unknown; approved?: unknown };
  profile.save(row.id, { facts: String(b.facts ?? '').slice(0, 8000), voice: String(b.voice ?? '').slice(0, 4000), approved: !!b.approved });
  logActivity('account.profile', { entity: 'account', entityId: row.id, detail: { approved: !!b.approved } });
  res.json(profile.get(row.id));
}));

app.put('/api/accounts/:id/persona', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const persona = String((req.body as { persona?: unknown }).persona ?? '');
  db.prepare('UPDATE accounts SET persona = ? WHERE id = ?').run(persona, row.id);
  logActivity('account.persona', { entity: 'account', entityId: row.id });
  res.json({ ok: true });
}));

app.delete('/api/accounts/:id', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  void redditBrowser.disconnect(row.id).catch(() => {});
  db.prepare('DELETE FROM accounts WHERE id = ?').run(row.id);
  logActivity('account.remove', { entity: 'account', entityId: row.id });
  res.json({ ok: true });
}));

// --- Account config (subreddits to watch) -----------------------------------
app.put('/api/accounts/:id/config', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const cfg = (req.body as { config?: unknown }).config;
  const obj = cfg && typeof cfg === 'object' ? cfg : {};
  db.prepare('UPDATE accounts SET config = ? WHERE id = ?').run(JSON.stringify(obj), row.id);
  logActivity('account.config', { entity: 'account', entityId: row.id });
  res.json({ ok: true, config: obj });
}));

// --- Reddit radar (read-only browser session; never posts) ------------------
function parseSubList(raw: unknown): string[] {
  const str = typeof raw === 'string' ? raw : '';
  return str
    .split(/[\s,]+/)
    .map((s) => s.replace(/^\/?r\//i, '').replace(/[^A-Za-z0-9_]/g, ''))
    .filter(Boolean);
}
function redditSubs(row: AccountRow): string[] {
  return parseSubList(parseConfig(row).subreddits);
}
// "New posts" tab: the subreddits to pull proven top posts FROM. Independent of
// the Radar tab's watched subs — falls back to them only when unset.
function postSubs(row: AccountRow): string[] {
  const own = parseSubList(parseConfig(row).postSubreddits);
  return own.length ? own : redditSubs(row);
}
// Sanitize a caller-supplied subreddit override (from the New-posts subreddit box)
// down to the same safe token shape, so a request can scope a read without saving.
function overrideSubs(raw: unknown): string[] {
  return parseSubList(raw).slice(0, 20);
}

// Posting cadence for the card's "⏱ posted Xm ago — wait ~Zm" pill: the one pacing lever
// copy-only allows (the app can't post, but it can say "not yet"). A steady, unhurried
// pace keeps replies thoughtful and respects each community's attention. Heuristic; the
// pill's title says so.
function pacingFor(accountId: string): { lastPostedAt: string | null; postsLastHour: number; gapMin: number } {
  // Not the permalink-pasted rows (draft AND posted text both null): those are stamped
  // with the time they were PASTED, not posted — pasting an old comment would dim every
  // card with "posted <1m ago" for the whole gap.
  const cadenceRows = "FROM tracked WHERE account_id = ? AND removed = 0 AND NOT (draft_text IS NULL AND posted_text IS NULL)";
  const last = db.prepare(`SELECT MAX(posted_at) AS t ${cadenceRows}`).get(accountId) as { t: string | null } | undefined;
  const hour = db.prepare(`SELECT COUNT(*) AS n ${cadenceRows} AND posted_at >= ?`).get(accountId, new Date(Date.now() - 3600_000).toISOString()) as { n: number } | undefined;
  return { lastPostedAt: last?.t ?? null, postsLastHour: Number(hour?.n ?? 0), gapMin: 4 };
}

// A ranked reply opportunity (post or comment) with its Claude draft — what
// scanReddit produces and every queue producer consumes.
interface Opportunity {
  reason: string;
  draft: string;
  post: redditBrowser.RadarPost;
  targetRef: string;
  targetUrl: string;
  commentRef: string | null;
  commentAuthor: string | null;
  dupPct: number;
  dup?: DupMatch | null; // WHAT the near-duplicate check matched — see DupMatch
  queued?: string | null; // latest queue status of this target, if any (Radar badge)
  // The human's Radar-tab edit, carried BESIDE the machine draft (never in its place):
  // draft_text is edit_ratio's baseline, so saving the edited text there scored every
  // Radar edit as "pasted through" once the Inbox marked it posted.
  edited?: string | null;
}

// What a draft's near-duplicate check matched: your own earlier reply ('self') or a
// sibling draft from the same scan ('sibling'). Tagged so the card can name it (and link
// it, for 'self') instead of showing a bare percentage.
export interface DupMatch {
  pct: number;
  kind: 'self' | 'sibling';
  subreddit?: string; // where YOUR earlier reply was ('self')
  when?: string; // ISO timestamp of that reply ('self')
  url?: string; // permalink to it, so the warning is checkable instead of a bare claim
  targetRef?: string; // the sibling draft's target ('sibling')
}

// A compact, JSON-safe snapshot of a scanned post, persisted with a queued
// opportunity so the Inbox can render the same why-metrics/freshness Radar shows
// and rebuild draft context — without a second live fetch.
//
// createdAt is the load-bearing field: every time-derived value here is a DERIVED answer
// that decays the moment it's stored, and this snapshot used to keep all of them and
// drop the one absolute input they come from. The Inbox then showed a 9-hour-old thread
// as "0.2h old · fresh · high visibility". Keep the input; recompute on read (liveView).
//
// liveView rebuilds ageHours + replyWindow only. score/numComments/velocity/
// commentVelocity/momentum stay as-scanned — refreshing them needs a Reddit fetch per
// item — and the card labels them as scan-time rather than passing them off as live.
function postSnapshot(p: redditBrowser.RadarPost) {
  return {
    ref: p.ref,
    id: p.id,
    subreddit: p.subreddit,
    title: p.title,
    text: (p.text || '').slice(0, 4000),
    author: p.author,
    url: p.url,
    score: p.score,
    numComments: p.numComments,
    ageHours: p.ageHours,
    velocity: p.velocity,
    commentVelocity: p.commentVelocity,
    momentum: p.momentum,
    replyWindow: p.replyWindow,
    saturated: p.saturated,
    question: p.question,
    isRising: p.isRising,
    createdAt: p.createdAt, // absolute; the only field time can't invalidate
    // The crowd threshold the Radar judged THIS post against (per-sub scaled). The Inbox
    // scales its burial line from it; with a fixed 120 a busy-sub pick chosen at 130
    // comments was drafted and then expired on the very next Inbox read.
    crowdAbove: p.crowdAbove,
  };
}

// The ONE ranked-opportunity -> QueueInput mapping, shared by every producer
// (background scheduler, "Check now", Save-to-Queue) so freshness fields, real
// draft context, and the post snapshot can never diverge between paths again.
function opportunityInput(row: AccountRow, o: Opportunity): queue.QueueInput {
  const p = o.post;
  const excerpt = (p.text || '').length > 2000 ? p.text.slice(0, 2000) + '…' : p.text || '';
  const context = o.commentRef
    ? `Post in r/${p.subreddit}: ${p.title}\n${excerpt}\n\nReplying to a comment by u/${o.commentAuthor || '?'}.`
    : `Post in r/${p.subreddit} by u/${p.author}:\nTitle: ${p.title}\n${excerpt}`;
  return {
    accountId: row.id,
    platform: 'reddit',
    kind: 'opportunity',
    subreddit: p.subreddit,
    targetRef: o.targetRef,
    targetUrl: o.targetUrl,
    commentRef: o.commentRef,
    commentAuthor: o.commentAuthor,
    title: p.title,
    contextText: context, // real post context (not just the one-line reason) so Rewrite/Clean-up work on Inbox cards
    reason: o.reason,
    draftText: o.draft,
    replyWindow: p.replyWindow ?? null,
    ageHours: p.ageHours ?? null,
    dupPct: o.dupPct || null,
    // `dup` rides in the snapshot blob (additive; liveView preserves unknown keys, same as
    // setAngle) so the card can label WHAT matched. It must be merged HERE: postSnapshot is
    // a fixed whitelist over RadarPost, so anything attached to the post object is dropped.
    postJson: JSON.stringify({ ...postSnapshot(p), dup: o.dup ?? undefined, edited: o.edited || undefined }),
  };
}

// Sanitize a client-supplied Radar pick (from Save-to-Queue) into an Opportunity.
// The client is trusted (local single-user), but bound every field defensively.
function clientPickToOpportunity(pk: unknown): Opportunity | null {
  if (!pk || typeof pk !== 'object') return null;
  const o = pk as Record<string, unknown>;
  const pp = o.post;
  if (!pp || typeof pp !== 'object') return null;
  const p = pp as Record<string, unknown>;
  const s = (v: unknown, n = 400) => (typeof v === 'string' ? v.slice(0, n) : '');
  const num = (v: unknown) => (typeof v === 'number' && isFinite(v) ? v : 0);
  const post: redditBrowser.RadarPost = {
    ref: s(p.ref, 60),
    id: s(p.id, 40),
    subreddit: s(p.subreddit, 80),
    title: s(p.title, 500),
    text: s(p.text, 8000),
    author: s(p.author, 80),
    url: s(p.url, 500),
    score: num(p.score),
    numComments: num(p.numComments),
    ageHours: num(p.ageHours),
    velocity: num(p.velocity),
    commentVelocity: num(p.commentVelocity),
    momentum: num(p.momentum),
    replyWindow: num(p.replyWindow),
    saturated: !!p.saturated,
    question: !!p.question,
    isRising: !!p.isRising,
    createdAt: s(p.createdAt, 40),
    crowdAbove: num(p.crowdAbove) || 80, // a pick from an older page carries none — the sub-blind default
  };
  if (!post.ref) return null;
  // Save-to-Inbox must carry the dup LABEL too, or a saved card silently loses it while the
  // scheduler's cards keep it — the "one path forgets to supply it" trap this repo has hit.
  const dr = o.dup && typeof o.dup === 'object' ? (o.dup as Record<string, unknown>) : null;
  const dk = dr && (dr.kind === 'self' || dr.kind === 'sibling') ? (dr.kind as DupMatch['kind']) : null;
  const dup: DupMatch | null = dk
    ? {
        pct: Math.max(0, Math.min(100, Math.round(num(dr!.pct)))),
        kind: dk,
        subreddit: s(dr!.subreddit, 80) || undefined,
        when: s(dr!.when, 40) || undefined,
        url: s(dr!.url, 500) || undefined,
        targetRef: s(dr!.targetRef, 60) || undefined,
      }
    : null;
  return {
    reason: s(o.reason, 1000),
    draft: typeof o.draftText === 'string' ? o.draftText.slice(0, 10000) : s(o.draft, 10000),
    post,
    targetRef: s(o.targetRef, 60) || post.ref,
    targetUrl: s(o.targetUrl, 500) || post.url,
    commentRef: o.commentRef ? s(o.commentRef, 60) : null,
    commentAuthor: o.commentAuthor ? s(o.commentAuthor, 80) : null,
    dupPct: num(o.dupPct),
    dup,
    queued: null,
    edited: typeof o.edited === 'string' && o.edited.trim() ? o.edited.slice(0, 10000) : null,
  };
}

// Candidate budget the ranking prompt sees per scan. A named constant so the
// "show more than Claude's picks" work (topK / cap settings) changes it in one place.
const CANDIDATE_CAP = 20; // was 15 — raised alongside the topK setting so a bigger pick count has candidates to pick from

/** Pure candidate selection, exported for tests. Rank by momentum × a FLOORED topical-
 *  relevance multiplier (a genuinely hot but off-topic post stays reachable), give every
 *  watched sub its single best post first (a niche-sub quota, so a small community isn't
 *  buried under a high-traffic one), then fill the remaining budget by overall rank. */
export function selectCandidates<P extends { ref: string; subreddit: string; title: string; text: string; momentum: number }>(
  posts: P[],
  interestText: string,
  cap = CANDIDATE_CAP,
  demote: Set<string> = new Set(), // subs (lowercase) that forfeit the guaranteed slot — see scanReddit
): P[] {
  const interest = new Set<string>();
  for (const w of interestText.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []) interest.add(w);
  const relevance = (p: P): number => {
    if (!interest.size) return 1;
    const toks = (p.title + ' ' + p.text).toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
    if (!toks.length) return 0;
    const hit = new Set<string>();
    for (const t of toks) if (interest.has(t)) hit.add(t);
    return Math.min(1, hit.size / 12); // ~12 distinct on-topic terms = fully on-topic
  };
  const finalRank = (p: P): number => p.momentum * (0.6 + 0.4 * relevance(p));
  const sortedByRank = [...posts].sort((a, b) => finalRank(b) - finalRank(a));
  const bestPerSub = new Map<string, P>();
  // A sub the human has been rejecting (accept-rate under 10% over 12+ picks) forfeits its
  // GUARANTEED slot — it still competes on rank, so a genuinely hot post there stays
  // reachable. Ranking, not blocking: nothing about a sub is ever enforced.
  for (const p of sortedByRank) if (!demote.has(p.subreddit.toLowerCase()) && !bestPerSub.has(p.subreddit)) bestPerSub.set(p.subreddit, p);
  const out: P[] = [];
  const picked = new Set<string>();
  // Every watched sub's best first (bounded — subs are iterated in rank order, so the
  // top subs' bests win when there are more watched subreddits than the cap)...
  for (const p of bestPerSub.values()) {
    if (out.length >= cap) break;
    out.push(p);
    picked.add(p.ref);
  }
  // ...then fill the remaining budget by overall rank.
  for (const p of sortedByRank) {
    if (out.length >= cap) break;
    if (!picked.has(p.ref)) {
      out.push(p);
      picked.add(p.ref);
    }
  }
  return out;
}

/** The cheap half of a scan — the listing read + the activity sample — with NO Claude
 *  call. Used on hours the activity-aware setting judges dead, so those hours keep being
 *  measured instead of freezing at their first sample. */
async function sampleActivity(row: AccountRow): Promise<void> {
  const subs = redditSubs(row);
  if (!subs.length) return;
  // The multi read only. A "dead" hour needs a count of young posts, not the per-sub /new
  // sweep a real scan pays for (up to 12 more reads) — the sample must stay cheap to keep
  // being taken. Throws on a 429 like any read; the caller trips the breaker.
  const posts = await redditBrowser.listing(row.id, subs, 40, { perSubNew: false });
  tracking.recordActivity(row.id, posts.filter((p) => p.ageHours <= 2).length, posts.length);
}

/** The grounding every Radar ranking call gets — the SUPPLY side, exported so a test can
 *  assert it end-to-end through buildRadarPrompt. A renderer with no supplier is the bug
 *  that has shipped twice in this repo, and it just happened a third time: RadarOptions
 *  grew `editPairs`, the prompt rendered it, its test passed it in — and nothing here
 *  passed it. Testing the renderer proves nothing; test THIS. */
export function radarOptions(
  row: AccountRow,
  parts: { rules: Record<string, string>; examples: string[]; examplesBySub: Record<string, string[]>; voiceProfile: string; kbQuery: string; pairs?: { draft: string; final: string }[] },
): RadarOptions {
  return {
    rules: parts.rules,
    examples: parts.examples,
    examplesBySub: parts.examplesBySub,
    voiceProfile: parts.voiceProfile,
    knowledge: kbFor(row.id, parts.kbQuery),
    editPairs: parts.pairs ?? tracking.editPairs(row.id, null), // the human-rewrite signal, on the Radar path too (the caller's copy, so examples were deduped against the SAME set)
    ...profile.approved(row.id),
    usageTag: row.id,
    // "Picks per scan" in Settings (4-12). It was a hard-coded 6, and every extra
    // opportunity cost another ~40-90s ranking call over mostly the same candidates.
    topK: settings.all().topK,
  };
}

// One top comment as the Radar prompt sees it. A hand-copied object literal here silently
// dropped `rank` — the supplier set it, the renderer printed it, and every real scan sent
// comment lines with no rank while the system prompt told the model to "target the #1 or #2
// comment". Exported so the supply-side test can drive this exact mapping into the prompt.
type Cmt = { ref: string; author: string; text: string; score?: number; ageHours?: number; replies?: number; under?: number; rank?: number; url?: string };
export function candidateComment(c: redditBrowser.RadarComment): Cmt {
  return { ref: c.ref, author: c.author, text: c.text, score: c.score, ageHours: c.ageHours, replies: c.replies, under: c.under, rank: c.rank, url: c.url };
}

// Shared radar scan, used by both the on-demand route and background auto-scan.
export async function scanReddit(row: AccountRow, onlyNew: boolean) {
  const subs = redditSubs(row);
  if (!subs.length) throw new Error('Add one or more subreddits first, then Save.');
  let posts = await redditBrowser.listing(row.id, subs, 40);
  const scanned = posts.length;
  const allRefs = posts.map((p) => p.ref);
  // Unified "seen" predicate across BOTH stores: the seen_posts novelty ledger AND
  // anything already in the queue for this account — so "new since last scan" and
  // the badge mean the same thing on Radar and the Inbox (keeping both tables).
  const seen = new Set([...tracking.seenSet(row.id, allRefs), ...queue.queuedRefs(row.id, allRefs)]);
  const newCount = posts.filter((p) => !seen.has(p.ref)).length;
  tracking.recordActivity(row.id, posts.filter((p) => p.ageHours <= 2).length, scanned);
  if (onlyNew) posts = posts.filter((p) => !seen.has(p.ref));

  const rules: Record<string, string> = {};
  for (const s of subs) {
    let r = tracking.getRules(s);
    if (r == null) {
      try {
        r = await redditBrowser.subredditRules(row.id, s);
        tracking.setRules(s, r);
      } catch {
        r = '';
      }
    }
    if (r) rules[s] = r;
  }

  // Topical-relevance prefilter: blend momentum with keyword overlap against the
  // account's persona + enabled knowledge, as a FLOORED multiplier (a genuinely
  // hot but off-topic post stays reachable). Then a niche-sub quota so a small
  // community isn't buried under a high-traffic one.
  const interestText = row.persona + ' ' + knowledge.list(row.id, { enabledOnly: true }).map((d) => d.content).join(' ');
  // Close the loop on discovery: per-sub accept-rate is the radar's own measured hit-rate
  // (your done / dismissed / expired decisions, N-gated — never upvote scores). A sub you
  // reject >90% of the time loses its guaranteed candidate slot — and the comment read
  // and prompt position that came with it — in favour of a sub that actually pays.
  const yieldBySub = tracking.subYield(row.id);
  const demote = new Set(Object.entries(yieldBySub).filter(([, v]) => v.acceptRate != null && v.acceptRate < 0.1).map(([s]) => s.toLowerCase()));
  const candidatePosts = selectCandidates(posts, interestText, CANDIDATE_CAP, demote);
  const commentsByRef = new Map<string, Cmt[]>();
  // Fetch comment context for the top 8 AND any saturated thread (where a
  // comment-level reply is the only visible move) — capped so a scan stays bounded.
  let fetched = 0;
  for (let i = 0; i < candidatePosts.length && fetched < 10; i++) {
    const p = candidatePosts[i]!;
    if (!(i < 8 || p.saturated)) continue;
    try {
      const tc = await redditBrowser.topComments(row.id, p.id, 3);
      commentsByRef.set(p.ref, tc.map(candidateComment));
      fetched++;
    } catch (e) {
      if (is429(e)) throw e; // a swallowed rate limit never reaches the breaker
      /* skip comments for this post */
    }
  }

  // Per-subreddit house style (A8), computed from that sub's own sampled top
  // comments and PERSISTED so the single-sub drafting paths can reuse it.
  const commentsBySub = new Map<string, Cmt[]>();
  for (const [ref, cs] of commentsByRef) {
    const p = candidatePosts.find((x) => x.ref === ref);
    if (!p) continue;
    const arr = commentsBySub.get(p.subreddit) ?? [];
    arr.push(...cs);
    commentsBySub.set(p.subreddit, arr);
  }
  const voiceLines: string[] = [];
  for (const [sub, cs] of commentsBySub) {
    if (cs.length < 3) {
      const persisted = tracking.getVoice(sub);
      if (persisted) voiceLines.push(`r/${sub}: ${persisted}`);
      continue;
    }
    const lens = cs.map((c) => c.text.length).sort((a, b) => a - b);
    const median = lens[Math.floor(lens.length / 2)] ?? 0;
    const frac = (re: RegExp) => cs.filter((c) => re.test(c.text)).length / cs.length;
    const line = `~${median} chars; ${frac(/https?:\/\//) > 0.3 ? 'links common' : 'links rare'}; ${frac(/^\s*([-*]|\d+\.)/m) > 0.3 ? 'lists/formatting appear' : 'mostly plain prose'}`;
    tracking.setVoice(sub, line);
    voiceLines.push(`r/${sub}: ${line}`);
  }
  const voiceProfile = voiceLines.join('\n');

  const candidates = candidatePosts.map((p, i) => ({
    index: i,
    subreddit: p.subreddit,
    title: p.title,
    // The post BODY — not just the title — is what a good reply responds to.
    excerpt: p.text.length > 2000 ? p.text.slice(0, 2000) + '…' : p.text,
    score: p.score,
    comments: p.numComments,
    ageHours: p.ageHours,
    replyWindow: p.replyWindow,
    question: p.question,
    rising: p.isRising,
    topComments: commentsByRef.get(p.ref),
  }));
  // Per-subreddit samples. crossSub:false is REQUIRED here — these are rendered under
  // an `r/<sub>:` heading, so topping a sparse sub's quota up from other subs would
  // label foreign replies as native. A block with one honest example (or none) beats
  // three mislabelled ones.
  // Through examplesFor, not recentExamples: it owns the dedup against the edit pairs the
  // same prompt renders (a rewritten reply otherwise appeared twice — as a pair AND as an
  // example), and per-sub it keeps crossSub off. One pairs fetch feeds both blocks.
  const pairs = tracking.editPairs(row.id, null);
  const subsInPlay = [...new Set(candidatePosts.map((p) => p.subreddit))];
  const examplesBySub: Record<string, string[]> = {};
  for (const s of subsInPlay) {
    const ex = tracking.examplesFor(row.id, s, pairs, 3);
    if (ex.length) examplesBySub[s] = ex;
  }
  const kbQuery = candidates.map((c) => c.title).join(' ');
  const globalExamples = tracking.examplesFor(row.id, null, pairs, 3);
  const analysis = await claudeStage(() =>
    draftLimiter.schedule(() => analyzeReddit(row.persona, candidates, radarOptions(row, { rules, examples: globalExamples, examplesBySub, voiceProfile, kbQuery, pairs }))),
  );

  // Near-duplicate signal (A14): compare each draft against the other drafts in this
  // scan and this account's own recently-posted replies, so the card can warn before you
  // repeat yourself. Tagged by kind so the card can name (and link) what it matched.
  const trackedRows = db
    .prepare("SELECT posted_text, subreddit, posted_at, your_url, your_ref FROM tracked WHERE account_id = ? AND posted_text IS NOT NULL AND posted_text != '' AND posted_at >= ?")
    .all(row.id, new Date(Date.now() - 14 * 864e5).toISOString()) as unknown as {
    posted_text: string;
    subreddit: string | null;
    posted_at: string | null;
    your_url: string | null;
    your_ref: string | null;
  }[];
  type DupEntry = { text: string; kind: DupMatch['kind']; meta?: Partial<DupMatch> };
  const dupCorpus: DupEntry[] = [];
  for (const t of trackedRows) {
    // A REPLY-dedup corpus shouldn't hold this account's own SUBMISSIONS (t3_) — only its comments.
    if ((t.your_ref || '').startsWith('t3_')) continue;
    dupCorpus.push({ text: t.posted_text, kind: 'self', meta: { subreddit: t.subreddit || undefined, when: t.posted_at || undefined, url: t.your_url || undefined } });
  }

  const ranked = analysis.picks
    .map((pk) => {
      const post = candidatePosts[pk.index];
      if (!post) return null;
      let targetRef = post.ref;
      let targetUrl = post.url;
      let commentAuthor: string | null = null;
      let commentRef: string | null = null;
      if (pk.commentRef) {
        const tc = (commentsByRef.get(post.ref) || []).find((c) => c.ref === pk.commentRef);
        if (tc) {
          targetRef = tc.ref;
          targetUrl = tc.url || post.url; // open/track the SPECIFIC comment, not just the post
          commentAuthor = tc.author;
          commentRef = tc.ref;
        }
      }
      return { reason: pk.reason, draft: pk.draft, post, targetRef, targetUrl, commentRef, commentAuthor, dupPct: 0, dup: null as DupMatch | null, queued: null as string | null };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);

  const allDrafts = ranked.map((r) => r.draft);
  const DUP_MIN = 0.6; // unchanged detection threshold — this change is labelling, not detection
  ranked.forEach((item, idx) => {
    const siblings: DupEntry[] = allDrafts
      .map((d, j) => (j === idx ? null : ({ text: d, kind: 'sibling', meta: { targetRef: ranked[j]?.targetRef } } as DupEntry)))
      .filter((e): e is DupEntry => !!e);
    const best = bestByKind(item.draft, siblings.concat(dupCorpus));
    // dup_pct is RETIRED (kept at 0 for the existing column); `dup` carries the match.
    item.dupPct = 0;
    let top: DupMatch | null = null;
    for (const kind of ['self', 'sibling'] as const) {
      const b = best[kind];
      if (!b || b.sim < DUP_MIN) continue;
      const pct = Math.round(b.sim * 100);
      if (!top || pct > top.pct) top = { pct, kind, ...(b.meta ?? {}) };
    }
    item.dup = top;
  });

  // A7 + decoupling: scanReddit no longer marks anything seen. A read-only Radar
  // scan must NOT mutate the seen_posts ledger (that silently suppressed the next
  // background scan). Marking-seen now happens ONLY in the queue-writing callers,
  // for the picks that actually landed in the durable queue.
  // No timing here: the four timingSummary queries used to run on EVERY auto-scan whose
  // callers only ever read `ranked`. The on-demand radar route adds it to its response.
  return { ranked, all: posts, scanned, newCount, examples: globalExamples.length };
}

// Draft follow-ups to people who replied to your Reddit posts, into the queue
// (auto-monitor). Copy-only, like everything Reddit here.
export async function monitorAccount(row: AccountRow, max = 5): Promise<number> {
  let added = 0;
  let chainless = 0;
  const replies = await redditBrowser.inbox(row.id, 25);
  // The account's own recent comments, fetched ONCE for the whole sweep: they let every reply
  // draft see what [YOU] already said elsewhere in the SAME thread, not just on the ancestor
  // path the chain walks. 429 propagates so the breaker trips; any other failure degrades.
  const user = accountUsername(row);
  const myComments = user
    ? await redditBrowser.myRecentReplies(row.id, user, 100).catch((e) => {
        if (is429(e)) throw e;
        return [];
      })
    : [];
  // Filter FIRST, then cap. The old `replies.slice(0, max)` followed by the seen-check meant
  // "look at the newest 5", not "draft up to 5 new": a reply that landed 6th in one busy
  // interval sat below the slice on sweep 1, and on sweep 2 the newest 5 were all seen —
  // so it was never drafted, permanently. Unread first: those are the ones someone is
  // literally waiting on, the highest hit-rate lane the app has.
  const fresh = replies
    .filter((it) => !queue.seenTarget(row.id, it.ref))
    .sort((a, b) => Number(!!b.unread) - Number(!!a.unread))
    .slice(0, max);
  for (const it of fresh) {
    // Per-item failure isolation. One bad reply (a giant chain, a draft that never returned
    // JSON, a CLI timeout — none of which withModelFallback retries) used to throw out of the
    // whole loop: nothing queued for the account, and since that reply was still first and
    // unseen next sweep it failed first again — one poison reply zeroed the lane. Now a
    // failure costs that item, not the sweep. 429 still propagates so the breaker trips.
    try {
      const context = `On your post "${it.linkTitle}" in r/${it.subreddit}, u/${it.author} replied:\n${it.text}`;
      // This string used to be the WHOLE prompt context — post TITLE only. So a question
      // the user asked as an amateur came back answered like an expert: their own post
      // body never reached Claude. Send the real thread instead, with their own words
      // marked. (One extra read per new reply, each already followed by a ~40s call.)
      const sink: { topComments?: { author: string; text: string; score?: number }[] } = {};
      const chain = await buildChain(row, { postRef: it.linkRef, targetRef: it.ref }, sink).catch(rethrow429);
      if (!chain.length) chainless++; // a reply drafted WITHOUT the thread is a measurably worse draft
      // Your OTHER comments in this same thread (off the ancestor path), so the draft can't
      // contradict them. Pure filter over the per-sweep cache — no extra read per reply.
      const threadSelf = redditBrowser.ownThreadComments(myComments, it.linkRef, chain.filter((c) => c.mine).map((c) => c.text));
      const drafted = await claudeStage(() => draftLimiter.schedule(() => draftReplies(row.persona, context, replyCtx(row, it.subreddit, context, { chain, threadSelf, topComments: sink.topComments }))));
      const id = queue.add({
        chainJson: chain.length ? JSON.stringify(chain) : null,
        accountId: row.id,
        platform: 'reddit',
        kind: 'reply',
        subreddit: it.subreddit,
        targetRef: it.ref,
        targetUrl: it.url,
        // The target of a "reply to me" IS a comment — record it as one (the Radar path already
        // sets both for comment-level picks). Without these the card's "↳ reply targets a
        // comment by u/x" line never rendered, so nothing on it named who you were answering.
        commentRef: it.ref,
        commentAuthor: it.author,
        title: it.linkTitle,
        contextText: context,
        reason: `Reply from u/${it.author}`,
        draftText: drafted.draft,
      });
      if (id) added++;
    } catch (e) {
      if (is429(e)) throw e;
      bgActivity('monitor.item_error', { account: row.id, ref: it.ref, err: String((e as Error).message).slice(0, 200) });
    }
  }
  // Surface degraded drafting, don't just count successes. The chain silently failing on
  // 100% of replies looked identical to healthy operation from the outside — `added` was
  // the only number anyone saw, and it was always right.
  if (chainless) bgActivity('monitor.chainless', { account: row.id, chainless, of: added, note: 'Replies drafted without the thread context — see chain.empty in the log for why.' });
  return added;
}

// This account's reddit username (handle is stored as "u/<name>").
function accountUsername(row: AccountRow): string {
  return (row.handle ?? '').replace(/^u\//i, '').replace(/[^A-Za-z0-9_-]/g, '');
}

// Auto-detect what you actually posted — no manual copy-the-link + Mark posted.
// The load-bearing guard is RECENCY: a reply/post only completes a draft if it was
// made AFTER the draft existed. Without it, a pre-existing comment on the same post
// (e.g. an old "thanks!") or an old similar submission would silently and wrongly
// complete a draft and pollute the learning loop. Reads only your own public activity.
const REPOST_MATCH_SIM = 0.8; // near-identical title required; recency does the heavy lifting

export async function detectPosted(row: AccountRow): Promise<{ replies: number; posts: number; changed: number }> {
  if (row.platform !== 'reddit' || !redditBrowser.isConnected(row.id)) return { replies: 0, posts: 0, changed: 0 };
  const user = accountUsername(row);
  if (!user) return { replies: 0, posts: 0, changed: 0 };
  let replies = 0;
  let posts = 0;
  let changed = 0;

  // Replies: a pending queue item completes when YOU posted a reply to its target
  // AFTER the item was queued.
  const pending = db.prepare("SELECT id, subreddit, target_ref, target_url, draft_text, created_at FROM queue WHERE account_id = ? AND status = 'new' AND target_ref IS NOT NULL").all(row.id) as unknown as {
    id: string;
    subreddit: string | null;
    target_ref: string;
    target_url: string | null;
    draft_text: string | null;
    created_at: string;
  }[];
  if (pending.length) {
    const mine = await redditBrowser.myRecentReplies(row.id, user, 100).catch(rethrow429);
    const byParent = new Map<string, (typeof mine)[number]>();
    for (const m of mine) if (m.parentRef && !byParent.has(m.parentRef)) byParent.set(m.parentRef, m); // newest per parent (feed is newest-first)
    for (const q of pending) {
      const reply = byParent.get(q.target_ref);
      if (!reply) continue;
      if (reply.createdUtc * 1000 <= Date.parse(q.created_at)) continue; // pre-existing comment, not this draft
      if (!tracking.alreadyTracked(row.id, q.target_ref)) {
        // The comment's REAL creation time, not "now": this sweep may run an hour after the
        // post, and the cadence pill reads posted_at as "you just posted".
        tracking.recordTracked(row, { subreddit: q.subreddit, targetRef: q.target_ref, targetUrl: q.target_url, yourRef: reply.ref, yourUrl: reply.url, draftText: q.draft_text, postedText: reply.body, postedAt: reply.createdUtc ? new Date(reply.createdUtc * 1000).toISOString() : undefined });
        replies++;
      }
      queue.setStatus(q.id, 'done');
      changed++;
    }
  }

  // Posts: a not-yet-posted reworded repost completes when you submitted to its
  // target subreddit, AFTER rewording, with a near-identical title (best match,
  // never the source post itself).
  const reposts = db.prepare('SELECT source_ref, target_sub, title, created_at FROM reposts WHERE account_id = ? AND posted_at IS NULL AND target_sub IS NOT NULL').all(row.id) as unknown as {
    source_ref: string;
    target_sub: string;
    title: string | null;
    created_at: string;
  }[];
  if (reposts.length) {
    const subs = await redditBrowser.myRecentPosts(row.id, user, 25).catch(rethrow429);
    for (const rp of reposts) {
      if (!rp.title) continue;
      const best = bestRepostMatch({ sourceRef: rp.source_ref, targetSub: rp.target_sub, title: rp.title, draftedMs: Date.parse(rp.created_at) }, subs, REPOST_MATCH_SIM);
      if (!best || tracking.alreadyTracked(row.id, best.ref)) continue;
      tracking.markRepostPosted(row.id, rp.source_ref);
      // draftText is OUR reworded title (rp.title) — matched at >= REPOST_MATCH_SIM, so
      // it's near-identical to what got posted. Recording it makes edit_ratio ~0 and
      // keeps our own text out of the writing samples; omitting it left edit_ratio NULL,
      // which recentExamples reads as "no draft on record, i.e. genuinely theirs".
      tracking.recordTracked(row, { subreddit: best.subreddit, targetRef: best.ref, targetUrl: best.url, targetTitle: best.title, yourRef: best.ref, yourUrl: best.url, draftText: rp.title, postedText: best.title });
      posts++;
      changed++;
    }
  }
  // A recorded reply moves this account's pacing (last posted → the Inbox's cadence
  // pill); the page reads pacing from its accounts snapshot, so tell it to refetch.
  // reason:'pacing' — the page only refetches the accounts snapshot; a bare account event
  // is a session settling and rebuilds the Radar, which this must not do mid-edit.
  if (replies || posts) events.emit('accounts', { account: row.id, reason: 'pacing' });
  return { replies, posts, changed };
}

app.post('/api/accounts/:id/detect-posted', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  if (!redditBrowser.isConnected(row.id)) throw new Error('Connect this account to Reddit first (Radar → Connect).');
  const r = await detectPosted(row);
  if (r.changed) emitQueue();
  logActivity('reddit.detect_posted', { entity: 'account', entityId: row.id, detail: r });
  res.json(r);
}));

// Single-target variant of detectPosted for the manual "Mark posted" flow: has this
// account already replied to this exact target? Returns the newest matching reply, or
// null. Reused by the auto-record path so a user who posted their copy doesn't have to
// paste the link back. Recency is judged by the CALLER (wall-clock) — a per-click
// target has no draft timestamp to compare against.
export async function detectPostedForTarget(row: AccountRow, targetRef: string): Promise<{ ref: string; url: string; body: string; createdUtc: number } | null> {
  if (row.platform !== 'reddit' || !redditBrowser.isConnected(row.id) || !targetRef) return null;
  const user = accountUsername(row);
  if (!user) return null;
  const mine = await redditBrowser.myRecentReplies(row.id, user, 100).catch(() => []);
  let best: (typeof mine)[number] | null = null;
  for (const m of mine) if (m.parentRef === targetRef && (!best || m.createdUtc > best.createdUtc)) best = m;
  return best ? { ref: best.ref, url: best.url, body: best.body, createdUtc: best.createdUtc } : null;
}

// "Mark posted" auto-detect: REPORT (don't record) whether the account already replied
// to this target, so the client can auto-record without a pasted link. Fails SOFT
// (found:false, never throws) so Mark posted always falls back to the manual dialog.
app.post('/api/accounts/:id/tracked/detect-one', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const { targetRef, sinceMs } = req.body as { targetRef?: string; sinceMs?: number };
  if (row.platform !== 'reddit' || !redditBrowser.isConnected(row.id) || !targetRef) {
    res.json({ found: false });
    return;
  }
  if (tracking.alreadyTracked(row.id, targetRef)) {
    res.json({ found: false, alreadyTracked: true });
    return;
  }
  const hit = await detectPostedForTarget(row, targetRef).catch(() => null);
  if (!hit) {
    res.json({ found: false });
    return;
  }
  const agoMin = Math.max(0, Math.round((Date.now() - hit.createdUtc * 1000) / 60000));
  // Recency, judged HERE when the caller says when the draft was copied (sinceMs): the
  // scheduler's detectPosted and the manual Mark-posted both refuse a comment older than
  // the draft, but the tab-back reconcile didn't — so an unrelated comment you'd made on
  // that post hours earlier got recorded as "your posted version of our draft" (editPairs
  // then learned from a false pair, and the still-open card vanished as posted). One rule
  // for all three paths: an older match is reported as `older`, never as found.
  if (typeof sinceMs === 'number' && Number.isFinite(sinceMs) && hit.createdUtc * 1000 < sinceMs - 60_000) {
    res.json({ found: false, older: true, agoMin, yourUrl: hit.url });
    return;
  }
  res.json({ found: true, yourRef: hit.ref, yourUrl: hit.url, postedText: hit.body, agoMin });
}));

app.post('/api/accounts/:id/reddit/connect', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const { user } = await redditBrowser.connect(row.id);
  db.prepare("UPDATE accounts SET handle = ?, display = ?, status = 'connected' WHERE id = ?").run('u/' + user, 'u/' + user, row.id);
  noteSessionLive(row.id); // freshly verified — clears any "reconnect required" immediately
  // A verified interactive login is the strongest success signal there is: clear the
  // resume-failure cooldown too, or ensureConnected (which now checks it FIRST) keeps
  // skipping the account you just logged in for up to ~37 minutes of leftover back-off.
  noteSuccess(row.id);
  // Karma / age for free on connect, so the account card is live from the first scan
  // instead of waiting for a manual "Check health" click.
  void refreshAccountMeta(row)
    .then(() => lastMetaRefresh.set(row.id, Date.now()))
    .catch(() => {});
  logActivity('reddit.connect', { entity: 'account', entityId: row.id, detail: { user } });
  res.json({ ok: true, user });
}));

app.get('/api/accounts/:id/reddit/radar', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const onlyNew = req.query.onlyNew === '1' || req.query.onlyNew === 'true';
  events.emit('scan', { accountId: row.id, phase: 'start' });
  try {
    const result = await scanReddit(row, onlyNew);
    // Badge each pick with its current Inbox state so the live scan stops presenting
    // posts you've already queued/handled/dismissed as fresh.
    const statuses = queue.statusesFor(row.id, result.ranked.map((r) => r.targetRef));
    for (const it of result.ranked) it.queued = statuses[it.targetRef] ?? null;
    logActivity('reddit.radar', { entity: 'account', entityId: row.id, detail: { scanned: result.scanned, new: result.newCount, picks: result.ranked.length } });
    events.emit('scan', { accountId: row.id, phase: 'done', picks: result.ranked.length });
    res.json({ ...result, timing: tracking.timingSummary(row.id) }); // timing only where someone reads it (the Radar tab)
  } catch (e) {
    events.emit('scan', { accountId: row.id, phase: 'error' });
    // Manual routes bypass the breaker's GATE (a click should still run), but they must
    // still TRIP it: without this, "Check now" on four accounts kept hammering an IP
    // Reddit had just throttled, while the scheduler was carefully backing off.
    if (is429(e)) noteRateLimit();
    throw e;
  }
}));

app.get('/api/accounts/:id/reddit/comments', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const ref = String(req.query.ref ?? '');
  if (!ref) throw new Error('Missing post ref.');
  res.json(await redditBrowser.comments(row.id, ref));
}));

// Load a thread from a pasted post/comment link (the "Respond" tab): resolve the
// URL to its post + comments, and flag the specific comment if the link points at
// one, so the UI can draft a reply to either the post or that comment.
app.get('/api/accounts/:id/reddit/thread', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  if (!redditBrowser.isConnected(row.id)) throw new Error('Connect this account to Reddit first (Radar → Connect) — threads are read through your logged-in session.');
  const raw = String(req.query.url ?? '').trim();
  if (!raw) throw new Error('Paste a Reddit post or comment link.');

  // Pull the post id (+ optional comment id) straight out of a permalink; fall back
  // to resolving fullnames / short links through the live session.
  const fromPermalink = (s: string) => s.match(/\/comments\/([a-z0-9]+)(?:\/[^/]*\/([a-z0-9]+))?/i) || s.match(/redd\.it\/([a-z0-9]+)/i);
  let postId = '';
  let focusRef: string | null = null;
  const apply = (s: string): boolean => {
    const mm = fromPermalink(s);
    if (!mm) return false;
    postId = mm[1]!;
    if (mm[2]) focusRef = 't1_' + mm[2];
    return true;
  };

  if (!apply(raw)) {
    if (/^t3_[a-z0-9]+$/i.test(raw)) {
      postId = raw.replace(/^t3_/i, '');
    } else {
      // Share shortlinks (/r/x/s/CODE — the mobile "Copy link" format) carry no id;
      // follow the redirect to the canonical permalink, then re-parse.
      if (/reddit\.com\//i.test(raw)) {
        const finalUrl = await redditBrowser.resolveUrl(row.id, raw);
        if (finalUrl) apply(finalUrl);
      }
      if (!postId) {
        const thing = await redditBrowser.fetchThing(row.id, raw);
        if (!thing) throw new Error('Could not read that link. Check the URL, and Connect if reading is blocked.');
        if (thing.kind === 'post') postId = thing.ref.replace(/^t3_/i, '');
        else if (!apply(thing.url || '')) focusRef = thing.ref; // a comment we can't parse an id from — focus by fullname
      }
    }
  }
  if (!postId) throw new Error('That does not look like a Reddit post or comment link.');
  const data = await redditBrowser.comments(row.id, postId, 100, focusRef ?? undefined);
  if (!data.post) throw new Error('Could not load that thread — it may be removed or private.');
  res.json({ ...data, focusRef });
}));

// Open a Reddit URL in THIS account's own logged-in window and bring it to front,
// so a multi-account user always lands in the right session.
app.post('/api/accounts/:id/reddit/open', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const url = String((req.body as { url?: unknown }).url ?? '').trim();
  if (!url) throw new Error('Missing URL to open.');
  await redditBrowser.openThread(row.id, url);
  res.json({ ok: true });
}));

app.post('/api/accounts/:id/reddit/draft', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const body = req.body as { context?: unknown; subreddit?: unknown; postRef?: unknown; targetRef?: unknown; chain?: unknown };
  const context = String(body.context ?? '');
  if (!context.trim()) throw new Error('Missing thread context to draft from.');
  const sub = typeof body.subreddit === 'string' ? body.subreddit.replace(/[^A-Za-z0-9_]/g, '') : '';
  const sink: { topComments?: { author: string; text: string; score?: number }[] } = {};
  const chain = await resolveChain(row, body, sink);
  let rules = '';
  if (sub) {
    let cached = tracking.getRules(sub);
    if (cached == null) {
      try {
        cached = await redditBrowser.subredditRules(row.id, sub);
        tracking.setRules(sub, cached);
      } catch {
        cached = '';
      }
    }
    rules = cached;
  }
  // Only a comment-level reply is a thread you're likely already in — skip the extra read for
  // a fresh post-level opportunity, where you have no prior comments to contradict.
  const threadSelf = /^t1_/i.test(String(body.targetRef ?? '')) ? await ownThreadSelf(row, body.postRef, chain) : [];
  const result = await humanLimiter.schedule(() => draftReplies(row.persona, context, { rules, ...replyCtx(row, sub || null, context, { chain, threadSelf, topComments: sink.topComments }) })); // human lane
  logActivity('reddit.draft', { entity: 'account', entityId: row.id });
  res.json(result);
}));

// Refine ONE draft per a freeform instruction (e.g. "shorter", "less formal") or
// to clean up specific AI tells — a one-call, one-draft loop for the UI.
app.post('/api/accounts/:id/reddit/refine', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const b = req.body as { context?: unknown; draft?: unknown; instruction?: unknown; subreddit?: unknown; avoidTells?: unknown; postRef?: unknown; targetRef?: unknown; chain?: unknown };
  const context = String(b.context ?? '');
  const draft = String(b.draft ?? '');
  const instruction = String(b.instruction ?? '').trim();
  if (!draft.trim()) throw new Error('Nothing to refine — the draft is empty.');
  if (!instruction) throw new Error('Missing a refine instruction.');
  const sub = typeof b.subreddit === 'string' ? b.subreddit.replace(/[^A-Za-z0-9_]/g, '') : '';
  const avoidTells = Array.isArray(b.avoidTells) ? b.avoidTells.map(String) : undefined;
  const rules = sub ? tracking.getRules(sub) ?? '' : '';
  const sink: { topComments?: { author: string; text: string; score?: number }[] } = {};
  const chain = await resolveChain(row, b, sink); // Rewrite/Clean-up need the thread too
  const threadSelf = /^t1_/i.test(String(b.targetRef ?? '')) ? await ownThreadSelf(row, b.postRef, chain) : [];
  const revised = await humanLimiter.schedule(() => refineDraft(row.persona, context, draft, instruction, { rules, ...replyCtx(row, sub || null, context, { avoidTells, chain, threadSelf, topComments: sink.topComments }) })); // human lane
  logActivity('reddit.refine', { entity: 'account', entityId: row.id });
  res.json({ draft: revised });
}));

// --- Reword top posts: scrape a subreddit's PROVEN top posts and reword them ---
// into fresh reposts. Copy-only: nothing posts from the tool; you copy & repost.
const TOP_WINDOWS = new Set(['week', 'month', 'year', 'all']);

app.get('/api/accounts/:id/top-posts', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  // The New-posts tab has its OWN subreddit set (postSubs), independent of the
  // Radar tab; a per-request ?subs= override lets you scope a read without saving.
  const override = overrideSubs(req.query.subs);
  const subs = override.length ? override : postSubs(row);
  if (!subs.length) throw new Error('Add one or more subreddits to pull top posts from.');
  if (!redditBrowser.isConnected(row.id)) throw new Error("Connect this account to Reddit first (Radar → Connect) — top posts are read through your logged-in session.");
  const t = (TOP_WINDOWS.has(String(req.query.t)) ? String(req.query.t) : 'year') as 'week' | 'month' | 'year' | 'all';
  const minAgeDays = Math.max(0, Number(req.query.minAgeDays) || 0);
  const limit = Math.min(Number(req.query.limit) || 40, 100);
  const raw = await redditBrowser.subredditTopPosts(row.id, subs, { t, limit, minAgeHours: minAgeDays * 24 });

  // Your own already-posted content — to warn when a "fresh" idea duplicates
  // something this account already posted. And which sources you already reworded.
  const yours = tracking.topTrackedPosts(row.id, 30).map((p) => p.text).filter(Boolean);
  const reworked = tracking.repostedSources(row.id);

  // Per-sub diversity: round-robin across subreddits (each already repost-sorted)
  // so one busy sub can't dominate the top of the list.
  const bySub = new Map<string, typeof raw>();
  for (const p of raw) {
    const k = p.subreddit.toLowerCase();
    const arr = bySub.get(k) ?? [];
    arr.push(p);
    bySub.set(k, arr);
  }
  const ordered: typeof raw = [];
  for (let more = true; more; ) {
    more = false;
    for (const arr of bySub.values()) {
      const next = arr.shift();
      if (next) {
        ordered.push(next);
        more = true;
      }
    }
  }

  res.json({
    source: 'subreddit',
    subs,
    posts: ordered.map((p) => ({
      ref: p.ref,
      title: p.title,
      text: p.text,
      score: p.score,
      replies: p.numComments,
      upvoteRatio: p.upvoteRatio,
      url: p.url,
      permalink: p.permalink,
      subreddit: p.subreddit,
      ageHours: p.ageHours,
      type: p.type,
      question: p.question,
      timeSensitive: p.timeSensitive,
      repostScore: p.repostScore,
      reworked: reworked.has(p.ref),
      dupPct: yours.length ? Math.round(maxSimilarity(p.title + ' ' + (p.text || ''), yours) * 100) : 0,
    })),
  });
}));

const cleanSub = (s: unknown): string => (typeof s === 'string' ? s.replace(/^\/?r\//i, '').replace(/[^A-Za-z0-9_]/g, '') : '');

app.post('/api/accounts/:id/draft-post', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const b = req.body as { sources?: unknown; guidance?: unknown };
  let sources = Array.isArray(b.sources)
    ? (b.sources as Record<string, unknown>[])
        .map((s) => ({
          ref: typeof s.ref === 'string' ? s.ref : undefined,
          title: String(s.title ?? ''),
          text: s.text ? String(s.text) : '',
          subreddit: cleanSub(s.subreddit) || undefined,
          targetSub: cleanSub(s.targetSub) || undefined, // opt-in cross-sub reposting
          type: typeof s.type === 'string' ? s.type : undefined,
          score: typeof s.score === 'number' ? s.score : undefined,
        }))
        .filter((s) => s.title.trim())
    : [];
  // No explicit picks → pull the New-posts subs' proven top posts (old enough to repost).
  if (!sources.length) {
    const subs = postSubs(row);
    if (!subs.length || !redditBrowser.isConnected(row.id)) throw new Error('Connect the account and Find top posts first.');
    const top = await redditBrowser.subredditTopPosts(row.id, subs, { t: 'year', limit: 8, minAgeHours: 24 * 30 });
    sources = top.map((p) => ({ ref: p.ref, title: p.title, text: p.text, subreddit: p.subreddit, targetSub: undefined, type: p.type, score: p.score }));
  }
  if (!sources.length) throw new Error('No top posts found to reword — try a wider time window or lower the minimum age.');
  const picked = sources.slice(0, 6); // bound the single Claude call
  const guidance = typeof b.guidance === 'string' ? b.guidance : '';

  // Real context: the top comments explain WHY each source resonated. Best-effort —
  // one flaky fetch must not fail the whole draft.
  if (redditBrowser.isConnected(row.id)) {
    await Promise.all(
      picked.map(async (s) => {
        if (!s.ref) return;
        try {
          const cs = await redditBrowser.topComments(row.id, s.ref, 3);
          (s as { comments?: string[] }).comments = cs.map((c) => c.text).filter(Boolean);
        } catch {
          /* skip comments for this source */
        }
      }),
    );
  }

  // Formatting rules + house style for the subreddit each will actually be posted
  // to (target sub for cross-sub, else source sub). NOT AI-policy enforcement.
  const destSubs = [...new Set(picked.map((s) => s.targetSub || s.subreddit).filter((x): x is string => !!x))];
  const ruleBlocks: string[] = [];
  for (const s of destSubs) {
    let r = tracking.getRules(s);
    if (r == null) {
      try {
        r = await redditBrowser.subredditRules(row.id, s);
        tracking.setRules(s, r);
      } catch {
        r = '';
      }
    }
    if (r && r.trim()) ruleBlocks.push(destSubs.length > 1 ? `r/${s}:\n${r.trim()}` : r.trim());
  }
  const voiceSub = destSubs.length === 1 ? destSubs[0]! : null;

  const result = await humanLimiter.schedule(() => // human lane: a click, never queued behind a background scan
    rewordPosts(row.persona, picked, {
      knowledge: kbFor(row.id, picked.map((s) => s.title).join(' ') + ' ' + guidance),
      guidance,
      rules: ruleBlocks.join('\n\n') || undefined,
      voiceProfile: voiceSub ? tracking.getVoice(voiceSub) ?? undefined : undefined,
      editPairs: tracking.editPairs(row.id, voiceSub),
      ...profile.approved(row.id),
      usageTag: row.id,
    }),
  );

  // Close the loop: record each reworded source so the picker can flag "already
  // reworked" and, once posted, the repost can feed the learning loop.
  for (const p of result.posts) {
    const s = picked[p.sourceIndex];
    if (s?.ref) tracking.recordRepost(row.id, { sourceRef: s.ref, targetSub: s.targetSub || s.subreddit || null, title: p.titles[0] ?? null });
  }

  logActivity('post.reword', { entity: 'account', entityId: row.id, detail: { account: row.handle, sources: picked.length } });
  // Echo each source's pairing info so the client can build the submit URL, mark
  // posted, and pair variants back to the right card.
  res.json({
    summary: result.summary,
    posts: result.posts.map((p) => {
      const s = picked[p.sourceIndex];
      return {
        ...p,
        sourceRef: s?.ref,
        sourceSub: s?.subreddit,
        sourceType: s?.type,
        targetSub: s?.targetSub || s?.subreddit,
        sourceTitle: s?.title,
      };
    }),
  });
}));

// Refine ONE reworded post body per a freeform instruction (More different / Less
// AI / Shorter …) — reuses the reply refine loop, one cheap call, one body back.
app.post('/api/accounts/:id/refine-post', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const b = req.body as { draft?: unknown; instruction?: unknown; subreddit?: unknown; sourceTitle?: unknown; avoidTells?: unknown };
  const draft = String(b.draft ?? '');
  const instruction = String(b.instruction ?? '').trim();
  if (!draft.trim()) throw new Error('Nothing to refine — the post body is empty.');
  if (!instruction) throw new Error('Missing a refine instruction.');
  const sub = cleanSub(b.subreddit);
  const avoidTells = Array.isArray(b.avoidTells) ? b.avoidTells.map(String) : undefined;
  const rules = sub ? tracking.getRules(sub) ?? '' : '';
  const context = `You are polishing an original Reddit post${b.sourceTitle ? ` on the topic: ${String(b.sourceTitle).slice(0, 200)}` : ''}. It is a standalone post, not a reply — keep a strong opening hook and do not add a meta/disclosure line.`;
  const revised = await humanLimiter.schedule(() => // human lane
    refineDraft(row.persona, context, draft, instruction, {
      rules,
      post: true, // a standalone POST — without this the sub's COMMENT length budget ("~N chars") clipped it to comment size
      knowledge: kbFor(row.id, `${b.sourceTitle ?? ''} ${instruction}`),
      voiceProfile: sub ? tracking.getVoice(sub) ?? undefined : undefined,
      editPairs: tracking.editPairs(row.id, sub || null),
      avoidTells,
      ...profile.approved(row.id),
      usageTag: row.id,
    }),
  );
  logActivity('post.refine', { entity: 'account', entityId: row.id });
  res.json({ draft: revised });
}));

// Close the loop: you posted a reworded post manually — record it against its
// source (so it's flagged "already reworked") AND track it for performance,
// exactly like a manually-tracked original post feeds "top posts to recreate".
app.post('/api/accounts/:id/repost-posted', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const b = req.body as { sourceRef?: unknown; url?: unknown; title?: unknown; text?: unknown; subreddit?: unknown };
  const sourceRef = String(b.sourceRef ?? '').trim();
  const url = String(b.url ?? '').trim();
  const title = String(b.title ?? '').trim();
  const text = String(b.text ?? '');
  const sub = cleanSub(b.subreddit);
  if (!sourceRef) throw new Error('Missing the source post reference.');
  // Re-read the live post from the pasted URL so we track what's actually on Reddit.
  let yourRef: string | null = null;
  let yourUrl: string | null = url || null;
  let posted = text;
  if (url && redditBrowser.isConnected(row.id)) {
    try {
      const thing = await redditBrowser.fetchThing(row.id, url);
      if (thing && thing.kind === 'post') {
        yourRef = thing.ref;
        yourUrl = thing.url;
        posted = `${thing.title}\n\n${thing.text}`.trim();
      }
    } catch {
      /* fall back to the pasted values */
    }
  }
  tracking.markRepostPosted(row.id, sourceRef);
  // Feed the learning loop as an original post (t3_) so it shows up in "top posts".
  tracking.recordTracked(row, {
    subreddit: sub || null,
    targetRef: yourRef,
    targetUrl: yourUrl,
    targetTitle: title || null,
    targetText: posted || null,
    yourRef,
    yourUrl,
    draftText: text || null,
    postedText: posted || null,
  });
  logActivity('post.posted', { entity: 'account', entityId: row.id, detail: { account: row.handle, source: sourceRef } });
  res.json({ ok: true });
}));

// --- Reddit conversations (replies to YOUR posts) ---------------------------
app.get('/api/accounts/:id/reddit/conversations', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const items = await redditBrowser.inbox(row.id, 25);
  // Tag each with its Inbox state so the live view and the queue stop being two
  // blind copies of the same reddit inbox (a reply already drafted into the queue
  // is flagged instead of silently duplicated).
  const statuses = queue.statusesFor(row.id, items.map((i) => i.ref));
  res.json(items.map((i) => ({ ...i, queued: statuses[i.ref] ?? null })));
}));

// --- Tracking / learning loop -----------------------------------------------
app.post('/api/accounts/:id/tracked', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const b = req.body as {
    targetRef?: string;
    targetUrl?: string;
    subreddit?: string;
    draftText?: string;
    postedText?: string;
    yourUrl?: string;
    yourRef?: string;
  };
  let yourRef = b.yourRef ?? null;
  if (!yourRef && b.yourUrl && row.platform === 'reddit') {
    yourRef = await redditBrowser.resolveThing(row.id, b.yourUrl, row.handle).catch(() => null);
  }
  // Re-read the LIVE target so we store what's actually on Reddit now — the post
  // may have been edited between when the draft was copied and when it posted.
  let target: { title: string; text: string; author: string; subreddit: string } | null = null;
  if (row.platform === 'reddit' && (b.targetRef || b.targetUrl)) {
    const t = await redditBrowser.fetchThing(row.id, b.targetRef || b.targetUrl!).catch(() => null);
    if (t) target = { title: t.title, text: t.text, author: t.author, subreddit: t.subreddit };
  }
  const id = tracking.recordTracked(row, {
    subreddit: b.subreddit ?? target?.subreddit ?? null,
    targetRef: b.targetRef ?? null,
    targetUrl: b.targetUrl ?? null,
    targetTitle: target?.title ?? null,
    targetText: target?.text ?? null,
    targetAuthor: target?.author ?? null,
    yourRef,
    yourUrl: b.yourUrl ?? null,
    draftText: b.draftText ?? null,
    postedText: b.postedText ?? b.draftText ?? null,
  });
  logActivity('tracked.add', { entity: 'tracked', entityId: id, detail: { account: row.handle, monitored: !!yourRef } });
  // Reconcile the Inbox: if this target is sitting in the queue as 'new', posting it
  // (from Radar, a thread view, anywhere) marks it done — otherwise it lingered in the
  // Inbox until the auto-detect scheduler happened to catch up.
  const changed = !!(b.targetRef && queue.markDoneByTarget(row.id, b.targetRef));
  if (changed) emitQueue();
  // Pacing moved (this is now the account's last post) — the Inbox's cadence pill reads
  // it from the page's accounts snapshot, which only this event refreshes.
  events.emit('accounts', { account: row.id, reason: 'pacing' }); // snapshot refetch only — never a Radar rebuild
  res.json({ ok: true, id, monitored: !!yourRef });
}));

// Manually add anything to tracking by pasting its Reddit permalink: pull the
// live post/comment content and monitor its score/replies over time.
app.post('/api/accounts/:id/tracked/manual', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Manual tracking by permalink is Reddit-only.');
  const url = String((req.body as { url?: unknown }).url ?? '').trim();
  if (!url) throw new Error('Paste a Reddit post or comment permalink.');
  const thing = await redditBrowser.fetchThing(row.id, url);
  if (!thing) throw new Error('Could not read that permalink. Check the URL, and Connect if reading is blocked.');
  const id = tracking.recordTracked(row, {
    subreddit: thing.subreddit,
    targetRef: thing.ref,
    targetUrl: thing.url,
    targetTitle: thing.title,
    targetText: thing.text,
    targetAuthor: thing.author,
    yourRef: thing.ref, // monitor THIS thing's performance
    yourUrl: thing.url,
    draftText: null,
    postedText: null,
  });
  logActivity('tracked.manual', { entity: 'tracked', entityId: id, detail: { account: row.handle, ref: thing.ref } });
  res.json({ ok: true, id, tracked: { ...thing } });
}));

// Per-account eligibility / health (A11): live karma + age, cached in account_meta.
// Advisory, never blocking. Called from Connect, the "Check health" click, and every ~6h
// by the scheduler. (account_meta.shadow_status is RETIRED: no longer read or written.)
const META_REFRESH_MS = 6 * 3600_000;
const lastMetaRefresh = new Map<string, number>();
async function refreshAccountMeta(row: AccountRow): Promise<{ meta: Awaited<ReturnType<typeof redditBrowser.accountMeta>> | null }> {
  // accountMeta lets a 429 propagate (so the scheduler can trip the breaker) and returns
  // null for anything else. A null must not ERASE what we knew, so the upsert keeps the
  // old numbers (COALESCE).
  const meta = await redditBrowser.accountMeta(row.id).catch((e) => {
    if (is429(e)) throw e;
    return null;
  });
  db.prepare(
    'INSERT INTO account_meta (account_id, karma, age_days, checked_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET karma = COALESCE(excluded.karma, karma), age_days = COALESCE(excluded.age_days, age_days), checked_at = excluded.checked_at',
  ).run(row.id, meta?.karma ?? null, meta?.ageDays ?? null, new Date().toISOString());
  return { meta };
}

app.get('/api/accounts/:id/health', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Health check is Reddit-only.');
  // A throttled read must not turn the click into a red error with no verdict. Trip the
  // breaker and answer from the cache.
  let karma: number | null = null;
  let ageDays: number | null = null;
  let rateLimited = false;
  let connected = false;
  try {
    const { meta } = await refreshAccountMeta(row);
    karma = meta?.karma ?? null;
    ageDays = meta?.ageDays ?? null;
    connected = !!meta;
    lastMetaRefresh.set(row.id, Date.now());
    if (meta) noteSuccess(row.id); // a live me.json read is proof the session works — clear any resume cooldown so automation resumes now
  } catch (e) {
    if (!is429(e)) throw e;
    // Nothing was re-tested: trip the breaker, answer from account_meta, and DON'T stamp
    // the refresh clock, so the scheduler re-probes once the back-off clears.
    noteRateLimit();
    lastMetaRefresh.delete(row.id);
    rateLimited = true;
    connected = redditBrowser.isConnected(row.id);
    const cached = db.prepare('SELECT karma, age_days FROM account_meta WHERE account_id = ?').get(row.id) as { karma: number | null; age_days: number | null } | undefined;
    karma = cached?.karma ?? null;
    ageDays = cached?.age_days ?? null;
  }
  logActivity('account.health', { entity: 'account', entityId: row.id, detail: { karma, rateLimited } });
  res.json({ ok: true, connected, karma, ageDays, rateLimited });
}));

app.get('/api/accounts/:id/tracked', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  res.json(tracking.listTracked(row.id));
}));

// What Claude is ACTUALLY learning from for this account — the examples and edit pairs
// that reach the prompt — so the Tracked tab can show it. The old "What worked" card
// ranked your replies by upvote score under the heading "Claude learns from these",
// which has been false since c230d94: score never decides what Claude sees; how much
// you rewrote a draft does. Same predicate editPairs uses (edit_ratio >= 0.35, most
// rewritten first), read here with the ratio so the card can say "you rewrote 62%".
app.get('/api/accounts/:id/learning', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  const pairs = tracking.editPairs(row.id, null, 5);
  const examples = tracking.examplesFor(row.id, null, pairs, 5);
  const rows = db
    // Same floor as editPairs: a one-liner that replaced a draft ("this, thanks") scores
    // edit_ratio ~0.96 and would top the card. An ABSOLUTE floor, not a ratio to the draft:
    // cutting a 450-char draft to one real 150-char sentence is the Shorter habit, and a
    // ratio silently threw every such pair away.
    .prepare("SELECT draft_text, posted_text, edit_ratio FROM tracked WHERE account_id = ? AND removed = 0 AND edit_ratio >= 0.35 AND draft_text IS NOT NULL AND posted_text IS NOT NULL AND length(trim(posted_text)) >= 25 ORDER BY edit_ratio DESC LIMIT 5")
    .all(row.id) as unknown as { draft_text: string; posted_text: string; edit_ratio: number }[];
  res.json({ examples, editPairs: rows.map((r) => ({ draft: r.draft_text, final: r.posted_text, ratio: r.edit_ratio })) });
}));

app.post('/api/accounts/:id/tracked/refresh', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  // No age cap on an explicit click. The 7d default exists to stop the 2h SCHEDULER
  // re-fetching settled scores forever; a human pressing "Refresh performance" on a
  // 10-day-old reply they can see listed means it, and silently doing nothing (the
  // Tracked view lists rows with no cap) would just look broken.
  const items = tracking.trackedForRefresh(row.id, 36500); // ~100y, not Infinity — the Date math throws on that
  let updated = 0;
  for (const t of items) {
    if (!t.your_ref) continue;
    try {
      const s = await redditBrowser.thingStats(row.id, t.your_ref);
      if (s) {
        tracking.addSample(t.id, s.score, s.replies);
        updated++;
      }
      // Also re-read the live target text — the post may have been edited since.
      if (t.target_ref || t.target_url) {
        const live = await redditBrowser.fetchThing(row.id, t.target_ref || t.target_url!).catch(() => null);
        if (live) tracking.updateTargetText(t.id, live.title, live.text, live.author);
      }
    } catch {
      /* skip this one (e.g. Reddit not connected) */
    }
  }
  logActivity('tracked.refresh', { entity: 'account', entityId: row.id, detail: { updated, of: items.length } });
  res.json({ ok: true, updated, tracked: tracking.listTracked(row.id) });
}));

app.delete('/api/accounts/:id/tracked/:tid', h(async (req, res) => {
  accountRow(req.params.id!);
  tracking.deleteTracked(req.params.tid!);
  res.json({ ok: true });
}));

app.get('/api/accounts/:id/timing', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  res.json(tracking.timingSummary(row.id));
}));

// --- Settings & queue -------------------------------------------------------
app.get('/api/settings', h(async (_req, res) => {
  res.json(settings.all());
}));
app.put('/api/settings', h(async (req, res) => {
  res.json(settings.update(req.body ?? {}));
}));

// --- Knowledge base ---------------------------------------------------------
app.get('/api/knowledge', h(async (req, res) => {
  const accountId = req.query.accountId ? String(req.query.accountId) : undefined;
  res.json(knowledge.list(accountId));
}));
app.post('/api/knowledge', h(async (req, res) => {
  const b = req.body as { accountId?: string | null; title?: string; content?: string; enabled?: boolean };
  if (b.accountId) accountRow(b.accountId); // validate scope if account-specific
  const row = knowledge.add({ accountId: b.accountId ?? null, title: b.title, content: b.content ?? '', enabled: b.enabled });
  logActivity('knowledge.add', { entity: 'knowledge', entityId: row.id, detail: { scope: row.account_id ?? 'global' } });
  res.json(row);
}));
app.put('/api/knowledge/:kid', h(async (req, res) => {
  const b = req.body as { title?: string; content?: string; enabled?: boolean; accountId?: string | null };
  if (b.accountId) accountRow(b.accountId);
  const row = knowledge.update(req.params.kid!, b);
  logActivity('knowledge.update', { entity: 'knowledge', entityId: row.id });
  res.json(row);
}));
app.delete('/api/knowledge/:kid', h(async (req, res) => {
  knowledge.remove(req.params.kid!);
  logActivity('knowledge.remove', { entity: 'knowledge', entityId: req.params.kid! });
  res.json({ ok: true });
}));

app.get('/api/queue', h(async (_req, res) => {
  const accts = new Map(
    (db.prepare('SELECT id, handle, platform FROM accounts').all() as unknown as { id: string; handle: string; platform: string }[]).map((a) => [a.id, a]),
  );
  const items = queue.listNew({ interleaveAccounts: true });
  res.json(items.map((it) => ({ ...it, account: accts.get(it.account_id) ?? null })));
}));
app.get('/api/queue/count', h(async (_req, res) => {
  res.json(queue.countNew());
}));
// Machine-baseline update. After a Rewrite / Shorter / Clean-up the client stores the
// returned text here, so a later Mark-posted measures edit_ratio against what CLAUDE last
// produced — not the original draft. Without this every one-click refine was recorded as
// a HUMAN rewrite, and editPairs ("the best signal in the app") learned Claude-vs-Claude:
// the more you leaned on the fast buttons, the more drafts converged on Claude's own style.
app.put('/api/queue/:id/draft', h(async (req, res) => {
  const id = String(req.params.id ?? '');
  const draft = (req.body as { draft?: unknown }).draft;
  if (typeof draft !== 'string' || !draft.trim()) throw new Error('draft is required.');
  // A new machine baseline also retires the Radar-tab edit riding in the snapshot: it was an
  // edit OF the old draft, and the card would otherwise re-seed it over the new one.
  const r = db
    .prepare("UPDATE queue SET draft_text = ?, post_json = CASE WHEN json_valid(post_json) THEN json_remove(post_json, '$.edited') ELSE post_json END WHERE id = ? AND status = 'new'")
    .run(draft.slice(0, 10_000), id);
  res.json({ ok: true, updated: Number(r.changes) > 0 });
}));
// The AI-tell rules, served so the browser's lint runs the server's ONE table instead of
// a hand-synced copy — which drifted the moment a rule was added to only one side.
app.get('/api/lint-rules', h(async (_req, res) => {
  res.json({ rules: TELL_RULES });
}));
app.post('/api/queue/:qid/done', h(async (req, res) => {
  queue.setStatus(req.params.qid!, 'done');
  emitQueue();
  res.json({ ok: true });
}));
app.post('/api/queue/:qid/dismiss', h(async (req, res) => {
  queue.setStatus(req.params.qid!, 'dismissed');
  emitQueue();
  res.json({ ok: true });
}));
app.post('/api/queue/:qid/undismiss', h(async (req, res) => {
  queue.setStatus(req.params.qid!, 'new');
  emitQueue();
  res.json({ ok: true });
}));

// Re-check ONE Inbox item against the live thread: read its current comment count and
// either remove it (filled up past the buried ceiling / aged out — someone likely already
// made the draft's point) or refresh the card to the real numbers. One Reddit read; a
// manual action, so it runs even while automation eases off near the shared-IP budget.
app.post('/api/accounts/:id/queue/:qid/recheck', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  if (!redditBrowser.isConnected(row.id)) throw new Error('Connect this account to Reddit first (Radar → Connect).');
  const item = queue.getById(req.params.qid!);
  if (!item || item.account_id !== row.id) throw new Error('Inbox item not found.');
  let ref = item.target_ref || '';
  try {
    const s = JSON.parse(item.post_json || '{}');
    if (s && typeof s.ref === 'string') ref = s.ref;
  } catch {
    /* fall back to target_ref */
  }
  const postId = String(ref).replace(/^t3_/, '');
  if (!postId) {
    res.json({ ok: true, removed: false, unknown: true });
    return;
  }
  let fresh;
  try {
    fresh = (await redditBrowser.comments(row.id, postId, 1, undefined, 1)).post;
  } catch (e) {
    if (is429(e)) {
      noteRateLimit();
      throw new Error('Reddit is rate-limiting reads right now — try the re-check again shortly.');
    }
    throw e;
  }
  if (!fresh) {
    res.json({ ok: true, removed: false, unknown: true });
    return;
  }
  // The row's OWN burial line (per-sub, from the snapshot) — a fixed 120 here would retire
  // a busy-sub pick the Radar deliberately chose at a higher count, which is the automatic
  // path's rule too (expireStale). Read before refreshSnapshot, while the snapshot is ours.
  if (queue.isBuried(fresh.numComments, fresh.ageHours, queue.buriedAboveFor(item))) {
    queue.expireById(item.id);
    emitQueue();
    logActivity('queue.recheck', { entity: 'account', entityId: row.id, detail: { qid: item.id, removed: true, numComments: fresh.numComments, ageHours: fresh.ageHours } });
    res.json({ ok: true, removed: true, numComments: fresh.numComments, replyWindow: fresh.replyWindow });
    return;
  }
  queue.refreshSnapshot(item.id, fresh);
  emitQueue();
  logActivity('queue.recheck', { entity: 'account', entityId: row.id, detail: { qid: item.id, removed: false, numComments: fresh.numComments } });
  res.json({ ok: true, removed: false, numComments: fresh.numComments, replyWindow: fresh.replyWindow, saturated: fresh.saturated, ageHours: fresh.ageHours });
}));

// Bulk triage: dismiss every 'new' item, optionally scoped to one kind and/or one
// account — matching whatever the Inbox's kind segment + account facet currently show.
// Returns the affected ids so the client can offer Undo.
app.post('/api/queue/dismiss-all', h(async (req, res) => {
  const raw = String(req.query.kind ?? '');
  const kind = raw === 'opportunity' || raw === 'reply' ? raw : undefined;
  // Optional account scope, so the Inbox's per-account facet dismisses only that
  // account's shown items — not every account's items of this kind. dismissAll selects
  // by predicate (status='new' AND kind? AND account?), so it can't over-dismiss beyond
  // what's shown, skips anything already handled, and needs no id-list cap.
  const account = String(req.query.account ?? '').trim() || undefined;
  const ids = queue.dismissAll(kind, account);
  emitQueue();
  logActivity('queue.dismiss_all', { detail: { count: ids.length, kind: kind ?? 'all', account: account ?? 'all' } });
  res.json({ ok: true, ids });
}));
app.post('/api/queue/undismiss-all', h(async (req, res) => {
  const ids = Array.isArray((req.body as { ids?: unknown }).ids) ? (req.body as { ids: unknown[] }).ids.map(String).slice(0, 1000) : [];
  queue.setStatusMany(ids, 'new');
  emitQueue();
  res.json({ ok: true, count: ids.length });
}));

// "Check my angles": for the borderline Inbox opportunities, read each thread's CURRENT top
// comments and use ONE Claude call to judge whether the draft's point has already been made.
// Up to ANGLE_CHECK_MAX Reddit reads (a manual action, so it runs even near the shared-IP
// budget) plus a single ~40s call — the batching is the whole point: one call, many items.
// 'taken' items are removed; 'partial' flagged on the card; 'open' cleared.
const ANGLE_MAX = 40; // hard ceiling on reads per click — a manual action, but bound the burst
const ANGLE_BATCH = 8; // items per Claude call: small enough the model's 1..n numbering stays reliable
app.post('/api/queue/check-angles', h(async (req, res) => {
  const body = (req.body ?? {}) as { ids?: unknown };
  const wantIds = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null;
  let opps = queue.listNew().filter((it) => it.kind === 'opportunity');
  if (wantIds) opps = opps.filter((it) => wantIds.has(it.id));
  const total = opps.length;
  // Oldest first (most likely overtaken), bounded only by a generous read ceiling — no more
  // silent "just 6". If there genuinely are more than the ceiling, the response says so.
  opps = opps.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)).slice(0, ANGLE_MAX);

  // 1) Read each candidate's current top comments.
  const angleItems: AngleItem[] = [];
  const ids: string[] = [];
  const removedStale: string[] = []; // buried at read time — expired without a prompt spend
  const noDraft: string[] = []; // nothing to judge yet — left open, not spent
  const usedEdit = new Set<string>(); // judged on the human's rewrite — a verdict flags these, never expires them
  const keptStale: string[] = []; // buried at read time, but you had rewritten them — kept, not retired
  let firstAcctId = '';
  let rateLimited = false;
  for (const it of opps) {
    let acct: AccountRow;
    try {
      acct = accountRow(it.account_id);
    } catch {
      continue; // account gone
    }
    // A row saved from "N more posts scanned" has no draft yet. The verdict judges whether
    // the DRAFT's point is already made — an empty draft got judged 'taken' and expired,
    // and seenTarget then refused the post forever. Leave it open (needs no read, so it is
    // reported even for an account that is not connected); the card offers Draft.
    // Judge what the HUMAN will post: a Radar-tab rewrite rides beside the machine draft
    // (liveView surfaces it as `edited`). Judging the machine text expired rows whose
    // rewrite made a different point — and took the rewrite with them.
    const human = String((it as { edited?: string | null }).edited ?? '').trim();
    const judgeText = human || (it.draft_text || '').trim();
    if (!judgeText) {
      noDraft.push(it.id);
      continue;
    }
    if (human) usedEdit.add(it.id);
    if (acct.platform !== 'reddit' || !redditBrowser.isConnected(acct.id)) continue;
    let ref = it.target_ref || '';
    let title = it.title || '';
    try {
      const s = JSON.parse(it.post_json || '{}');
      if (s && typeof s.ref === 'string') ref = s.ref;
      if (s && typeof s.title === 'string') title = s.title;
    } catch {
      /* fall back to the columns */
    }
    const postId = String(ref).replace(/^t3_/, '');
    if (!postId) continue;
    let r;
    try {
      r = await redditBrowser.comments(acct.id, postId, 12, undefined, 12);
    } catch (e) {
      if (is429(e)) {
        noteRateLimit();
        rateLimited = true;
        break; // stop reading — judge what we already have
      }
      continue; // transient read failure — skip this item
    }
    // The same read also returns the LIVE post (numComments / ageHours). It used to be thrown
    // away: after "Check angles (20)" the cards still showed the stale projected count, an
    // already-buried thread still got a Claude batch spent on it, and the user then clicked
    // Re-check per item — one more read each. Use it: expire what's already buried without
    // spending prompt budget on it, and refresh the snapshot on everything else.
    // Same per-sub line as expireStale and Re-check (a fixed 120 retired busy-sub picks the
    // Radar chose above it). A row carrying YOUR rewrite is never thrown away on a read:
    // it is left for you to judge, the way a 'taken' verdict on one is flagged, not expired.
    if (r.post && queue.isBuried(r.post.numComments, r.post.ageHours, queue.buriedAboveFor(it))) {
      if (usedEdit.has(it.id)) {
        keptStale.push(it.id);
        continue;
      }
      queue.expireById(it.id);
      removedStale.push(it.id);
      continue;
    }
    if (r.post) queue.refreshSnapshot(it.id, r.post);
    const cmts = r.comments;
    if (!firstAcctId) firstAcctId = acct.id;
    angleItems.push({ subreddit: it.subreddit || '', title, draft: judgeText, comments: cmts.map((c) => ({ author: c.author, text: c.text })) });
    ids.push(it.id);
  }

  // 2) Judge in batches. Each batch is ONE Claude call; a DESTRUCTIVE removal only fires when
  // that batch's verdict set is a clean 1..n permutation (verdictsAligned) — batched
  // numbered-list judging is exactly where a model drops/renumbers an item and would expire
  // the WRONG one. Keeping batches small keeps that guard from rejecting a whole big batch.
  const removed: string[] = [];
  const flagged: string[] = []; // 'taken' on a human-rewritten row: marked, kept
  const partial: string[] = [];
  let anyMisaligned = false;
  for (let off = 0; off < angleItems.length; off += ANGLE_BATCH) {
    const batch = angleItems.slice(off, off + ANGLE_BATCH);
    const batchIds = ids.slice(off, off + ANGLE_BATCH);
    const verdicts = await humanLimiter.schedule(() => checkAngles(batch)); // a click — human lane
    const aligned = verdictsAligned(verdicts, batch.length);
    if (!aligned) anyMisaligned = true;
    for (const v of verdicts) {
      const id = batchIds[v.i - 1];
      if (!id) continue;
      if (v.verdict === 'taken') {
        if (!aligned) continue; // suspect indexing — keep it rather than wrongly remove it
        if (usedEdit.has(id)) {
          // The human already put work into this one: flag it, never throw the rewrite away.
          queue.setAngle(id, { verdict: 'taken', why: v.why });
          flagged.push(id);
        } else {
          queue.expireById(id);
          removed.push(id);
        }
      } else if (v.verdict === 'partial') {
        queue.setAngle(id, { verdict: 'partial', why: v.why });
        partial.push(id);
      } else {
        queue.setAngle(id, null); // 'open' — clear any stale marker from a prior check
      }
    }
  }

  if (angleItems.length || removedStale.length) emitQueue();
  logActivity('queue.check_angles', { entity: 'account', entityId: firstAcctId || 'queue', detail: { total, checked: angleItems.length, removed: removed.length, flagged: flagged.length, partial: partial.length, removedStale: removedStale.length, keptStale: keptStale.length } });
  res.json({ ok: true, total, checked: angleItems.length, removed, flagged, partial, removedStale, keptStale, noDraft, aligned: !anyMisaligned, capped: total > ANGLE_MAX, rateLimited });
}));

// Promote Radar picks into the durable Inbox (the quick-scan -> save-the-search
// bridge). Opt-in only; idempotent via queue.add's status-aware dedup.
app.post('/api/accounts/:id/queue-picks', h(async (req, res) => {
  const row = accountRow(req.params.id!);
  if (row.platform !== 'reddit') throw new Error('Not a Reddit account.');
  const body = req.body as { picks?: unknown };
  const picks = Array.isArray(body.picks) ? body.picks.slice(0, 25) : [];
  let saved = 0;
  const seenRefs: string[] = [];
  for (const pk of picks) {
    const o = clientPickToOpportunity(pk);
    if (!o) continue;
    const id = queue.add(opportunityInput(row, o));
    if (id) {
      saved++;
      seenRefs.push(o.post.ref);
    }
  }
  if (seenRefs.length) tracking.markSeen(row.id, seenRefs);
  emitQueue();
  logActivity('queue.save', { entity: 'account', entityId: row.id, detail: { account: row.handle, saved } });
  res.json({ ok: true, saved });
}));

// Live updates (SSE): the UI subscribes here instead of polling. Long-lived, so
// it's NOT wrapped in h(); auto-reconnects natively via EventSource.
function emitQueue(): void {
  events.emit('queue', queue.countNew());
}
app.get('/api/events', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders?.();
  res.write(': connected\n\n');
  events.addClient(res);
  req.on('close', () => res.end());
});

// Run auto-scan / auto-monitor once, right now (a "check now" button).
app.post('/api/run-automation', h(async (_req, res) => {
  // Share the scheduler's in-flight lock. A click DURING a tick — which is exactly when you
  // click "run sweep now", you're waiting on one — used to compute the identical unseen set
  // (queue rows are written only after analyzeReddit resolves), queue a duplicate radar
  // prompt (the most expensive call in the app) behind the tick's, and have every resulting
  // queue.add return null. A running tick now answers 202 and the client shows why.
  if (ticking) {
    res.status(202).json({ ok: false, running: true, note: 'A background sweep is already running — its results will land in the Inbox.' });
    return;
  }
  ticking = true;
  const myGen = ++tickGen;
  tickStartedAt = Date.now(); // so the watchdog can force-clear a wedged manual sweep too
  const accts = db.prepare('SELECT * FROM accounts').all() as unknown as AccountRow[];
  let opportunities = 0;
  let replies = 0;
  try {
    for (const row of accts) {
      if (!redditBrowser.isConnected(row.id)) continue;
      if (redditSubs(row).length) {
        try {
          const r = await scanReddit(row, true);
          const queuedRefs: string[] = [];
          for (const item of r.ranked) {
            const id = queue.add(opportunityInput(row, item));
            if (id) {
              opportunities++;
              queuedRefs.push(item.post.ref);
            }
          }
          // Mark seen only the picks that actually landed in the queue.
          if (queuedRefs.length) tracking.markSeen(row.id, queuedRefs);
        } catch (e) {
          // Mirror the tick: a failure counts toward the account's cooldown, and a 429 trips
          // the breaker and stops the remaining accounts — the manual path used to swallow
          // both and keep hammering a throttled IP across N accounts.
          noteFailure(row.id);
          if (is429(e)) {
            noteRateLimit();
            break;
          }
        }
      }
      try {
        replies += await monitorAccount(row, 5);
      } catch (e) {
        noteFailure(row.id);
        if (is429(e)) {
          noteRateLimit();
          break;
        }
      }
    }
  } finally {
    if (myGen === tickGen) ticking = false; // only if we're still the current sweep
  }
  emitQueue();
  res.json({ ok: true, opportunities, replies });
}));

// --- Audit ------------------------------------------------------------------
app.get('/api/activity', h(async (_req, res) => {
  res.json(recentActivity(100));
}));

// --- Background scheduler runtime + observability ---------------------------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Per-account scan schedule — replaces the single global lastScan gate for SCANNING (the
// readout still sees lastScan as "any account scanned"). Keyed on when each account LAST
// scanned (missing = "never since boot"); the due time is derived from it every tick with
// the CURRENT interval. First scan lands one interval after boot.
const lastScanAt = new Map<string, number>();
const bootAt = Date.now();

// Baselines start at "now" so the first tick after a restart waits a full
// interval instead of firing sampling + a full scan + a full monitor at once.
let lastSample = Date.now();
let lastScan = Date.now();
let lastMonitor = Date.now();
let lastDetect = Date.now();
let lastTickAt = 0;
let ticking = false;
let tickStartedAt = 0;
// Generation token: each tick captures its id, and only clears `ticking` if it's
// still the current one — so a wedged tick the watchdog abandoned can't zero the
// lock out from under the tick that replaced it (which would let ticks overlap).
let tickGen = 0;
let schedulerRuns = 0;
let schedulerErrors = 0;
// A tick can legitimately run several minutes (serialized Claude calls); this is
// a backstop watchdog ceiling — only a genuinely wedged tick exceeds it.
const MAX_TICK_MS = Math.max(config.claude.timeoutMs * 12, 20 * 60_000);

// Per-account consecutive-failure cooldown, so one logged-out / rate-limited
// account isn't re-hammered every tick (and never blocks the others).
const acctFail = new Map<string, { fails: number; until: number }>();
function noteFailure(id: string): void {
  const cur = acctFail.get(id) ?? { fails: 0, until: 0 };
  cur.fails += 1;
  const base = Math.min(30 * 60_000, 30_000 * 2 ** (cur.fails - 1)); // 30s → 30m
  cur.until = Date.now() + base * (0.75 + Math.random() * 0.5); // ±25% jitter
  acctFail.set(id, cur);
}
function noteSuccess(id: string): void {
  acctFail.delete(id);
  breaker.strikes = 0; // a good read proves Reddit isn't throttling us right now
}
function onCooldown(id: string): boolean {
  const c = acctFail.get(id);
  return !!c && Date.now() < c.until;
}

// Reddit rate-limit breaker: one switch for the whole app. A 429 means Reddit is
// throttling this machine, so every automated read backs off together (2m → 30m).
type Breaker = { until: number; strikes: number };
const breaker: Breaker = { until: 0, strikes: 0 };
// ONLY 429 — the actual IP-wide throttle signal. NOT 403: Reddit returns 403 for a
// private / quarantined / banned subreddit (or a forbidden multi), which is a per-read
// fact about that sub, not the IP. Treating 403 as a rate limit let one watched private
// sub pause automation for EVERY account. A 403 still fails its own read via noteFailure.
// (.status is lost when the error crosses page.evaluate, so the message match does the
// real work; the tag is belt-and-suspenders for reads that throw in-process.)
const is429 = (e: unknown): boolean => {
  return (e as { status?: number } | undefined)?.status === 429 || /\bHTTP 429\b/.test((e as Error)?.message || '');
};
// A `.catch` for a best-effort Reddit read that returns [] on ordinary failure but lets a
// 429 PROPAGATE — otherwise a swallowed rate limit never reaches the scheduler's catch and
// the breaker never trips (detect/monitor read bursts continue while throttled).
const rethrow429 = (e: unknown): never[] => {
  if (is429(e)) throw e;
  return [];
};
// Errors that came out of the Claude stage of a scan/monitor, tagged at the call boundary
// so the scheduler can tell "Reddit read failed" (back the account off) from "the draft
// failed" (quota window, timeout, prose instead of JSON — the session is fine). Claude's
// own errors are plain Errors with assorted messages, so the tag is the only reliable line.
const CLAUDE_STAGE = Symbol('claudeStage');
async function claudeStage<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e && typeof e === 'object') (e as Record<symbol, unknown>)[CLAUDE_STAGE] = true;
    throw e;
  }
}
const isClaudeError = (e: unknown): boolean => !!e && typeof e === 'object' && (e as Record<symbol, unknown>)[CLAUDE_STAGE] === true;
function noteRateLimit(): void {
  breaker.strikes = Math.min(breaker.strikes + 1, 6);
  const base = Math.min(30 * 60_000, 2 * 60_000 * 2 ** (breaker.strikes - 1)); // 2m → 30m
  breaker.until = Date.now() + base * (0.75 + Math.random() * 0.5);
  bgActivity('reddit.rate_limited', {
    forMin: Math.round((breaker.until - Date.now()) / 60_000),
    note: 'Reddit is rate-limiting reads — pausing automated scans until it clears.',
  });
}
function rateLimited(): boolean {
  return Date.now() < breaker.until;
}
/** The current back-off deadline (for the status readout), or null. */
function rateLimitedUntilAny(): number | null {
  return breaker.until > Date.now() ? breaker.until : null;
}

// Soft hourly read ceiling across all accounts (aggregate, per shared IP). A safety net,
// not a throttle for normal use — it only gates AUTOMATED scans; anything you click still
// runs. When tripped, automation waits out the hour rather than push the IP further.
const READ_BUDGET_PER_HOUR = 1500;
// How many of an account's tracked COMMENTS get a live reply-count read per 2h pass
// (newest first). The count settles within a day or two, so re-reading a week of them
// every pass would spend the read budget on numbers that no longer move.
const REPLY_COUNT_MAX = 25;
function overReadBudget(): boolean {
  return redditBrowser.readStats().reads >= READ_BUDGET_PER_HOUR;
}
function setAccountStatus(id: string, status: string): void {
  db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(status, id);
}
// Structured log line + an Activity row for background operations
// (the scheduler previously recorded nothing, so failures were invisible).
function slog(op: string, detail: Record<string, unknown> = {}): void {
  console.log(`[${new Date().toISOString()}] ${op} ${JSON.stringify(detail)}`);
}
function bgActivity(action: string, detail: Record<string, unknown>): void {
  slog(action, detail);
  try {
    logActivity(action, { actor: 'scheduler', detail });
  } catch {
    /* never let logging throw */
  }
}

// isConnected() only proves the page is OPEN — not that it is still logged IN. An
// expired session reads as "connected" while every read quietly returns nothing, so
// scheduled work would skip the account forever without ever saying why.
//
// Two things are load-bearing here:
//  1. "logged out" vs "couldn't check" — checkSession THROWS on a failed read
//     (offline / 429 / timeout) and only returns null when the read SUCCEEDED and
//     nobody is logged in. A blip must never disable an account's automation, so an
//     inconclusive check falls through to the old behaviour (do the work, let the
//     normal error path handle it).
//  2. The answer is cached EITHER WAY, so a scan+monitor+detect cycle costs one
//     check rather than three — including when the session is dead.
type SessionState = 'live' | 'logged-out' | 'unknown';
const sessionChecked = new Map<string, { at: number; state: Exclude<SessionState, 'unknown'> }>();
const markedExpired = new Set<string>(); // already-flagged accounts → write/log on the TRANSITION only
const SESSION_RECHECK_MS = 5 * 60_000;
async function sessionState(accountId: string): Promise<SessionState> {
  const c = sessionChecked.get(accountId);
  if (c && Date.now() - c.at < SESSION_RECHECK_MS) return c.state;
  try {
    const state = (await redditBrowser.checkSession(accountId)) ? 'live' : 'logged-out';
    sessionChecked.set(accountId, { at: Date.now(), state });
    return state;
  } catch {
    return 'unknown'; // the CHECK failed, not the session — never cache or punish this
  }
}
/** Called when a Connect/resume proves the session is good, so the UI clears at once. */
function noteSessionLive(accountId: string): void {
  sessionChecked.set(accountId, { at: Date.now(), state: 'live' });
  markedExpired.delete(accountId);
}

// Lazily bring an account's session up before scheduled work: reuse a live one,
// else (if enabled and not on cooldown) relaunch the persisted context and verify
// login non-interactively. Never attempts to log in — that's the user's job.
async function ensureConnected(row: AccountRow): Promise<boolean> {
  // The per-account failure cooldown used to be consulted ONLY on the not-connected
  // branch below, so a connected account that kept failing (the subscription's quota
  // window exhausted, a persistent 403 on a private sub, prose from the ranking call)
  // ran its full read burst every tick with `fails` climbing and nothing backing off —
  // wasted reads during exactly the windows
  // when nothing could be drafted. Honour it first, for every account.
  if (onCooldown(row.id)) return false;
  if (redditBrowser.isConnected(row.id)) {
    const state = await sessionState(row.id);
    if (state === 'logged-out') {
      // Page open but the session is dead. Flag it ONCE (not every cycle) — the
      // status column carries the steady state; re-logging it would bury the log.
      if (!markedExpired.has(row.id)) {
        markedExpired.add(row.id);
        setAccountStatus(row.id, 'reconnect_required');
        bgActivity('reddit.session_expired', { account: row.id });
      }
      return false;
    }
    // 'live', or 'unknown' (the check itself failed) — proceed either way. Tracking
    // the flag in memory, not row.status: rows are snapshotted once per tick, so a
    // status written this tick wouldn't be visible on the row we were handed.
    if (state === 'live' && markedExpired.delete(row.id)) setAccountStatus(row.id, 'connected'); // recovered
    return true;
  }
  if (!settings.all().resumeSessions || !redditBrowser.hasProfile(row.id) || onCooldown(row.id)) return false;
  const user = await redditBrowser.resume(row.id).catch(() => null);
  if (user) {
    setAccountStatus(row.id, 'connected');
    noteSessionLive(row.id); // a successful resume IS a verified session
    noteSuccess(row.id);
    return true;
  }
  setAccountStatus(row.id, 'reconnect_required');
  markedExpired.add(row.id);
  noteFailure(row.id);
  return false;
}

// Relaunch sessions that were live before a restart (cookies persist on disk), so
// automation isn't silently disabled until the next manual Connect. Staggered to
// avoid a simultaneous headed-Chrome burst; gated behind the resumeSessions setting.
// Accounts the boot-resume is restoring (or is about to). The UI serves long before
// this finishes — a headed Chrome per account, staggered — so without this the page
// reads "not connected" and tells you to click Connect while we are literally
// restoring that very session. `resuming` lets it say "connecting…" instead, and the
// SSE below tells the already-open page the moment each one settles.
const resumingSessions = new Set<string>();

async function resumeSessionsOnBoot(): Promise<void> {
  if (!settings.all().resumeSessions) return;
  const accts = (db.prepare("SELECT * FROM accounts WHERE platform = 'reddit'").all() as unknown as AccountRow[]).filter((r) => redditBrowser.hasProfile(r.id));
  if (!accts.length) return;
  // Mark them ALL up front, not one at a time: with the stagger the last account waits
  // seconds for its turn, and during that wait it must not read as "not connected".
  for (const row of accts) resumingSessions.add(row.id);
  events.emit('accounts', { resuming: accts.length });
  for (const row of accts) {
    try {
      const user = await redditBrowser.resume(row.id);
      setAccountStatus(row.id, user ? 'connected' : 'reconnect_required');
      if (user) noteSessionLive(row.id);
      else markedExpired.add(row.id); // already flagged — don't re-log it every cycle
      slog(user ? 'session.resumed' : 'session.reconnect_required', { account: row.id, user });
    } catch {
      setAccountStatus(row.id, 'reconnect_required');
      markedExpired.add(row.id);
    }
    resumingSessions.delete(row.id);
    events.emit('accounts', { account: row.id }); // this one settled — refresh the open page
    await sleep(1500);
  }
}

app.get('/api/health', h(async (_req, res) => {
  const accts = db.prepare("SELECT id, handle, status FROM accounts WHERE platform = 'reddit'").all() as unknown as { id: string; handle: string; status: string }[];
  res.json({
    ok: true,
    version: APP_VERSION,
    mockClaude: config.claude.mock,
    claude: claudeQueueCounts(), // both lanes: what a pending Rewrite is queued behind
    scheduler: {
      ticking,
      latched: ticking && tickStartedAt > 0 && Date.now() - tickStartedAt > MAX_TICK_MS,
      lastTickAt: lastTickAt ? new Date(lastTickAt).toISOString() : null,
      lastScanAt: new Date(lastScan).toISOString(),
      lastMonitorAt: new Date(lastMonitor).toISOString(),
      runs: schedulerRuns,
      errors: schedulerErrors,
    },
    reddit: {
      // Shared-IP read budget + rate-limit breaker (R4), for observability + a future
      // usage readout. reads = aggregate across all accounts this rolling hour.
      readsThisHour: redditBrowser.readStats().reads,
      readBudget: READ_BUDGET_PER_HOUR,
      rateLimitedUntil: rateLimitedUntilAny() ? new Date(rateLimitedUntilAny() as number).toISOString() : null, // current back-off deadline
    },
    queueDepth: queue.countNew().total,
    accounts: accts.map((a) => ({
      id: a.id,
      handle: a.handle,
      status: a.status,
      connected: redditBrowser.isConnected(a.id),
      cooldownUntil: onCooldown(a.id) ? new Date(acctFail.get(a.id)!.until).toISOString() : null,
    })),
  });
}));

/** `deferred` counts only accounts the rate-limit breaker turned away, so the caller can retry
 *  those soon instead of losing the whole 2h interval — while a pass with nothing to do
 *  still counts as run (otherwise it repeated on every 60s tick). */
export async function sampleTracked(accts: AccountRow[]): Promise<{ sampled: number; deferred: number }> {
  let sampled = 0;
  let deferred = 0;
  for (const row of accts) {
    if (!redditBrowser.isConnected(row.id)) continue;
    if (rateLimited()) {
      deferred++;
      continue; // backing off after a 429
    }
    const items = tracking.trackedForRefresh(row.id).filter((t) => t.your_ref);
    if (!items.length) continue;
    let readsWork = false;
    const missing: string[] = [];
    // ONE batched info.json read per 100 items for scores. It used to be 2-3 reads PER
    // item — including a full limit=500 thread walk — so tracking reads exceeded discovery
    // reads and a mature account could trip the hourly budget on its own score-checks. A
    // thrown batch (429/network) says nothing about the items; leave them for next time.
    let stats: Map<string, { score: number; numComments?: number }>;
    try {
      stats = await redditBrowser.thingStatsMany(row.id, items.map((t) => t.your_ref!));
    } catch (e) {
      if (is429(e)) {
        // Throttled: trip the breaker and defer, so the caller retries soon instead of
        // waiting a whole interval.
        noteRateLimit();
        deferred++;
      }
      continue;
    }
    sampled++;
    let throttled = false;
    // The reply-count reads below are ONE per comment and the only per-item reads left, so
    // they are bounded twice: the newest REPLY_COUNT_MAX comments (a week-old comment's
    // reply count has long stopped moving), and never past the hourly read ceiling.
    const replyCountFor = new Set(
      items
        .filter((t) => /^t1_/i.test(t.your_ref!))
        .sort((a, b) => Date.parse(b.posted_at || '') - Date.parse(a.posted_at || ''))
        .slice(0, REPLY_COUNT_MAX)
        .map((t) => t.id),
    );
    for (const t of items) {
      const s = stats.get(t.your_ref!);
      if (s) {
        // info.json carries a live comment count for a POST but nothing for a comment's
        // replies — dropping the walk froze the Tracked card's "N replies" at whatever it
        // last read (0 for anything tracked since). One bounded read per comment, here on
        // the 2h pass only (trackedForRefresh is 7-day-capped), keeps the pill honest; the
        // per-tick young sampler still carries the last count.
        let replies = s.numComments ?? t.last_replies ?? 0;
        if (replyCountFor.has(t.id) && !throttled && !overReadBudget()) {
          try {
            // The stored permalink is ONE read; the bare fullname costs a second (info.json
            // for the post id). A share link or post URL is not a comment permalink, so only
            // use the URL when it has the /comments/<post>/<slug>/<comment> shape.
            const byUrl = /^https?:\/\/[^#]*\/comments\/[a-z0-9]+\/[^/]+\/[a-z0-9]+\/?(?:\?[^#]*)?$/i.test(t.your_url || ''); // same shape the reader accepts; anything else takes the fullname path
            const n = await redditBrowser.commentReplyCount(row.id, byUrl ? t.your_url! : t.your_ref!);
            if (n != null) replies = n;
          } catch (e) {
            if (is429(e)) {
              noteRateLimit();
              throttled = true; // keep the scores we already have; stop spending reads while throttled
            }
          }
        }
        tracking.addSample(t.id, s.score, replies);
        readsWork = true; // proof this account can read Reddit right now
      } else {
        missing.push(t.id);
      }
    }
    // `removed` is a latch: nothing ever clears it, and it permanently excludes the
    // reply from examples and timing. So only believe "gone" on evidence that reading
    // WORKS. thingStats returns null both for a genuinely deleted comment AND for a
    // read that succeeded but came back empty — which is exactly what a logged-out or
    // blocked session yields (HTTP 200, no data). Without this gate, one bad tick
    // permanently marked every tracked reply as deleted. (Hazard #5's shape: a blip
    // must never become a fact.) Another item succeeding proves reads work; failing
    // that, require the session gate to say so. Otherwise leave it and retry next tick.
    // NOT sessionState() here: that answer is cached for 5 minutes, so a session that
    // died inside the window would still read 'live' and authorise latching `removed`
    // on every item — the precise "one bad tick" outcome this gate exists to stop.
    // checkSession probes live: it THROWS on a failed read and returns null only when a
    // read genuinely succeeded with nobody logged in. A throw means we learned nothing.
    let confirmed = readsWork;
    if (missing.length && !confirmed) {
      confirmed = await redditBrowser
        .checkSession(row.id)
        .then((u) => !!u)
        .catch(() => false);
    }
    if (missing.length && confirmed) {
      for (const id of missing) tracking.markRemoved(id);
    } else if (missing.length) {
      bgActivity('tracked.refresh_unverified', { account: row.id, skipped: missing.length });
    }
  }
  return { sampled, deferred };
}

// Dense first-hour sampling: Reddit's first ~30-90 min decide whether a reply
// caught momentum, so sample young tracked items every tick (cheap page fetches).
export async function sampleYoung(accts: AccountRow[]): Promise<void> {
  for (const row of accts) {
    if (!redditBrowser.isConnected(row.id)) continue;
    if (rateLimited()) continue; // backing off after a 429
    const young = tracking.youngTracked(row.id).filter((t) => t.your_ref);
    if (!young.length) continue;
    try {
      // One batched read for the whole young set — it was one thingStats (two reads, one
      // of them a full thread walk) PER item, every tick, for ~11 samples per reply.
      const stats = await redditBrowser.thingStatsMany(row.id, young.map((t) => t.your_ref!));
      for (const t of young) {
        const s = stats.get(t.your_ref!);
        if (s) tracking.addSample(t.id, s.score, s.numComments ?? t.last_replies ?? 0);
        // Deliberately NO markRemoved here. This runs minutes after you post, where an
        // empty info.json is far more likely Reddit not having propagated the comment
        // yet than a deletion — and `removed` is a permanent latch nothing clears. The
        // 2h pass owns that call, and only on evidence that reads work.
      }
    } catch (e) {
      if (is429(e)) noteRateLimit();
      /* a thrown batch says nothing about the items — they'll be sampled next tick */
    }
  }
}

// Import-time side effects — binding the port, the 60s scheduler, the SSE heartbeat,
// the boot-resume — live behind start() (below) instead of running when this module
// is imported. That is what lets a test import the routes and the scan/detect/sample
// functions without a listening server or a running scheduler. The scheduler body is
// runTick(), exported so a test can drive exactly one tick.
let scheduler: NodeJS.Timeout | undefined;
let heartbeat: NodeJS.Timeout | undefined;
let server: ReturnType<typeof app.listen> | undefined;

export function runTick(): void {
  // Watchdog: a tick "running" far past the ceiling is wedged — force-clear so
  // automation resumes (any abandoned reads are already aborted by read timeouts).
  if (ticking && tickStartedAt && Date.now() - tickStartedAt > MAX_TICK_MS) {
    schedulerErrors++;
    bgActivity('scheduler.watchdog', { stalledMs: Date.now() - tickStartedAt });
    ticking = false;
    tickGen++; // invalidate the wedged tick so its late finally can't clear a new one
  }
  if (ticking) return;
  ticking = true;
  const myGen = ++tickGen;
  tickStartedAt = Date.now();
  lastTickAt = tickStartedAt;
  schedulerRuns++;
  void (async () => {
    try {
      const s = settings.all();
      if (s.paused) return;
      // Over the hourly read ceiling → skip ALL Reddit work this tick (the budget is still
      // one pool). The 429 breaker is checked inside each loop below.
      if (overReadBudget()) return;
      const now = Date.now();
      // Floor the intervals so a 0/negative/sub-minimum value (UI or direct PUT)
      // can never make a branch fire on every 60s tick and drain the quota.
      const scanMs = Math.max(5, s.autoScanMinutes) * 60_000;
      const monitorMs = Math.max(5, s.autoMonitorMinutes) * 60_000;
      const accts = db.prepare("SELECT * FROM accounts WHERE platform = 'reddit'").all() as unknown as AccountRow[];

      // Every tick: dense early-velocity sampling of freshly-tracked items.
      await sampleYoung(accts);

      // Karma / age refresh, ~6h per account.
      for (const row of accts) {
        if (!redditBrowser.isConnected(row.id) || rateLimited()) continue;
        const last = lastMetaRefresh.get(row.id) ?? 0;
        if (now - last < META_REFRESH_MS) continue;
        lastMetaRefresh.set(row.id, now);
        await refreshAccountMeta(row).catch((e) => {
          bgActivity('account.meta_error', { account: row.id, err: String((e as Error).message).slice(0, 200) });
          // accountMeta lets a 429 through on purpose (it used to swallow it): trip the
          // breaker and let the probe retry next tick instead of in ~6h.
          if (is429(e)) {
            noteRateLimit();
            lastMetaRefresh.delete(row.id);
          }
        });
      }

      // Baselines advance unless the pass was DEFERRED — i.e. something asked us to come
      // back (the rate-limit breaker). Advancing first meant a breaker window on the due tick
      // cost the whole next interval; advancing only when work happened was worse the other
      // way, since a pass with nothing to do (no tracked items, a logged-out account) never
      // advanced and then re-ran every 60s tick, maintenance() and all.
      if (now - lastSample >= 2 * 3600_000) {
        const { deferred } = await sampleTracked(accts);
        if (!deferred) lastSample = now;
        maintenance(); // prune growth tables, bound the WAL, refresh query plans
      }

      if (s.autoScan) {
        for (const row of accts) {
          if (!redditSubs(row).length) continue;
          // Anchored on the LAST scan rather than a precomputed deadline, and advanced only
          // once a scan actually runs: a gate skip below (breaker, a connect cooldown) then
          // costs one tick, not a whole interval, and a shortened autoScanMinutes applies now.
          const due = (lastScanAt.get(row.id) ?? bootAt) + scanMs;
          if (now < due) continue;
          if (rateLimited()) continue; // backing off after a 429
          if (!(await ensureConnected(row))) continue;
          lastScanAt.set(row.id, now);
          lastScan = now; // "any account scanned" — kept for the status readout
          // Activity-aware: on an hour judged dead, still take the cheap listing read so the
          // hour keeps being SAMPLED — skip only the Claude call. Skipping the whole scan froze
          // a suppressed hour at its first 1-2 samples forever (coverage could only ratchet
          // down); now a quiet hour can earn its way back. Same breaker plumbing as a scan: a
          // swallowed 429 here kept reading while throttled every interval.
          if (s.activityAwareScan && !tracking.isActiveHour(row.id)) {
            try {
              await sampleActivity(row);
              noteSuccess(row.id);
            } catch (e) {
              noteFailure(row.id);
              if (is429(e)) {
                noteRateLimit();
                lastScanAt.delete(row.id); // retry as soon as the breaker clears, not an interval later
              }
            }
            continue;
          }
          try {
            const r = await scanReddit(row, true);
            const queuedRefs: string[] = [];
            for (const item of r.ranked) {
              const id = queue.add(opportunityInput(row, item));
              if (id) queuedRefs.push(item.post.ref);
            }
            if (queuedRefs.length) tracking.markSeen(row.id, queuedRefs);
            noteSuccess(row.id);
            // Only when something landed: an unconditional emit rebuilt every open Inbox
            // (mid-keystroke) once per account per interval even when the scan found nothing.
            if (queuedRefs.length) emitQueue();
            bgActivity('scan.auto', { account: row.id, picks: r.ranked.length });
          } catch (e) {
            // The cooldown backs off failing READS. A Claude-side failure (quota window,
            // timeout, prose instead of JSON) says nothing about the session — and since
            // ensureConnected now honours the cooldown for connected accounts, counting it
            // paused monitor + posted-detection for up to 30 min per failure during an outage.
            if (!isClaudeError(e)) noteFailure(row.id);
            bgActivity('scan.error', { account: row.id, err: String((e as Error).message).slice(0, 200) });
            // A 429 trips the breaker. The scan did not happen, so it is due again once the
            // breaker clears rather than an interval later.
            if (is429(e)) {
              noteRateLimit();
              lastScanAt.delete(row.id);
            }
          }
          await sleep(2000 + Math.random() * 6000); // spread reads out instead of bursting
        }
      }

      if (s.autoMonitor && now - lastMonitor >= monitorMs) {
        let deferred = 0; // only the breaker asks us back; every other skip IS the pass running
        for (const row of accts) {
          if (rateLimited()) {
            deferred++;
            continue; // backing off after a 429
          }
          if (!(await ensureConnected(row))) continue;
          try {
            const n = await monitorAccount(row, 5);
            noteSuccess(row.id);
            if (n) {
              emitQueue();
              bgActivity('monitor.auto', { account: row.id, added: n });
            }
          } catch (e) {
            if (!isClaudeError(e)) noteFailure(row.id); // the cooldown backs off READS; a Claude-side failure says nothing about the session
            bgActivity('monitor.error', { account: row.id, err: String((e as Error).message).slice(0, 200) });
            if (is429(e)) {
              noteRateLimit();
              deferred++;
            }
          }
          await sleep(2000 + Math.random() * 6000);
        }
        if (!deferred) lastMonitor = now; // only a rate-limited pass earns an early retry
      }

      // Auto-detect what you actually posted (reply/post), so items track themselves
      // without a manual copy-link + Mark posted. Own-activity read; same cadence as monitor.
      if (s.autoDetectPosted && now - lastDetect >= monitorMs) {
        let deferred = 0;
        for (const row of accts) {
          if (rateLimited()) {
            deferred++;
            continue; // backing off after a 429
          }
          if (!(await ensureConnected(row))) continue;
          try {
            const r = await detectPosted(row);
            noteSuccess(row.id);
            if (r.changed) {
              emitQueue();
              bgActivity('detect.auto', { account: row.id, replies: r.replies, posts: r.posts });
            }
          } catch (e) {
            noteFailure(row.id);
            bgActivity('detect.error', { account: row.id, err: String((e as Error).message).slice(0, 200) });
            if (is429(e)) {
              noteRateLimit();
              deferred++;
            }
          }
          await sleep(2000 + Math.random() * 6000);
        }
        if (!deferred) lastDetect = now; // only a rate-limited pass earns an early retry
      }

    } catch (e) {
      schedulerErrors++;
      bgActivity('scheduler.error', { err: String((e as Error).message).slice(0, 200) });
    } finally {
      if (myGen === tickGen) ticking = false; // only if we're still the current tick
    }
  })();
}

/** Bind the port, start the 60s scheduler and the SSE heartbeat, and resume saved
 *  sessions. Called only from the entry-point guard at the bottom of this file — never
 *  at import — so importing this module (a test) has no side effects. */
export function start(): void {
  scheduler = setInterval(runTick, 60_000);
  scheduler.unref();
  // Keep SSE streams alive through idle proxies/browsers.
  heartbeat = setInterval(() => events.ping(), 25_000);
  heartbeat.unref();
  server = app.listen(config.port, config.host, () => {
    console.log(`\n  OpenPresence → http://localhost:${config.port}  (bound to ${config.host})`);
    console.log(`  Claude drafting: ${config.claude.mock ? 'MOCK (no subscription calls)' : `via "${config.claude.bin}"`}`);
    console.log(`  DB: ${config.dbPath}`);
    if (!config.claude.mock && process.env.ANTHROPIC_API_KEY) {
      console.warn(
        '\n  ⚠ ANTHROPIC_API_KEY is set. Claude Code may bill drafting to the METERED API\n' +
          '    instead of your subscription — which is the whole premise of this tool.\n' +
          '    Unset it in this shell if you want subscription-only drafting.',
      );
    }
    console.log('');
    // Reliability: relaunch logged-in browser sessions that were live before a
    // restart (cookies persist on disk), so automation isn't silently disabled.
    void resumeSessionsOnBoot();
  });
}

// --- System lifecycle (shutdown / restart) ----------------------------------
// Stop the scheduler, close any live Reddit browser sessions and the HTTP
// server, then close the DB — so the process can exit cleanly (or be relaunched).
async function gracefulStop(): Promise<void> {
  if (scheduler) clearInterval(scheduler);
  if (heartbeat) clearInterval(heartbeat);
  events.closeAllStreams(); // release open SSE connections so server.close() can finish
  const cleanup = (async () => {
    try {
      await redditBrowser.closeAll();
    } catch {
      /* best-effort */
    }
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    try {
      maintenance(); // checkpoint the WAL + optimize before closing
      db.close();
    } catch {
      /* already closed */
    }
  })();
  // Never let a stalled browser/socket keep the process alive: bound the graceful
  // path so the caller's process.exit() always fires (it then force-closes
  // whatever didn't finish cleanly).
  const bound = new Promise<void>((resolve) => setTimeout(resolve, 4000).unref());
  await Promise.race([cleanup, bound]);
}

// Relaunch the app after a graceful stop. Under `npm run dev` (tsx watch) we let
// the file-watcher restart us by bumping this file's mtime — that avoids a second
// instance racing the watcher's own child for the port. Otherwise we re-exec the
// same launch command detached so it outlives this process.
function relaunch(): void {
  const event = process.env.npm_lifecycle_event;
  if (event === 'dev') {
    const now = new Date();
    try {
      utimesSync(fileURLToPath(import.meta.url), now, now);
    } catch {
      /* watcher will pick up on the next change */
    }
    return;
  }
  // npm branch: re-run the same npm script (a .cmd shim on Windows needs a shell).
  // The script name is our own npm_lifecycle_event; validate it and pass the command
  // as a single string (not args+shell, which is DEP0190). Fallback branch: re-exec
  // node with the current argv and NO shell, so paths with spaces (e.g. "Multi
  // Browser") survive as discrete args instead of being re-split by the shell.
  const safeEvent = event && /^[a-z0-9:_-]+$/i.test(event) ? event : '';
  const child = safeEvent
    ? spawn('npm run ' + safeEvent, { detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env, shell: true })
    : spawn(process.execPath, process.argv.slice(1), { detached: true, stdio: 'ignore', cwd: process.cwd(), env: process.env, shell: false });
  child.unref();
}

// Fully exit the launch command. When launched via an npm script (`npm run dev`
// or `npm start`), THIS process is a child that a `tsx watch` supervisor and the
// npm shell wrapper are blocking on — so process.exit() alone leaves those parents
// running and the terminal never returns to the prompt. Killing the parent process
// tree tears the whole chain down so `npm ...` returns cleanly. Not launched via
// npm → a plain exit is enough.
function terminate(): never {
  const viaNpm = !!process.env.npm_lifecycle_event;
  if (viaNpm && process.ppid) {
    try {
      if (process.platform === 'win32') {
        // /T also kills descendants (including us); synchronous so it lands.
        spawnSync('taskkill', ['/pid', String(process.ppid), '/T', '/F'], { windowsHide: true });
      } else {
        process.kill(process.ppid, 'SIGTERM');
      }
    } catch {
      /* fall through to a plain exit */
    }
  }
  process.exit(0);
}

// pm2 supervises the process and sets `pm_id` (inherited by child interpreters).
// Its default autorestart brings a plain exit right back — which is exactly why the
// Shutdown button seemed not to work under pm2. So under pm2 we drive pm2 itself:
// Shutdown asks pm2 to STOP (stays down); Restart just exits cleanly and lets pm2's
// autorestart bring us back (no rogue re-exec racing pm2 for the port).
const underPm2 = (): boolean => process.env.pm_id !== undefined;
function pm2Stop(): void {
  const id = process.env.pm_id;
  const name = process.env.name;
  // Prefer the numeric pm_id; fall back to the app name. Validate both (they feed a
  // shell on Windows, where pm2 is a .cmd) so nothing but pm2's own values are used.
  const target = id && /^\d+$/.test(id) ? id : name && /^[A-Za-z0-9._-]+$/.test(name) ? name : null;
  if (!target) return;
  try {
    // shell:true resolves the pm2.cmd shim on Windows; detached+unref so pm2 can
    // outlive us and mark us stopped even as it kills this process. `target` is a
    // validated numeric id / name, so passing the command as a single string
    // (rather than args+shell, which is DEP0190) is safe.
    spawn('pm2 stop ' + target, { detached: true, stdio: 'ignore', shell: true }).unref();
  } catch {
    /* pm2 not reachable — the fallback exit below still stops THIS instance */
  }
}

app.post('/api/system/shutdown', h(async (_req, res) => {
  // Report how we were actually launched so the client can tell the user the RIGHT
  // way to start it again (it used to always say "npm run dev").
  const launched = underPm2() ? 'pm2' : watchMode() ? 'dev' : process.env.npm_lifecycle_event ? 'npm' : 'direct';
  logActivity('system.shutdown', { detail: { mode: launched } });
  res.json({ ok: true, mode: launched });
  // Flush the response, then stop everything and fully exit the launch command.
  setTimeout(
    () =>
      void gracefulStop().finally(() => {
        if (underPm2()) {
          pm2Stop(); // tell pm2 to keep us down (else its autorestart revives a plain exit)
          // Stay alive until pm2 reaps us — do NOT unref, or the event loop drains,
          // node exits on its own, and pm2 counts that as a crash and restarts once
          // before `pm2 stop` lands (a brief flicker that would respawn browsers).
          setTimeout(() => process.exit(0), 8000);
        } else {
          terminate();
        }
      }),
    250,
  );
}));

app.post('/api/system/restart', h(async (_req, res) => {
  const mode = underPm2() ? 'pm2' : process.env.npm_lifecycle_event === 'dev' ? 'watch' : 'reexec';
  logActivity('system.restart', { detail: { mode } });
  res.json({ ok: true, mode });
  setTimeout(() => {
    if (mode === 'pm2') {
      // pm2's default autorestart brings us straight back on a clean exit.
      void gracefulStop().finally(() => process.exit(0));
    } else if (mode === 'watch') {
      // The watcher kills + restarts this process; just trigger it.
      relaunch();
    } else {
      void gracefulStop().finally(() => {
        relaunch();
        process.exit(0);
      });
    }
  }, 250);
}));

// True under `npm run dev` (the tsx file-watcher supervises the process).
const watchMode = (): boolean => process.env.npm_lifecycle_event === 'dev';

// --- Background (pm2) + run-at-startup ---------------------------------------
// Promote a foreground run to a pm2-supervised background one, and register an
// UNELEVATED at-login startup entry — both from Settings. Windows uses a hidden
// .vbs in the Startup folder (no admin, and NOT a session-0 service — connecting a
// Reddit account opens a real browser window that needs the interactive desktop);
// macOS a LaunchAgent; Linux an XDG autostart entry. All launch the same supervised
// `pm2 start ecosystem.config.cjs`.
const APP_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BG_ALIVE = join(tmpdir(), 'openpresence-tobg-alive');

function pm2Available(): boolean {
  try {
    // Single-string + shell resolves pm2's .cmd shim on Windows and avoids DEP0190.
    return spawnSync('pm2 -v', { shell: true, stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

// Bounded async command runner — never spawnSync for anything slow, or the whole
// server blocks for the duration.
function runCmd(cmd: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, { shell: true, stdio: 'ignore', windowsHide: true });
    const t = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      resolve(false);
    }, timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(t);
      resolve(code === 0);
    });
    child.on('error', () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}

function winStartupVbs(): string {
  return join(process.env.APPDATA || tmpdir(), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'OpenPresence.vbs');
}
function macAgentPlist(): string {
  return join(process.env.HOME || tmpdir(), 'Library', 'LaunchAgents', 'com.openpresence.plist');
}
function linuxAutostart(): string {
  return join(process.env.HOME || tmpdir(), '.config', 'autostart', 'openpresence.desktop');
}

function startupStatus(): { supported: boolean; enabled: boolean; method: string } {
  if (process.platform === 'win32') return { supported: true, enabled: existsSync(winStartupVbs()), method: 'Startup folder (at logon)' };
  if (process.platform === 'darwin') return { supported: true, enabled: existsSync(macAgentPlist()), method: 'LaunchAgent (at login)' };
  if (process.platform === 'linux') return { supported: true, enabled: existsSync(linuxAutostart()), method: 'autostart (at login)' };
  return { supported: false, enabled: false, method: '' };
}

function setStartup(enable: boolean): void {
  // Bake the app's configured port/host into the launcher so the at-logon instance
  // (a fresh shell with no session env vars) binds the SAME port the app runs on now,
  // not the 4177 default. Sanitize host (it reaches a shell).
  const cfgPort = config.port;
  const cfgHost = String(config.host).replace(/[^A-Za-z0-9.:[\]-]/g, '') || '127.0.0.1';
  if (process.platform === 'win32') {
    const f = winStartupVbs();
    if (enable) {
      // A hidden launcher (window style 0) runs pm2 at logon with no console flash.
      const vbs = 'Set s = CreateObject("WScript.Shell")\r\n' + `s.CurrentDirectory = "${APP_ROOT.replace(/"/g, '')}"\r\n` + `s.Run "cmd /c set PORT=${cfgPort}&&set HOST=${cfgHost}&&pm2 start ecosystem.config.cjs", 0, False\r\n`;
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, vbs);
    } else {
      try {
        rmSync(f, { force: true });
      } catch {
        /* already gone */
      }
    }
    return;
  }
  if (process.platform === 'darwin') {
    const f = macAgentPlist();
    if (enable) {
      const plist =
        '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>com.openpresence</string>\n<key>ProgramArguments</key><array><string>/bin/sh</string><string>-lc</string>' +
        `<string>cd "${APP_ROOT}" &amp;&amp; PORT=${cfgPort} HOST=${cfgHost} pm2 start ecosystem.config.cjs</string></array>\n<key>RunAtLoad</key><true/>\n</dict></plist>\n`;
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, plist);
      spawnSync('launchctl', ['load', '-w', f], { windowsHide: true });
    } else {
      spawnSync('launchctl', ['unload', '-w', f], { windowsHide: true });
      try {
        rmSync(f, { force: true });
      } catch {
        /* already gone */
      }
    }
    return;
  }
  if (process.platform === 'linux') {
    const f = linuxAutostart();
    if (enable) {
      const desktop = `[Desktop Entry]\nType=Application\nName=OpenPresence\nExec=/bin/sh -lc 'cd "${APP_ROOT}" && PORT=${cfgPort} HOST=${cfgHost} pm2 start ecosystem.config.cjs'\nX-GNOME-Autostart-enabled=true\n`;
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, desktop);
    } else {
      try {
        rmSync(f, { force: true });
      } catch {
        /* already gone */
      }
    }
    return;
  }
  throw new Error('Run-at-startup is not supported on this platform.');
}

// Detached hand-off: spawn to-background.mjs (waits for our port to free, then
// pm2-starts us) and CONFIRM it's alive before letting the caller exit, so a launch
// failure can't take the app down with nothing to bring it back.
async function spawnBackgroundHandoff(): Promise<boolean> {
  const helper = join(APP_ROOT, 'scripts', 'to-background.mjs');
  const payloadFile = join(tmpdir(), 'openpresence-tobg.json');
  try {
    rmSync(BG_ALIVE, { force: true });
  } catch {
    /* first run */
  }
  writeFileSync(payloadFile, JSON.stringify({ appDir: APP_ROOT, port: config.port, aliveFile: BG_ALIVE }));
  if (process.platform === 'win32') {
    // `start` reparents the helper out of our tree; verbatim args are REQUIRED or
    // Node mangles the embedded quotes and the helper never runs.
    const q = (s: string) => '"' + s.replace(/"/g, '') + '"';
    spawn('cmd', ['/c', `start "" /b ${q(process.execPath)} ${q(helper)} ${q(payloadFile)}`], { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true }).unref();
  } else {
    spawn(process.execPath, [helper, payloadFile], { detached: true, stdio: 'ignore' }).unref();
  }
  for (let i = 0; i < 25 && !existsSync(BG_ALIVE); i++) await new Promise((r) => setTimeout(r, 200));
  return existsSync(BG_ALIVE);
}

app.get('/api/system/lifecycle', h(async (_req, res) => {
  res.json({
    platform: process.platform,
    mode: underPm2() ? 'pm2' : process.env.npm_lifecycle_event ? 'npm' : 'direct',
    watchMode: watchMode(),
    underPm2: underPm2(),
    pm2Available: pm2Available(),
    canMoveToBackground: !underPm2() && !watchMode() && pm2Available(),
    startup: startupStatus(),
  });
}));

app.post('/api/system/background', h(async (_req, res) => {
  if (underPm2()) throw new Error('Already running in the background (pm2).');
  if (watchMode()) throw new Error('Not available under "npm run dev" — the file-watcher fights pm2 for the port. Run with "npm start", then move to the background.');
  if (!pm2Available()) throw new Error('Install pm2 first, then try again:  npm install -g pm2');
  const alive = await spawnBackgroundHandoff();
  if (!alive) throw new Error('The background hand-off did not start — still running in the foreground.');
  logActivity('system.background', {});
  res.json({ ok: true });
  // Clean exit ONLY — never terminate(); a tree-kill would take out the detached
  // hand-off.
  setTimeout(() => void gracefulStop().finally(() => process.exit(0)), 400);
}));

app.post('/api/system/startup', h(async (req, res) => {
  const { enable } = req.body as { enable?: boolean };
  if (!startupStatus().supported) throw new Error('Run-at-startup is not supported on this platform.');
  if (!pm2Available()) throw new Error('Install pm2 first (it launches the app at login):  npm install -g pm2');
  setStartup(!!enable);
  logActivity('system.startup', { detail: { enable: !!enable } });
  res.json({ ok: true, startup: startupStatus() });
}));

// Install pm2 on demand, so an install that predates the installer's pm2 step (or
// where it failed) can enable background mode without dropping to a terminal.
app.post('/api/system/install-pm2', h(async (_req, res) => {
  if (pm2Available()) {
    res.json({ ok: true, pm2Available: true, alreadyInstalled: true });
    return;
  }
  await runCmd('npm install -g pm2', 180_000);
  const now = pm2Available();
  logActivity('system.install_pm2', { detail: { ok: now } });
  if (!now) throw new Error('Could not install pm2 automatically. Install it yourself, then reload:  npm install -g pm2' + (process.platform === 'win32' ? '' : '   (a global install may need sudo)'));
  res.json({ ok: true, pm2Available: true });
}));

// Final error handler: anything that escapes a route (or a sync throw in
// middleware) lands here with a clean JSON body instead of a stack trace. zod
// validation failures map to 400 (client error); everything else to 500.
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) return;
  const isZod = !!err && typeof err === 'object' && (err as { name?: string }).name === 'ZodError';
  const message = err instanceof Error ? err.message : String(err);
  res.status(isZod ? 400 : 500).json({ error: message });
});

// Entry-point guard. The server starts by DEFAULT — `npm start` and pm2 just run this
// file — and only a test opts out, by setting OPENPRESENCE_NO_LISTEN before importing
// (test/env.setup.ts does). Inverted on purpose: an argv / import.meta comparison that
// misfired under tsx or on Windows would leave the app silently not booting; this way
// the worst case is a test that listened, not an install that didn't. Only an explicit 1/true opts out: dotenv
// loads .env before this line, so a copied `OPENPRESENCE_NO_LISTEN=0` / `=false` must
// not read as "set" and leave pm2 restart-looping a server that never listens — and
// when we do skip, say so, or the log shows a clean exit with no listener.
const noListen = /^(1|true|yes)$/i.test(process.env.OPENPRESENCE_NO_LISTEN ?? '');
if (noListen) console.error('OPENPRESENCE_NO_LISTEN is set — imported without starting the server');
else start();
