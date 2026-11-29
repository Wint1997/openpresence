import './env.setup.js'; // MUST be first — sets DB_PATH/MOCK before modules evaluate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isQuestion,
  scorePost,
  subBaseline,
  boostRising,
  listingVia,
  parseTopComments,
  directReplyCount,
  descendantCount,
  chunkFullnames,
  parseInfoStats,
  accountMetaVia,
  commentReplyCountVia,
  repliedCount,
  type SubBaseline,
} from '../src/reddit-browser.js';

// Reddit t3 data as the listing hands it to scorePost. Same shape as all.test.ts's
// post() helper, kept raw here so a fixture can be scored with AND without a baseline.
function t3(overrides: Record<string, unknown> = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  return { name: 't3_x', id: 'x', subreddit: 'test', title: 'hi', selftext: '', author: 'u', permalink: '/r/test/x', created_utc: nowSec - 3600, score: 20, num_comments: 5, upvote_ratio: 1, ...overrides };
}
const agedSec = (hours: number) => Math.floor(Date.now() / 1000) - Math.round(hours * 3600);

// --- #11 isQuestion: grammar, not vocabulary -------------------------------------
test('isQuestion: an interrogative counts only when it OPENS the title; a bare is/are/do inside one does not', () => {
  // The old alternation fired on "is" anywhere and flagged ~70% of posts — a boost
  // nearly everyone gets ranks no one. These two are the regressions.
  assert.equal(isQuestion('This is my setup', ''), false);
  assert.equal(isQuestion('Dogs are the best', ''), false);
  assert.equal(isQuestion('My new build is finally done', ''), false);
  assert.equal(isQuestion('Is this normal?', ''), true);
  assert.equal(isQuestion('how do I do this?', ''), true);
  assert.equal(isQuestion('Should I upgrade the PSU first', ''), true, 'a leading interrogative needs no question mark');
});

test('isQuestion: an explicit ask counts anywhere, and a ? in the first 400 chars of the body counts with a plain title', () => {
  assert.equal(isQuestion('Looking for a cheap NAS', ''), true);
  assert.equal(isQuestion('Budget NAS recommendations for a 4-bay', ''), true);
  assert.equal(isQuestion('Finished my homelab rack', 'Pretty happy with it. Any idea why the switch runs so hot?'), true);
  // The body window is bounded: a ? past 400 chars is a footnote, not the post's ask.
  assert.equal(isQuestion('Finished my homelab rack', 'a'.repeat(400) + ' anyone?'), false);
  assert.equal(isQuestion('Finished my homelab rack', 'a'.repeat(390) + ' anyone?'), true);
});

test('isQuestion: every inverted auxiliary opens a question, "anyone/anybody" asks the room from anywhere, "need help" is "help me"', () => {
  // The three the first cut dropped — real questions with no question mark.
  assert.equal(isQuestion('Has anyone tried the new Hoka Clifton 10', ''), true);
  assert.equal(isQuestion('Did anyone else get shin splints from the 5k plan', ''), true);
  assert.equal(isQuestion('Need help picking a first barbell', ''), true);
  // Each rule on its own: a lead auxiliary without "anyone", "anyone" without a lead, both spellings of help.
  assert.equal(isQuestion('Will the Clifton 10 fit a wide foot', ''), true);
  assert.equal(isQuestion('Have you tried the new plan', ''), true);
  assert.equal(isQuestion('Am I the only one who runs without music', ''), true);
  assert.equal(isQuestion('Was the 5k plan too aggressive for a beginner', ''), true);
  assert.equal(isQuestion('New here, anybody running the Chicago course this year', ''), true);
  assert.equal(isQuestion('Long shot but anyone in Denver want a training partner', ''), true);
  assert.equal(isQuestion('Please help me pick a first barbell', ''), true);
  // The grammar rule still holds: an auxiliary INSIDE a statement, an announcement, a PSA.
  assert.equal(isQuestion('PSA: the new Hoka Clifton 10 is on sale', ''), false);
  assert.equal(isQuestion('I was wrong about carbon plates', ''), false);
  assert.equal(isQuestion('Everyone has an opinion on the Clifton 10', ''), false, '"Everyone" is not "anyone", and "has" is mid-sentence');
  assert.equal(isQuestion('Announcing the 2026 marathon training group', ''), false);
  assert.equal(isQuestion('The company will ship the barbell next week', ''), false, '"company" does not contain the word "any"');
});

// --- #12 parseTopComments: the `more`-stub trap -----------------------------------
function thread(children: unknown[]) {
  return [{ data: { children: [] } }, { data: { children } }];
}
function t1(overrides: Record<string, unknown> = {}) {
  return { kind: 't1', data: { name: 't1_a', parent_id: 't3_x', author: 'a', body: 'text', score: 3, replies: '', ...overrides } };
}
const more = (count: number) => ({ kind: 'more', data: { count, children: [] } });

