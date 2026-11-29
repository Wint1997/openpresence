import './env.setup.js'; // MUST be first — sets DB_PATH/MOCK before modules evaluate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, type AccountRow } from '../src/db.js';
import * as tracking from '../src/tracking.js';
import { similarity } from '../src/guards.js';

function seedAccount(id: string): AccountRow {
  db.prepare("INSERT INTO accounts (id, platform, handle, persona, status, created_at) VALUES (?, 'reddit', 'u/t', '', 'connected', ?)").run(id, new Date().toISOString());
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as unknown as AccountRow;
}

let seq = 0;
const agoIso = (min: number) => new Date(Date.now() - min * 60000).toISOString();

/** Raw tracked row with a controllable posted_at — recordTracked always stamps "now". */
function insertTracked(
  accountId: string,
  f: { subreddit?: string | null; yourRef?: string | null; postedAt?: string; lastChecked?: string | null; text?: string | null; removed?: number; lastScore?: number },
): string {
  const id = `trk_t_${++seq}`;
  db.prepare(
    "INSERT INTO tracked (id, account_id, platform, subreddit, your_ref, posted_text, posted_at, last_checked, removed, last_score) VALUES (?, ?, 'reddit', ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, accountId, f.subreddit ?? null, f.yourRef ?? null, f.text ?? null, f.postedAt ?? new Date().toISOString(), f.lastChecked ?? null, f.removed ?? 0, f.lastScore ?? 0);
  return id;
}

function insertQueue(accountId: string, subreddit: string, status: string, o: { kind?: string; targetRef?: string; createdAt?: string } = {}): string {
  const id = `q_t_${++seq}`;
  db.prepare("INSERT INTO queue (id, account_id, platform, kind, subreddit, target_ref, status, created_at) VALUES (?, ?, 'reddit', ?, ?, ?, ?, ?)").run(
    id,
    accountId,
    o.kind ?? 'opportunity',
    subreddit,
    o.targetRef ?? `t3_q${seq}`,
    status,
    o.createdAt ?? new Date().toISOString(),
  );
  return id;
}

/** A draft→final pair with a controlled edit_ratio (recordTracked computes its own). */
function insertPair(accountId: string, subreddit: string, draft: string, posted: string, ratio: number, postedAt = new Date().toISOString()): string {
  const id = `trk_p_${++seq}`;
  db.prepare(
    "INSERT INTO tracked (id, account_id, platform, subreddit, your_ref, draft_text, posted_text, edit_ratio, removed, posted_at) VALUES (?, ?, 'reddit', ?, 't1_p', ?, ?, ?, 0, ?)",
  ).run(id, accountId, subreddit, draft, posted, ratio, postedAt);
  return id;
}

const emptyYield = (over: Partial<tracking.SubYield> = {}): tracking.SubYield => ({
  picks: 0,
  done: 0,
  dismissed: 0,
  expired: 0,
  pending: 0,
  decided: 0,
  tracked: 0,
  removed: 0,
  acceptRate: null,
  removedPct: null,
  ...over,
});

// --- #21 per-sub yield --------------------------------------------------------

test('tracking.subYield: per-sub outcomes from Inbox decisions + mod removals, N-gated, never scores', () => {
  const a = seedAccount('acc_yield');
  // Sub over both N floors: 12 decided picks (+2 expired and 1 still 'new', which are
  // reported but are not decisions — see the next tests).
  for (let i = 0; i < 8; i++) insertQueue(a.id, 'GamingPC', 'done');
  for (let i = 0; i < 4; i++) insertQueue(a.id, 'GamingPC', 'dismissed');
  for (let i = 0; i < 2; i++) insertQueue(a.id, 'GamingPC', 'expired');
  insertQueue(a.id, 'GamingPC', 'new');
  // 6 tracked, 2 removed — one of them tracked by hand with a different casing.
  for (let i = 0; i < 4; i++) insertTracked(a.id, { subreddit: 'GamingPC', text: `reply ${i}` });
  insertTracked(a.id, { subreddit: 'GamingPC', text: 'gone', removed: 1 });
  insertTracked(a.id, { subreddit: 'gamingpc', text: 'gone too', removed: 1 });
  // Sub under both floors.
  insertQueue(a.id, 'tinysub', 'done');
  insertQueue(a.id, 'tinysub', 'done');
  insertQueue(a.id, 'tinysub', 'dismissed');
  insertTracked(a.id, { subreddit: 'tinysub', text: 'x' });
  insertTracked(a.id, { subreddit: 'tinysub', text: 'y', removed: 1 });
  // Another account in the same sub must not leak in.
  const b = seedAccount('acc_yield_other');
  for (let i = 0; i < 20; i++) insertQueue(b.id, 'GamingPC', 'dismissed');

  const y = tracking.subYield(a.id);
  assert.deepEqual(Object.keys(y).sort(), ['GamingPC', 'tinysub'], 'case-variant tracked row merges into the scanner casing');
  assert.deepEqual(y['GamingPC'], {
    picks: 15,
    done: 8,
    dismissed: 4,
    expired: 2,
    pending: 1,
    decided: 12,
    tracked: 6,
    removed: 2,
    acceptRate: 8 / 12,
    removedPct: 2 / 6,
  });
  assert.deepEqual(y['tinysub'], emptyYield({ picks: 3, done: 2, dismissed: 1, decided: 3, tracked: 2, removed: 1 }));

  const yb = tracking.subYield(b.id);
  assert.equal(yb['GamingPC']?.picks, 20);
  assert.equal(yb['GamingPC']?.done, 0);
  assert.equal(yb['GamingPC']?.decided, 20);
  assert.equal(yb['GamingPC']?.acceptRate, 0);
  assert.equal(yb['GamingPC']?.tracked, 0);
  assert.equal(yb['tinysub'], undefined);

  // The one rule this signal exists to honour: upvotes must not move it.
  db.prepare('UPDATE tracked SET last_score = 999 WHERE account_id = ?').run(a.id);
  assert.deepEqual(tracking.subYield(a.id), y, 'last_score changes nothing');
});

test('tracking.subYield: an account with nothing decided yields an empty map (no zero-division, no null keys)', () => {
  const a = seedAccount('acc_yield_empty');
  insertQueue(a.id, 'somewhere', 'new');
  insertTracked(a.id, { subreddit: null, text: 'no sub on record' });
  const y = tracking.subYield(a.id);
  assert.deepEqual(y['somewhere'], emptyYield({ picks: 1, pending: 1 }));
  assert.equal(Object.keys(y).length, 1, 'a NULL subreddit is not a bucket');
});

// Only a HUMAN decision about a RADAR pick votes. Each of these was a way acceptRate
// got demoted by something that was not that.

test('tracking.subYield: a monitor reply-draft (kind=reply) is not a radar pick and does not move acceptRate', () => {
  const a = seedAccount('acc_yield_kind');
  for (let i = 0; i < 12; i++) insertQueue(a.id, 'HomeSub', 'done');
  // Twelve dismissed answers-to-people-in-your-thread, same sub. Counted, this reads as 50%.
  for (let i = 0; i < 12; i++) insertQueue(a.id, 'HomeSub', 'dismissed', { kind: 'reply' });
  insertQueue(a.id, 'HomeSub', 'new', { kind: 'reply' });
  const y = tracking.subYield(a.id)['HomeSub']!;
  assert.equal(y.acceptRate, 1, 'reply-kind rows must not vote');
  assert.deepEqual(y, emptyYield({ picks: 12, done: 12, decided: 12, acceptRate: 1 }), 'reply-kind rows are not picks at all');
});

test('tracking.subYield: expiry is the clock, not the human — 12 expired + 0 done leaves acceptRate null', () => {
  const a = seedAccount('acc_yield_expired');
  for (let i = 0; i < 12; i++) insertQueue(a.id, 'SlowSub', 'expired');
  assert.deepEqual(tracking.subYield(a.id)['SlowSub'], emptyYield({ picks: 12, expired: 12 }), 'expired is reported, but decided stays 0 and the rate stays null');
  // Once there ARE decisions, the expiries still don't dilute them: 12/12, not 12/24.
  for (let i = 0; i < 12; i++) insertQueue(a.id, 'SlowSub', 'done');
  const y = tracking.subYield(a.id)['SlowSub']!;
  assert.equal(y.decided, 12);
  assert.equal(y.acceptRate, 1);
  assert.equal(y.expired, 12);
});

test('tracking.subYield: dismissing the second account\'s copy of a thread the first account already posted in is not a rejection of the sub', () => {
  const first = seedAccount('acc_yield_x1');
  const second = seedAccount('acc_yield_x2');
  // Both accounts got the same 12 threads; the first posted in all of them, the human
  // dismissed the second's copies. That says "already covered", not "bad sub".
  for (let i = 0; i < 12; i++) {
    insertQueue(first.id, 'SharedSub', 'done', { targetRef: `t3_shared${i}` });
    insertQueue(second.id, 'SharedSub', 'dismissed', { targetRef: `t3_shared${i}` });
  }
  // A genuine rejection: nobody else posted there.
  insertQueue(second.id, 'SharedSub', 'dismissed', { targetRef: 't3_only_second' });
  // The first account merely DISMISSED this one too — the second's dismissal is its own.
  insertQueue(first.id, 'SharedSub', 'dismissed', { targetRef: 't3_both_dismissed' });
  insertQueue(second.id, 'SharedSub', 'dismissed', { targetRef: 't3_both_dismissed' });
  const y = tracking.subYield(second.id)['SharedSub']!;
  assert.equal(y.dismissed, 2, 'only the two dismissals no other account turned into a post');
  assert.equal(y.picks, 2, 'the cross-account dups are not counted anywhere');
  assert.equal(y.acceptRate, null, '2 decisions is under the floor — the 12 dups must not push it to 0');
  // The first account's own view is untouched by the second's dismissals.
  const yf = tracking.subYield(first.id)['SharedSub']!;
  assert.equal(yf.done, 12);
  assert.equal(yf.dismissed, 1);
  assert.equal(yf.acceptRate, 12 / 13);
});

test('tracking.subYield: a rejection ages out of the window at 30 days, so a demoted sub can come back', () => {
  const a = seedAccount('acc_yield_window');
  const daysAgo = (d: number) => new Date(Date.now() - d * 864e5).toISOString();
  for (let i = 0; i < 12; i++) insertQueue(a.id, 'ComebackSub', 'dismissed', { createdAt: daysAgo(31) });
  assert.equal(tracking.subYield(a.id)['ComebackSub'], undefined, 'nothing inside the window → no bucket at all');
  for (let i = 0; i < 12; i++) insertQueue(a.id, 'ComebackSub', 'done', { createdAt: daysAgo(29) });
  const y = tracking.subYield(a.id)['ComebackSub']!;
  assert.deepEqual(y, emptyYield({ picks: 12, done: 12, decided: 12, acceptRate: 1 }), 'the month-old rejections are gone; the rate is 12/12, not 12/24');
});

// --- editPairs: per-sub first, topped up cross-sub; a replacement is not a rewrite ----

test('tracking.editPairs: the sub\'s own pairs lead, then cross-sub fills to n with no repeats', () => {
  const a = seedAccount('acc_pairs_topup');
  // Every final clears the 60-char exemplar floor (the next test owns that edge); what
  // this test is about is the ORDER: own sub first, then edit_ratio. Drafts stay short —
  // the floor reads posted_text alone, and this pins that the draft's length is not in it.
  const HOME = 'home final: one two three four, and enough words after that to clear the floor';
  const AWAY9 = 'away final nine: one two three, and enough words after that to clear the floor';
  const AWAY8 = 'away final eight: one two three, and enough words after that to clear the floor';
  for (const f of [HOME, AWAY9, AWAY8]) assert.ok(f.length >= 60, `fixture must clear the floor: ${f.length}`);
  insertPair(a.id, 'home', 'home draft one two three four', HOME, 0.5);
  insertPair(a.id, 'away', 'away draft nine one two three', AWAY9, 0.9);
  insertPair(a.id, 'away', 'away draft eight one two three', AWAY8, 0.8);
  // Own sub first even though its ratio is the lowest; the top cross-sub pair fills the gap.
  assert.deepEqual(tracking.editPairs(a.id, 'home', 2).map((p) => p.final), [HOME, AWAY9]);
  // A sub with no pairs of its own — the reply path's case — is no longer empty-handed.
  assert.deepEqual(tracking.editPairs(a.id, 'nowhere', 2).map((p) => p.final), [AWAY9, AWAY8]);
  // Topping up must not re-serve a row the per-sub pass already took.
  assert.deepEqual(tracking.editPairs(a.id, 'away', 3).map((p) => p.final), [AWAY9, AWAY8, HOME]);
  // No sub claimed → the account's best, as before.
  assert.deepEqual(tracking.editPairs(a.id, null, 2).map((p) => p.final), [AWAY9, AWAY8]);
  for (const p of tracking.editPairs(a.id, 'home', 3)) assert.deepEqual(Object.keys(p).sort(), ['draft', 'final'], 'the return shape is unchanged');
});

test('tracking.editPairs: a one-liner replacement is not an exemplar, however high its edit_ratio', () => {
  const a = seedAccount('acc_pairs_short');
  const draft = 'Honestly the 4070 is fine at 1440p. Cap your frames, turn off the overlay, and stop reading benchmark threads for a week.';
  insertPair(a.id, 's', draft, 'this, thanks', 0.96);
  insertPair(a.id, 's', draft, 'cap your frames and quit the benchmark threads. 4070 is fine at 1440p, been on one for a year.', 0.6);
  const got = tracking.editPairs(a.id, 's', 2);
  assert.equal(got.length, 1, 'the replacement is filtered out, not merely out-ranked');
  assert.match(got[0]!.final, /been on one for a year/, 'the real rewrite is the exemplar');
  // The bar is an ABSOLUTE 25 characters of posted text, not a fraction of the draft —
  // pinned at the exact edge so the /learning route's inline copy of the predicate has one
  // number to match. 25 in, 24 out; the draft's length is not in the formula. It has to sit
  // this low: replies in some subs ARE one short sentence, and a fraction-of-the-draft bar
  // (or a 60-char one) threw away every short-but-real rewrite of a short draft.
  const at25 = '4070 is fine. cap frames.';
  const at24 = '4070 is fine. cap frames';
  assert.equal(at25.length, 25);
  assert.equal(at24.length, 24);
  insertPair(a.id, 's', draft, at25, 0.8);
  insertPair(a.id, 's', draft, '   ' + at24 + '   ', 0.82); // padding is not length: trim() decides
  assert.deepEqual(
    tracking.editPairs(a.id, 's', 4).map((p) => p.final.trim().length),
    [25, 94],
    'edit_ratio orders them, and the padded 24-char one is gone — whitespace never buys a row past the floor',
  );
});

test('tracking.editPairs: cutting a 450-char draft to one real 150-char sentence is the exemplar the Shorter button exists for', () => {
  const a = seedAccount('acc_pairs_shortened');
  // 458 → 151 chars: the human kept a third of the draft. A floor set as a fraction of
  // the draft (the old 0.4 × length(draft_text)) dropped exactly this — an account whose
  // heavy edits are all shortenings lost its best learning signal entirely.
  const draft =
    'Honestly the 4070 is fine at 1440p and I think people get far too wound up about benchmark numbers that never translate into anything you would notice in a real session. ' +
    'Cap your frames at something the monitor can actually show, turn off the overlay so you stop staring at a counter instead of the game, and give it a week before you decide anything. ' +
    'If it still bothers you after that then sure, look at a 4070 Ti or a 7800 XT, but I would bet it will not.';
  const final = 'cap your frames, kill the overlay, stop reading benchmark threads for a week. 4070 is fine at 1440p, been on one for a year and never once wanted more.';
  assert.ok(
    draft.length >= 450 && final.length <= 155 && final.length / draft.length < 0.4,
    `fixture must be a sub-40% shortening (${final.length}/${draft.length})`,
  );
  insertPair(a.id, 'buildapc', draft, final, 0.7);
  // A high-ratio one-liner in ANOTHER sub: the cross-sub top-up pass applies the same floor.
  insertPair(a.id, 'elsewhere', draft, 'this, thanks', 0.96);
  // Per-sub pass.
  assert.deepEqual(tracking.editPairs(a.id, 'buildapc', 2).map((p) => p.final), [final]);
  // Cross-sub top-up pass — the reply path asking for a sub with no pairs of its own.
  assert.deepEqual(tracking.editPairs(a.id, 'nowhere', 2).map((p) => p.final), [final]);
  assert.deepEqual(tracking.editPairs(a.id, null, 2).map((p) => p.final), [final]);
});

// --- recordTracked: the caller can say WHEN it was posted ---------------------

test('tracking.recordTracked: postedAt stamps posted_at when supplied; absent or unparseable means now', () => {
  const a = seedAccount('acc_posted_at');
  const threeHoursAgo = agoIso(180);
  const before = Date.now();
  const real = tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_a', yourRef: 't1_m1', postedText: 'x', postedAt: threeHoursAgo });
  const dflt = tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_b', yourRef: 't1_m2', postedText: 'y' });
  const junk = tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_c', yourRef: 't1_m3', postedText: 'z', postedAt: 'not a date' });
  const at = (id: string) => (db.prepare('SELECT posted_at FROM tracked WHERE id = ?').get(id) as { posted_at: string }).posted_at;
  assert.equal(at(real), threeHoursAgo);
  for (const id of [dflt, junk]) {
    const t = Date.parse(at(id));
    assert.ok(t >= before && t <= Date.now() + 1000, `${id} is stamped now`);
  }
  // The pacing pill reads MAX(posted_at): a detect that runs late must not make an
  // hours-old reply look like it went up this second.
  const newest = (db.prepare('SELECT MAX(posted_at) AS m FROM tracked WHERE account_id = ?').get(a.id) as { m: string }).m;
  assert.notEqual(newest, threeHoursAgo);
});

// --- isAppWritten: same verdicts via the batched matcher, with the length prefilter ---

test('tracking.appWrittenMatcher: one read per account, identical verdicts to isAppWritten', () => {
  const a = seedAccount('acc_appw_matcher');
  const draft = 'You should really check the thermal paste first, cheap fix and it solves most of these.';
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_d', yourRef: 't1_q', draftText: draft, postedText: draft });
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_e', yourRef: 't1_r', draftText: 'Try reseating the RAM before anything else, it is free and takes a minute.', postedText: 'ram. reseat it.' });
  const bodies = [
    draft, // untouched paste → ours
    'You should really check the thermal paste first — cheap fix, solves most of these.', // near-verbatim → ours
    'ram. reseat it.', // the human's rewrite → theirs
    'Anyone else think the new season is worse than the last one?', // unrelated → theirs
    // The draft verbatim inside three times as much other text: shares every bigram of
    // the draft, but Dice cannot reach 0.8 at that length ratio — the prefilter skips it
    // and the verdict is the same one the full walk gives.
    draft + ' ' + 'Also my landlord is being weird about the deposit again and the bus was late, unrelated but I needed to say it somewhere honestly.'.repeat(2),
    '',
    '   !!! ',
  ];
  const isOurs = tracking.appWrittenMatcher(a.id);
  assert.deepEqual(
    bodies.map((b) => isOurs(b)),
    [true, true, false, false, false, false, false],
  );
  assert.deepEqual(
    bodies.map((b) => tracking.isAppWritten(a.id, b)),
    bodies.map((b) => isOurs(b)),
    'the single-body form is the matcher, not a second implementation',
  );
  // Rows written AFTER the matcher was built are not seen by it — it is a snapshot for
  // one corpus pass, by design.
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_f', yourRef: 't1_s', draftText: 'A brand new draft about monitors.', postedText: 'A brand new draft about monitors.' });
  assert.equal(isOurs('A brand new draft about monitors.'), false);
  assert.equal(tracking.appWrittenMatcher(a.id)('A brand new draft about monitors.'), true);
});

test('tracking.appWrittenMatcher: the length prefilter never skips a pair the bigram walk would have matched', () => {
  // Dice = 2·overlap/(|A|+|B|) with overlap ≤ min(|A|,|B|), so the skip bound
  // 2·min/(|A|+|B|) < 0.8 is exact, not a heuristic. Check it holds over real strings
  // of every length pairing, including the degenerate single-char ones. (Empty strings
  // are outside the matcher's domain — both sides are gated non-empty — and `similarity`
  // short-circuits '' === '' to 1, so they are deliberately not in the corpus.)
  const corpus = [
    'x',
    'xx',
    'ok',
    'fine',
    'the 4070 is fine at 1440p',
    'the 4070 is fine at 1440p cap your frames',
    'the 4070 is fine at 1440p cap your frames and stop reading benchmarks',
    // ~24% longer than the line above with all of it inside: Dice ≈ 0.86 at a length
    // bound of ≈ 0.86 — passes a correct 0.8 cutoff, gets wrongly skipped by a 0.9 one.
    'honestly i think that the 4070 is fine at 1440p cap your frames and stop reading benchmarks',
    'honestly the 4070 is fine at 1440p just cap your frames and stop reading benchmarks for a week or two',
    'completely different text about a landlord and a late bus that shares nothing',
  ];
  let skipped = 0;
  for (const a of corpus) {
    for (const b of corpus) {
      const la = a.length - 1;
      const lb = b.length - 1;
      const skip = Math.min(la, lb) * 2 < 0.8 * (la + lb);
      if (skip) {
        skipped++;
        assert.ok(similarity(a, b) < 0.8, `prefilter skipped a match: ${JSON.stringify([a, b])}`);
      }
    }
  }
  assert.ok(skipped > 0, 'the corpus must actually exercise the skip path');
});

// --- #25 bestReplyHours is gone; posted_hour retired in place -----------------

test('tracking.timingSummary: no bestReplyHours (N=1 score averages are not evidence); posted_hour still written', () => {
  const a = seedAccount('acc_timing');
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_a', yourRef: 't1_mine', draftText: 'd', postedText: 'p' });
  const t = tracking.timingSummary(a.id);
  assert.ok(!('bestReplyHours' in t), 'bestReplyHours must not come back');
  assert.deepEqual(Object.keys(t).sort(), ['activeHours', 'activitySamples', 'trackedCount']);
  assert.equal(t.trackedCount, 1);
  // Retired IN PLACE: a rolled-back build still reads this column, so it keeps a value.
  const row = db.prepare('SELECT posted_hour FROM tracked WHERE account_id = ?').get(a.id) as { posted_hour: number | null };
  assert.equal(typeof row.posted_hour, 'number');
  assert.ok(row.posted_hour! >= 0 && row.posted_hour! <= 23);
});

// --- #20t youngTracked bounds its window --------------------------------------

test('tracking.youngTracked: a reply posted 3h ago is outside a 90-min window; the gap filter still applies', () => {
  const a = seedAccount('acc_young');
  insertTracked(a.id, { yourRef: 't1_old', postedAt: agoIso(180), text: 'old' });
  const fresh = insertTracked(a.id, { yourRef: 't1_fresh', postedAt: agoIso(10), text: 'fresh' });
  insertTracked(a.id, { yourRef: 't1_justchecked', postedAt: agoIso(10), lastChecked: agoIso(2), text: 'checked' });
  insertTracked(a.id, { yourRef: null, postedAt: agoIso(10), text: 'no ref' });
  const got = tracking.youngTracked(a.id, 90, 8);
  assert.deepEqual(
    got.map((t) => t.id),
    [fresh],
  );
  // Widen the window and the 3h-old row comes back — the bound is the parameter, not a constant.
  assert.deepEqual(
    tracking.youngTracked(a.id, 240, 8).map((t) => t.your_ref).sort(),
    ['t1_fresh', 't1_old'],
  );
});

// --- #27t topTrackedPosts is a recency corpus, not a leaderboard --------------

test('tracking.topTrackedPosts: newest first regardless of score, posts only, ref+text only', () => {
  const a = seedAccount('acc_top');
  insertTracked(a.id, { yourRef: 't3_oldest', postedAt: agoIso(3000), text: 'oldest but +100', lastScore: 100 });
  insertTracked(a.id, { yourRef: 't3_middle', postedAt: agoIso(2000), text: 'middle', lastScore: 50 });
  insertTracked(a.id, { yourRef: 't3_newest', postedAt: agoIso(1000), text: 'newest and unloved', lastScore: 0 });
  insertTracked(a.id, { yourRef: 't1_reply', postedAt: agoIso(1), text: 'a reply, not a post', lastScore: 9999 });
  const got = tracking.topTrackedPosts(a.id, 30);
  assert.deepEqual(
    got.map((p) => p.ref),
    ['t3_newest', 't3_middle', 't3_oldest'],
  );
  for (const p of got) assert.deepEqual(Object.keys(p).sort(), ['ref', 'text'], 'no score/replies/url to rank on');
  assert.deepEqual(
    tracking.topTrackedPosts(a.id, 2).map((p) => p.text),
    ['newest and unloved', 'middle'],
    'the cap keeps the most recent, not the highest-scored',
  );
});

// --- #4b isAppWritten: keep our own output out of the voice profile ------------

test('tracking.isAppWritten: an untouched paste of our draft is ours (edit_ratio gate)', () => {
  const a = seedAccount('acc_appw_1');
  const text = 'Honestly the 4070 is fine at 1440p, just cap your frames and stop reading benchmarks.';
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_a', yourRef: 't1_m', draftText: text, postedText: text });
  assert.equal(tracking.isAppWritten(a.id, text), true);
  assert.equal(tracking.isAppWritten(a.id, 'honestly the 4070 is fine at 1440p just cap your frames and stop reading benchmarks'), true, 'case/punctuation is not an edit');
  // Another account's tracked rows say nothing about this one.
  const b = seedAccount('acc_appw_1b');
  assert.equal(tracking.isAppWritten(b.id, text), false);
});

test('tracking.isAppWritten: a body that reads like one of our drafts is ours even when what was tracked was rewritten', () => {
  const a = seedAccount('acc_appw_2');
  const draft = 'You should really check the thermal paste first, cheap fix and it solves most of these.';
  const human = 'paste. checked it. still hot. what now';
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_b', yourRef: 't1_n', draftText: draft, postedText: human });
  // A near-verbatim copy of the draft showed up in the public history (Copy button, never tracked).
  assert.equal(tracking.isAppWritten(a.id, 'You should really check the thermal paste first — cheap fix, solves most of these.'), true);
  // The human's own rewrite is theirs: the edit_ratio gate blocks the exact-match path
  // and it shares nothing with the draft. This is the sample a voice profile SHOULD keep.
  assert.equal(tracking.isAppWritten(a.id, human), false);
});

test('tracking.isAppWritten: unrelated or empty bodies are not ours', () => {
  const a = seedAccount('acc_appw_3');
  tracking.recordTracked(a, { subreddit: 's', targetRef: 't1_c', yourRef: 't1_o', draftText: 'Try reseating the RAM before anything else.', postedText: 'Try reseating the RAM before anything else.' });
  assert.equal(tracking.isAppWritten(a.id, 'Anyone else think the new season is worse than the last one?'), false);
  assert.equal(tracking.isAppWritten(a.id, ''), false);
  assert.equal(tracking.isAppWritten(a.id, '   !!! '), false);
});