// `replies` used to add the stub's count to the direct figure, so a 3-reply comment with a
// 40-deep argument under it read "43 replies" against a rule written for DIRECT replies.
// The stub is a subtree: it is reported as `under`, and never as a direct reply.
test('parseTopComments: `replies` is the visible DIRECT t1 children only; a collapsed `more` stub is `under`, never added to it', () => {
  const [stubOnly] = parseTopComments(thread([t1({ replies: { data: { children: [more(37)] } } })]), 3);
  assert.equal(stubOnly!.replies, 0, 'nothing visible is direct');
  assert.equal(stubOnly!.under, 37, 'the stub speaks for what it hides');
  const [mixed] = parseTopComments(thread([t1({ replies: { data: { children: [t1({ name: 't1_r1' }), t1({ name: 't1_r2' }), more(5)] } } })]), 3);
  assert.equal(mixed!.replies, 2);
  assert.equal(mixed!.under, 7);
  // depth=2: a direct reply's OWN subtree is a stub one level down — still `under`, still not direct.
  const [deep] = parseTopComments(thread([t1({ replies: { data: { children: [t1({ name: 't1_r1', replies: { data: { children: [more(4)] } } }), t1({ name: 't1_r2' })] } } })]), 3);
  assert.equal(deep!.replies, 2);
  assert.equal(deep!.under, 6);
});

test('parseTopComments: `under` is omitted when it would only repeat `replies`; "" (no replies at all) is 0 and no `under`', () => {
  const [plain] = parseTopComments(thread([t1({ replies: { data: { children: [t1({ name: 't1_r1' }), t1({ name: 't1_r2' })] } } })]), 3);
  assert.equal(plain!.replies, 2);
  assert.equal('under' in plain!, false, 'no stub, nothing hidden — the key is absent, not 2');
  // Reddit sends "" (not an object) for a comment with no replies at all.
  const [none] = parseTopComments(thread([t1({ replies: '' })]), 3);
  assert.equal(none!.replies, 0);
  assert.equal('under' in none!, false);
});

test('parseTopComments: rank is 1..n in feed (sort=best) order, top-level `more` stubs are skipped and never take a rank slot', () => {
  const out = parseTopComments(thread([t1({ name: 't1_1' }), more(12), t1({ name: 't1_2' }), t1({ name: 't1_3' }), t1({ name: 't1_4' })]), 3);
  assert.deepEqual(
    out.map((c) => [c.ref, c.rank]),
    [
      ['t1_1', 1],
      ['t1_2', 2],
      ['t1_3', 3],
    ],
  );
  assert.equal(out.length, 3, 'n bounds the result');
  assert.ok(out.every((c) => c.depth === 0));
});

test('parseTopComments: a very long body is bounded, age is computed against the injected clock, url is the comment permalink', () => {
  const now = 1_800_000_000_000;
  const [c] = parseTopComments(thread([t1({ body: 'x'.repeat(5000), created_utc: now / 1000 - 2 * 3600, permalink: '/r/test/comments/x/t/abc/' })]), 1, now);
  assert.ok(c!.text.length <= 1500, `body should be bounded, got ${c!.text.length}`);
  assert.equal(c!.text.length, 1500);
  assert.equal(c!.ageHours, 2);
  assert.equal(c!.url, 'https://www.reddit.com/r/test/comments/x/t/abc/');
  assert.equal(c!.parentRef, 't3_x');
  // No created_utc → no age, rather than a bogus "0.05h old".
  assert.equal(parseTopComments(thread([t1()]), 1, now)[0]!.ageHours, undefined);
  assert.deepEqual(parseTopComments(null, 3), []);
  assert.deepEqual(parseTopComments([{}], 3), []);
});

test('directReplyCount counts visible t1 children only; descendantCount is the stub-aware subtree', () => {
  const kids = [t1({ replies: { data: { children: [t1(), more(4)] } } }), more(10)];
  assert.equal(directReplyCount({ data: { children: kids } }), 1, 'one visible t1; the 10-stub is a subtree of unknown shape, not 10 direct replies');
  assert.equal(descendantCount(kids), 1 + 1 + 4 + 10, 'the nested t1 and its stub count too');
  assert.equal(directReplyCount(''), 0);
  assert.equal(descendantCount(undefined), 0);
});

// --- #2 scorePost with a per-sub baseline -----------------------------------------
const at = (ageHours: number, counts: number[]) => counts.map((numComments) => ({ numComments, ageHours }));

test('subBaseline: medians (not means) of comment count and per-post comments/hour; null when there is nothing to measure', () => {
  assert.equal(subBaseline([]), null);
  // One megathread must not define "normal" — the median ignores it.
  const b = subBaseline(at(4, [1, 2, 3, 4, 900]))!;
  assert.equal(b.medComments, 3);
  assert.equal(b.baseCV, 3 / 4);
  // Even count averages the middle pair.
  const even = subBaseline(at(4, [10, 20, 30, 40, 50, 60]))!;
  assert.equal(even.medComments, 35);
  assert.equal(even.baseCV, 35 / 4);
});

test('subBaseline: fewer than 5 posts is NO baseline — a 1- or 2-post group scores exactly as sub-blind, so a megathread cannot be its own normal', () => {
  const mega = t3({ name: 't3_m', id: 'm', created_utc: agedSec(3), score: 400, num_comments: 500 });
  const other = t3({ name: 't3_o', id: 'o', created_utc: agedSec(2), score: 10, num_comments: 4 });
  const sample = (d: Record<string, any>) => ({ numComments: d.num_comments as number, ageHours: (Date.now() / 1000 - d.created_utc) / 3600 });
  for (const group of [[mega], [mega, other], [mega, other, other, other]]) {
    // The exact call listing() makes: a null baseline becomes `undefined` for scorePost.
    const baseline = subBaseline(group.map(sample)) ?? undefined;
    assert.equal(baseline, undefined, `${group.length} post(s) is not a sample`);
    assert.deepEqual(scorePost(mega, baseline), scorePost(mega));
  }
  // Which is what makes the megathread saturated: with itself as the baseline it was not.
  assert.equal(scorePost(mega).saturated, true);
  assert.notEqual(subBaseline([mega, other, other, other, other].map(sample)), null, 'five is the floor');
});

test('subBaseline: the rate is the median of per-post comments/hour over posts old enough (>= 1h) to have collected any', () => {
  // Five mature posts + four 10-minute-old /new posts: the young ones set no rate (a
  // /new page of 0-comment posts used to call the sub dead), but they DO count toward
  // "what crowded means here".
  const young = at(0.16, [0, 0, 0, 0]);
  const mature = [
    { numComments: 2, ageHours: 1 }, // 2/h
    { numComments: 4, ageHours: 2 }, // 2/h
    { numComments: 40, ageHours: 4 }, // 10/h
    { numComments: 60, ageHours: 12 }, // 5/h
    { numComments: 100, ageHours: 40 }, // 2.5/h
  ];
  const b = subBaseline([...young, ...mature])!;
  assert.equal(b.baseCV, 2.5, 'median of the five per-post rates — not median-count / median-age (2/1)');
  assert.equal(b.medComments, 2);
  // Under 5 mature posts there is no trustworthy rate: one mature megathread among young
  // posts would otherwise BE the rate. 0 is harmless — scorePost never ranks below observed.
  assert.equal(subBaseline([...young, ...young, { numComments: 500, ageHours: 2 }, ...mature.slice(0, 3)])!.baseCV, 0);
  assert.equal(subBaseline(at(0.15, [0, 0, 0, 0, 0]))!.baseCV, 0, 'five brand-new posts: a baseline for crowding, no rate');
});

test('scorePost + boostRising: a 0.3h rising post with 1 comment outranks a 3h/40pt/30-comment thread in the same sub', () => {
  const baseline: SubBaseline = { baseCV: 10, medComments: 40 };
  const risingRaw = t3({ name: 't3_r', id: 'r', created_utc: agedSec(0.3), score: 4, num_comments: 1 });
  const settled = scorePost(t3({ name: 't3_s', id: 's', created_utc: agedSec(3), score: 40, num_comments: 30 }), baseline);
  const unboosted = scorePost(risingRaw, baseline);
  const rising = boostRising(scorePost(risingRaw, baseline));
  assert.ok(rising.momentum > settled.momentum, `rising ${rising.momentum} should beat settled ${settled.momentum}`);
  // The boost is load-bearing: on clock age + settled upvotes alone the older thread wins,
  // which is exactly the x1.25-nudge failure the x1.75 replaced.
  assert.ok(unboosted.momentum < settled.momentum, `without the boost ${unboosted.momentum} should NOT beat ${settled.momentum}`);
  assert.equal(rising.isRising, true);
  assert.equal(settled.isRising, false);
  assert.ok(rising.replyWindow >= 0.5, 'a rising post is by definition still open');
});

test('scorePost: a 0-comment 0.2h post ranks higher in a sub whose normal is 40 comments than in one whose normal is 3', () => {
  // Both baseline fields come from subBaseline so the two subs differ the way real subs
  // do: a sub that draws 40 comments also draws them faster. medComments on its own only
  // moves the crowd thresholds (pinned below) — it is baseCV that carries the prior.
  const at4h = (counts: number[]) => subBaseline(at(4, counts))!;
  const busy = at4h([30, 35, 40, 50, 55]);
  const quiet = at4h([1, 2, 3, 4, 5]);
  assert.equal(busy.medComments, 40);
  assert.equal(quiet.medComments, 3);
  const fresh = t3({ created_utc: agedSec(0.2), score: 1, num_comments: 0 });
  const inBusy = scorePost(fresh, busy);
  const inQuiet = scorePost(fresh, quiet);
  assert.ok(inBusy.momentum > inQuiet.momentum, `busy ${inBusy.momentum} should beat quiet ${inQuiet.momentum}`);
  // Sub-blind, the same post has a lifetime comment velocity of 0 and sits below both.
  assert.ok(scorePost(fresh).momentum < inQuiet.momentum, 'the prior lifts a fresh post above its sub-blind score');
  // The REPORTED velocity stays observed: the card reads it as "what this thread is doing".
  assert.equal(inBusy.commentVelocity, 0);
  assert.equal(inBusy.numComments, 0);
});

test('scorePost: medComments sets what "crowded" means HERE — thresholds scale with the sub, floored at the sub-blind 30', () => {
  const fixedCV = (medComments: number): SubBaseline => ({ baseCV: 10, medComments });
  // A 0-comment post's momentum does not move with medComments alone (satFactor is 1 either way).
  const fresh = t3({ created_utc: agedSec(0.2), score: 1, num_comments: 0 });
  assert.equal(scorePost(fresh, fixedCV(40)).momentum, scorePost(fresh, fixedCV(3)).momentum);
  // 50 comments: crowded in a sub whose normal is 3 (crowd floors at 30), wide open where 40 is normal (crowd 60).
  const fifty = t3({ num_comments: 50 });
  assert.ok(scorePost(fifty, fixedCV(40)).replyWindow > scorePost(fifty, fixedCV(3)).replyWindow);
  assert.equal(scorePost(fifty, fixedCV(40)).replyWindow, scorePost(t3({ num_comments: 5 }), fixedCV(40)).replyWindow, 'under the crowd line the window is age-only');
  // saturated flips at 80 sub-blind / with a tiny sub, at 160 where 40 comments is normal.
  const c100 = t3({ num_comments: 100 });
  assert.equal(scorePost(c100, fixedCV(3)).saturated, true);
  assert.equal(scorePost(c100, fixedCV(40)).saturated, false);
  assert.equal(scorePost(t3({ num_comments: 161 }), fixedCV(40)).saturated, true);
  // Saturation damping starts at 120 (not 60) in that sub, so a 100-comment thread isn't dampened there.
  assert.equal(scorePost(c100, fixedCV(40)).momentum, scorePost(t3({ num_comments: 100 }), { baseCV: 10, medComments: 1000 }).momentum);
});

test('scorePost: a baseline scales the crowd thresholds at most 3x above the defaults — no sample calls a 500-comment thread open', () => {
  // A sub whose sample is megathreads (medComments 1000 → crowd 1500 unbounded) used to
  // make nothing there saturated. Capped: crowd 90, damping from 180, saturated past 240.
  const megas: SubBaseline = { baseCV: 10, medComments: 1000 };
  assert.equal(scorePost(t3({ num_comments: 500 }), megas).saturated, true);
  assert.equal(scorePost(t3({ num_comments: 241 }), megas).saturated, true);
  assert.equal(scorePost(t3({ num_comments: 240 }), megas).saturated, false);
  assert.ok(scorePost(t3({ num_comments: 181 }), megas).momentum < scorePost(t3({ num_comments: 180 }), megas).momentum, 'damping starts at 180');
  assert.ok(scorePost(t3({ num_comments: 91 }), megas).replyWindow < scorePost(t3({ num_comments: 90 }), megas).replyWindow, 'the window crowd term starts at 90');
  // The cap is the ceiling of the same scale, not a different rule: a sub whose normal
  // IS 60 comments lands on the same thresholds by scaling.
  assert.deepEqual(scorePost(t3({ num_comments: 200 }), megas), scorePost(t3({ num_comments: 200 }), { baseCV: 10, medComments: 60 }));
});

test('scorePost: the prior never ranks a post BELOW its observed velocity — with baseCV 0 every post scores exactly sub-blind', () => {
  // A quiet sub's /new sample (median post: 0 comments) gave baseCV 0, and the prior then
  // SHRANK a live post's velocity toward it — the sub-aware scorer ranking a small sub's
  // own activity under a blind one.
  const quiet: SubBaseline = { baseCV: 0, medComments: 3 };
  const posts = [
    t3({ created_utc: agedSec(0.2), num_comments: 2, score: 3 }),
    t3({ created_utc: agedSec(1), num_comments: 5 }),
    t3({ created_utc: agedSec(6), num_comments: 0, score: 1 }),
    t3({ created_utc: agedSec(30), num_comments: 40, score: 200 }),
  ];
  for (const d of posts) assert.deepEqual(scorePost(d, quiet), scorePost(d));
  // The same thing built the way listing() builds it: five 10-minute-old /new posts.
  const fromNew = subBaseline(at(0.15, [0, 0, 0, 0, 0]))!;
  const live = t3({ created_utc: agedSec(0.5), num_comments: 3, score: 4 });
  assert.equal(scorePost(live, fromNew).momentum, scorePost(live).momentum);
  // The prior still LIFTS a fresh post in a busy sub (its whole point).
  const busy = subBaseline(at(4, [30, 35, 40, 50, 55]))!;
  const fresh = t3({ created_utc: agedSec(0.2), score: 1, num_comments: 0 });
  assert.ok(scorePost(fresh, busy).momentum > scorePost(fresh).momentum);
  // And a post outpacing its sub is ranked on what it is doing, not shrunk toward the sub.
  const hot = t3({ created_utc: agedSec(0.5), num_comments: 30, score: 40 });
  assert.equal(scorePost(hot, busy).momentum, scorePost(hot).momentum, 'observed 60/h beats the prior (30+5)/1 = 35/h');
});

test('scorePost: with NO baseline it is the sub-blind scorer all.test.ts pins — same fixture, same fields', () => {
  const p = scorePost(t3());
  assert.equal(p.ref, 't3_x');
  assert.equal(p.id, 'x');
  assert.equal(p.subreddit, 'test');
  assert.equal(p.url, 'https://www.reddit.com/r/test/x');
  assert.equal(p.ageHours, 1);
  assert.equal(p.velocity, 20);
  assert.equal(p.commentVelocity, 5);
  assert.equal(p.replyWindow, 0.75, '1h old, under the crowd line → 1 - 1/4');
  assert.equal(p.saturated, false);
  assert.equal(p.question, false);
  assert.equal(p.isRising, false);
  assert.equal(p.createdAt, new Date(t3().created_utc * 1000).toISOString());
  // (log2(21) + 1.6*log2(6)) / (1 + 1/6): the sub-blind formula, allowing for the ms of clock drift inside ageHours.
  const expected = (Math.log2(21) + 1.6 * Math.log2(6)) / (1 + 1 / 6);
  assert.ok(Math.abs(p.momentum - expected) < 0.02, `momentum ${p.momentum} ≈ ${expected}`);
  // The three behaviours all.test.ts asserts on this fixture hold unchanged.
  const day2 = scorePost(t3({ created_utc: agedSec(40) }));
  assert.ok(day2.momentum > 0, 'a 40h thread should still have some momentum');
  assert.ok(p.momentum > day2.momentum, 'fresher should outrank older, all else equal');
  assert.ok(scorePost(t3({ upvote_ratio: 0.5 })).momentum < scorePost(t3({ upvote_ratio: 0.98 })).momentum, 'a contested thread should rank lower');
  assert.equal(scorePost(t3({ title: 'how do I do this?' })).question, true);
  assert.equal(scorePost(t3({ title: 'showing off my setup' })).question, false);
  // Sub-blind crowd thresholds: damping past 60, saturated past 80, window crowd term past 30.
  assert.ok(scorePost(t3({ num_comments: 61 })).momentum < scorePost(t3({ num_comments: 60 })).momentum);
  assert.equal(scorePost(t3({ num_comments: 80 })).saturated, false);
  assert.equal(scorePost(t3({ num_comments: 81 })).saturated, true);
  assert.ok(scorePost(t3({ num_comments: 31 })).replyWindow < scorePost(t3({ num_comments: 30 })).replyWindow);
});

test('scorePost: crowdAbove is the saturation threshold THIS post was judged against — 80 sub-blind, 4x the sub\'s median with a baseline, capped at 240', () => {
  // The Inbox scales its burial line from it; a fixed 120 sat BELOW the Radar's line in a
  // busy sub, so a 130-comment pick was drafted and then expired on the next Inbox read.
  const fixedCV = (medComments: number): SubBaseline => ({ baseCV: 10, medComments });
  assert.equal(scorePost(t3()).crowdAbove, 80);
  assert.equal(scorePost(t3({ num_comments: 500 })).crowdAbove, 80, 'the post\'s own count never moves its threshold');
  assert.equal(scorePost(t3(), fixedCV(40)).crowdAbove, 160);
  assert.equal(scorePost(t3(), fixedCV(3)).crowdAbove, 80, 'floored at the sub-blind crowd');
  assert.equal(scorePost(t3(), fixedCV(1000)).crowdAbove, 240, 'capped at 3x');
  assert.equal(scorePost(t3(), subBaseline(at(4, [30, 35, 40, 50, 55]))!).crowdAbove, 160, 'the baseline listing() builds');
  // A whole comment count (1.5x a half-integer median, times 8/3, is 4x the median — checked
  // across the range, never a 159.99…), and the SAME number `saturated` was compared against.
  // Pinned so a change to the ratios cannot hand the Inbox a float line that disagrees
  // with the flag at the boundary.
  for (const m of [20.5, 21, 21.5, 35, 40, 45.5]) assert.ok(Number.isInteger(scorePost(t3(), fixedCV(m)).crowdAbove), `medComments ${m}`);
  assert.equal(scorePost(t3({ num_comments: 160 }), fixedCV(40)).saturated, false, 'at the line is not past it');
  assert.equal(scorePost(t3({ num_comments: 161 }), fixedCV(40)).saturated, true);
  // Every producer sets it: the listing's posts (rising-boosted included) all carry one.
  const p = boostRising(scorePost(t3(), fixedCV(40)));
  assert.equal(p.crowdAbove, 160, 'the rising boost leaves the threshold alone');
});

// --- listingVia: the read-failure policy, over a stubbed fetch ------------------------
function feed(posts: Record<string, unknown>[]) {
  return { data: { children: posts.map((data) => ({ kind: 't3', data })) } };
}
function stubFetch(handler: (url: string) => unknown) {
  const calls: string[] = [];
  const fetchJson = async (url: string) => {
    calls.push(url);
    return handler(url);
  };
  return { calls, fetchJson };
}
const path = (u: string) => u.replace(/^https:\/\/www\.reddit\.com/, '').replace(/\?.*$/, '');
const throttled429 = (e: Error & { status?: number }) => e.status === 429 || /\bHTTP 429\b/.test(e.message);

test('listingVia: a 429 on the rising feed propagates (the breaker must see it); any other rising failure stays best-effort', async () => {
  const posts = [t3({ name: 't3_a', id: 'a' }), t3({ name: 't3_b', id: 'b', created_utc: agedSec(0.3), num_comments: 1, score: 4 })];
  const gone = stubFetch((url) => {
    if (/\/rising\.json/.test(url)) throw new Error('HTTP 404');
    return feed(posts);
  });
  const out = await listingVia(gone.fetchJson, ['test'], 40);
  assert.equal(out.length, 2, 'an unavailable rising feed is skipped, not fatal');
  assert.ok(out.every((p) => !p.isRising));
  // An error thrown INSIDE page.evaluate reaches Node with only its message — no status.
  const throttled = stubFetch((url) => {
    if (/\/rising\.json/.test(url)) throw new Error('HTTP 429');
    return feed(posts);
  });
  await assert.rejects(() => listingVia(throttled.fetchJson, ['test'], 40), throttled429);
  assert.equal(throttled.calls.length, 1, 'stops at the throttle — no further reads while throttled');
});

test('listingVia: a 429 on a per-sub /new read propagates; a 404/403 (private, banned, misspelled sub) is skipped', async () => {
  const posts = [t3({ name: 't3_a', id: 'a' })];
  const banned = stubFetch((url) => {
    if (/\/r\/gone\/new\.json/.test(url)) throw new Error('HTTP 404');
    if (/\/r\/private\/new\.json/.test(url)) throw new Error('HTTP 403');
    return feed(posts);
  });
  assert.equal((await listingVia(banned.fetchJson, ['test', 'gone', 'private'], 40)).length, 1);
  assert.equal(banned.calls.length, 6, '3 multi reads + one /new per sub, the failed ones included');
  // The status survives a Node-side throw even when the message doesn't name it.
  const throttled = stubFetch((url) => {
    if (/\/r\/test\/new\.json/.test(url)) throw Object.assign(new Error('rate limited'), { status: 429 });
    return feed(posts);
  });
  await assert.rejects(() => listingVia(throttled.fetchJson, ['test', 'other'], 40), throttled429);
  assert.equal(throttled.calls.length, 4, 'stops at the first throttled per-sub read');
  // hot/new on the multi were never best-effort; the wrapped message still carries the status for is429.
  const hot = stubFetch((url) => {
    if (/\/hot\.json/.test(url)) throw new Error('HTTP 429');
    return feed(posts);
  });
  await assert.rejects(() => listingVia(hot.fetchJson, ['test'], 40), (e: Error) => /Reddit read failed \(HTTP 429\) for r\/test\/hot/.test(e.message));
});

test('listingVia: perSubNew:false skips the per-sub /new reads; the default reads them, up to a dozen subs', async () => {
  const posts = [t3({ name: 't3_a', id: 'a' })];
  const off = stubFetch(() => feed(posts));
  await listingVia(off.fetchJson, ['x', 'y', 'z'], 40, { perSubNew: false });
  assert.deepEqual(off.calls.map(path), ['/r/x+y+z/rising.json', '/r/x+y+z/hot.json', '/r/x+y+z/new.json']);
  const on = stubFetch(() => feed(posts));
  await listingVia(on.fetchJson, ['x', 'y', 'z'], 40);
  assert.deepEqual(on.calls.slice(3).map(path), ['/r/x/new.json', '/r/y/new.json', '/r/z/new.json']);
  assert.ok(on.calls.slice(3).every((u) => /limit=10&/.test(u)), 'the per-sub read is a 10-post page, not the 100-post multi page');
  const many = stubFetch(() => feed(posts));
  await listingVia(many.fetchJson, Array.from({ length: 13 }, (_, i) => 's' + i), 40);
  assert.equal(many.calls.length, 3, 'past a dozen subs the reads outweigh the gain');
  assert.deepEqual(await listingVia(off.fetchJson, [], 40), []);
  assert.ok(on.calls[0]!.includes('limit=100&'), 'the multi page is floored at 100 so a small sub gets baseline samples');
});

test('listingVia: rising posts are boosted, a post seen on several feeds is scored once, stickies are dropped, momentum order', async () => {
  const a = t3({ name: 't3_a', id: 'a', created_utc: agedSec(3), score: 40, num_comments: 30 });
  const b = t3({ name: 't3_b', id: 'b', created_utc: agedSec(0.3), score: 4, num_comments: 1 });
  const pinned = t3({ name: 't3_p', id: 'p', stickied: true });
  const io = stubFetch((url) => (/\/rising\.json/.test(url) ? feed([b]) : /\/hot\.json/.test(url) ? feed([a, b, pinned]) : feed([a])));
  const out = await listingVia(io.fetchJson, ['test'], 40);
  assert.deepEqual(
    out.map((p) => [p.ref, p.isRising]),
    [
      ['t3_b', true],
      ['t3_a', false],
    ],
  );
  assert.ok(out[0]!.momentum >= out[1]!.momentum);
});

// --- accountMetaVia: throws on 429, null otherwise ---------------------------------------
test('accountMetaVia: throws on 429 (the meta-refresh loop must trip the breaker); null on any other failure or a logged-out page', async () => {
  await assert.rejects(() => accountMetaVia(async () => { throw new Error('HTTP 429'); }), /HTTP 429/);
  await assert.rejects(() => accountMetaVia(async () => { throw Object.assign(new Error('slow down'), { status: 429 }); }), throttled429);
  assert.equal(await accountMetaVia(async () => { throw new Error('HTTP 503'); }), null);
  assert.equal(await accountMetaVia(async () => { throw new Error('Reddit read timed out'); }), null);
  assert.equal(await accountMetaVia(async () => ({ data: {} })), null, 'the read succeeded and nobody is logged in');
  const urls: string[] = [];
  const nowSec = Date.now() / 1000;
  const meta = await accountMetaVia(async (u) => {
    urls.push(u);
    return { data: { name: 'someone', total_karma: 1234, created_utc: nowSec - 10 * 86400 } };
  });
  assert.deepEqual(meta, { user: 'someone', karma: 1234, ageDays: 10 });
  assert.deepEqual(urls, ['https://www.reddit.com/api/me.json']);
  assert.equal((await accountMetaVia(async () => ({ data: { name: 'x', link_karma: 5, comment_karma: 7 } })))!.karma, 12, 'no total_karma → link + comment');
});

// --- commentReplyCountVia: the Tracked pill's "N replies", over a stubbed read ----------
// The focused listing as Reddit returns it: [post listing, comment listing]; the target is
// the root unless Reddit added context. Two visible replies (one with its own collapsed
// argument underneath) and a child-level stub for the replies past the limit.
const target = (name = 't1_abc', replies: unknown = { data: { children: [t1({ name: 't1_r1', replies: { data: { children: [more(40)] } } }), t1({ name: 't1_r2' }), more(5)] } }) =>
  t1({ name, parent_id: 't3_post1', replies });
const focused = (root: unknown) => [{ data: { children: [{ kind: 't3', data: { name: 't3_post1' } }] } }, { data: { children: [root] } }];
const info = (data: Record<string, unknown> | null) => ({ data: { children: data ? [{ kind: 't1', data }] : [] } });

test('repliedCount: visible t1 children plus a stub at the SAME level; a grandchild\'s stub is not counted', () => {
  assert.equal(repliedCount(target().data.replies), 2 + 5, 'the 40-deep argument under r1 is not "people who replied to you"');
  assert.equal(directReplyCount(target().data.replies), 2, 'the drafter\'s counter still ignores the stub');
  assert.equal(descendantCount((target().data.replies as any).data.children), 2 + 40 + 5, 'and the subtree counter still takes everything');
  assert.equal(repliedCount(''), 0, 'Reddit sends "" for no replies');
  assert.equal(repliedCount({ data: { children: [more(3)] } }), 3, 'a cut tree is not "nobody replied"');
});

test('commentReplyCountVia: a t1_ fullname costs TWO reads (info.json for the post id, then the focused thread at depth=2)', async () => {
  const io = stubFetch((url) => (/\/api\/info\.json/.test(url) ? info({ name: 't1_abc', link_id: 't3_post1', permalink: '/r/test/comments/post1/slug/abc/' }) : focused(target())));
  assert.equal(await commentReplyCountVia(io.fetchJson, 't1_abc'), 7);
  assert.deepEqual(io.calls, [
    'https://www.reddit.com/api/info.json?id=t1_abc&raw_json=1',
    'https://www.reddit.com/comments/post1/_/abc.json?depth=2&limit=100&raw_json=1',
  ]);
  // Fullnames are matched case-insensitively (chunkFullnames accepts either case too).
  const upper = stubFetch((url) => (/info\.json/.test(url) ? info({ name: 't1_abc', link_id: 't3_post1' }) : focused(target('t1_ABC'))));
  assert.equal(await commentReplyCountVia(upper.fetchJson, 'T1_ABC'), 7);
  assert.ok(upper.calls[0]!.includes('id=t1_abc'));
});

test('commentReplyCountVia: a comment permalink costs ONE read; query strings and trailing slashes are stripped', async () => {
  const io = stubFetch(() => focused(target()));
  assert.equal(await commentReplyCountVia(io.fetchJson, 'https://www.reddit.com/r/test/comments/post1/slug/abc/?utm_source=share'), 7);
  assert.deepEqual(io.calls, ['https://www.reddit.com/r/test/comments/post1/slug/abc.json?depth=2&limit=100&raw_json=1']);
  // Reddit sometimes returns context above the target: it is found by name, not assumed to be the root.
  const nested = stubFetch(() => focused(t1({ name: 't1_parent', replies: { data: { children: [target()] } } })));
  assert.equal(await commentReplyCountVia(nested.fetchJson, 'https://www.reddit.com/r/test/comments/post1/slug/abc'), 7);
  // Not a comment permalink: a post URL, a share link, a post fullname — no read is spent.
  for (const ref of ['https://www.reddit.com/r/test/comments/post1/slug/', 'https://www.reddit.com/r/test/s/xYz123', 't3_post1', '', 'abc']) {
    const none = stubFetch(() => focused(target()));
    assert.equal(await commentReplyCountVia(none.fetchJson, ref), null, ref);
    assert.equal(none.calls.length, 0, ref);
  }
});

test('commentReplyCountVia: throws on 429 from EITHER read (the breaker must see it); null on any other failure or an absent comment', async () => {
  const gone = stubFetch(() => info(null));
  assert.equal(await commentReplyCountVia(gone.fetchJson, 't1_abc'), null, 'info.json empty — deleted, or a blip: not a count');
  assert.equal(gone.calls.length, 1, 'no thread read without a post id');
  const missing = stubFetch((url) => (/info\.json/.test(url) ? info({ name: 't1_abc', link_id: 't3_post1' }) : focused(t1({ name: 't1_other' }))));
  assert.equal(await commentReplyCountVia(missing.fetchJson, 't1_abc'), null, 'the thread no longer carries the comment');
  assert.equal(await commentReplyCountVia(async () => { throw new Error('HTTP 503'); }, 't1_abc'), null);
  assert.equal(await commentReplyCountVia(async () => { throw new Error('Reddit read timed out'); }, 'https://www.reddit.com/r/test/comments/post1/slug/abc'), null);
  assert.equal(await commentReplyCountVia(async () => 'not json', 't1_abc'), null);
  // 429 in both the forms pageFetch produces: the message alone (thrown inside page.evaluate) and the status.
  await assert.rejects(() => commentReplyCountVia(async () => { throw new Error('HTTP 429'); }, 't1_abc'), throttled429);
  const second = stubFetch((url) => {
    if (/info\.json/.test(url)) return info({ name: 't1_abc', link_id: 't3_post1' });
    throw Object.assign(new Error('slow down'), { status: 429 });
  });
  await assert.rejects(() => commentReplyCountVia(second.fetchJson, 't1_abc'), throttled429);
  assert.equal(second.calls.length, 2);
  await assert.rejects(() => commentReplyCountVia(async () => { throw new Error('HTTP 429'); }, 'https://www.reddit.com/r/test/comments/post1/slug/abc'), throttled429);
});

// --- #20 thingStatsMany: the pure halves ------------------------------------------
test('chunkFullnames: 250 ids → [100, 100, 50]; invalid ids dropped and duplicates collapsed so a bad id cannot 400 a whole batch', () => {
  const ids = Array.from({ length: 250 }, (_, i) => `t1_${i.toString(36)}`);
  const chunks = chunkFullnames(ids);
  assert.deepEqual(
    chunks.map((c) => c.length),
    [100, 100, 50],
  );
  assert.equal(new Set(chunks.flat()).size, 250, 'every id lands in exactly one chunk');
  assert.deepEqual(chunkFullnames([]), []);
  assert.deepEqual(chunkFullnames(['t3_abc', 't3_abc', ' t1_def ', '', 'https://www.reddit.com/r/x/comments/abc/', 't5_sub', 'abc']), [['t3_abc', 't1_def']]);
  assert.deepEqual(
    chunkFullnames(['t3_a', 't3_b', 't3_c'], 2).map((c) => c.length),
    [2, 1],
  );
});

test('parseInfoStats: a post carries num_comments, a comment does not; accumulates across pages', () => {
  const page1 = { data: { children: [{ kind: 't3', data: { name: 't3_p', score: 12, num_comments: 4 } }, { kind: 't1', data: { name: 't1_c', score: 3, num_comments: 99 } }, { kind: 't1', data: {} }] } };
  const page2 = { data: { children: [{ kind: 't1', data: { name: 't1_d' } }] } };
  const out = parseInfoStats(page1);
  parseInfoStats(page2, out);
  assert.deepEqual(out.get('t3_p'), { score: 12, numComments: 4 });
  assert.deepEqual(out.get('t1_c'), { score: 3 }, 'num_comments on a comment is not a reply count — never surfaced');
  assert.deepEqual(out.get('t1_d'), { score: 0 });
  assert.equal(out.size, 3, 'a child with no name is skipped, not stored under "undefined"');
  assert.equal(parseInfoStats(null).size, 0);
});
