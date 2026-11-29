import './env.setup.js'; // MUST be first — sets DB_PATH/MOCK/NO_LISTEN before modules evaluate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectCandidates, radarOptions, candidateComment, replyCtx } from '../src/server.js';
import { buildRadarPrompt, buildPrompt, type RadarCandidate } from '../src/claude.js';
import { db, type AccountRow } from '../src/db.js';
import * as tracking from '../src/tracking.js';

// Importing server.ts here is the point of the #26 refactor: under OPENPRESENCE_NO_LISTEN
// it exposes the routes and the scan/detect/sample functions without binding a port.

const p = (ref: string, subreddit: string, momentum: number, title = 'x', text = '') => ({ ref, subreddit, title, text, momentum });

test('server.selectCandidates: every watched sub gets its best post first, then fill by rank, capped', () => {
  const posts = [p('a', 'x', 5), p('b', 'y', 1), p('c', 'x', 9), p('d', 'z', 3), p('e', 'x', 4)];
  // Rank order is c(9) a(5) e(4) d(3) b(1); the per-sub quota takes each sub's best in
  // that order: x→c, z→d, y→b. cap 3 is exactly the quota.
  assert.deepEqual(selectCandidates(posts, '', 3).map((q) => q.ref), ['c', 'd', 'b']);
  // A bigger cap fills the rest by overall rank (a=5, then e=4) without re-adding picks.
  assert.deepEqual(selectCandidates(posts, '', 5).map((q) => q.ref), ['c', 'd', 'b', 'a', 'e']);
});

test('server.selectCandidates: topical relevance is a FLOORED multiplier — off-topic heat stays reachable, on-topic is boosted', () => {
  const hot = p('hot', 'x', 10, 'unrelated things', 'nothing in common here at all');
  const onTopic = p('on', 'y', 8, 'python asyncio performance tuning', 'asyncio event loop threading performance benchmark');
  const interest = 'python asyncio performance threading benchmark event loop';
  // hot: relevance 0 → 10*0.6 = 6.0 (floored, still present); on-topic: 7/12 hits → 8*0.833 ≈ 6.67 → ranks first.
  assert.deepEqual(selectCandidates([hot, onTopic], interest, 2).map((q) => q.ref), ['on', 'hot']);
  // No interest text at all → relevance is 1 for everyone → pure momentum order.
  assert.deepEqual(selectCandidates([hot, onTopic], '', 2).map((q) => q.ref), ['hot', 'on']);
});

// The SUPPLY side of the Radar prompt. RadarOptions grew `editPairs`, buildRadarPrompt
// rendered it, and its test passed editPairs IN — while the production caller passed
// nothing: a renderer with no supplier, the bug that has now shipped three times here.
// So this drives the real options builder and asserts the ASSEMBLED string, per CLAUDE.md.
const cand = (over: Partial<RadarCandidate> = {}): RadarCandidate => ({
  index: 0,
  subreddit: 'fitness',
  title: 'Which shoes for a first Hyrox?',
  excerpt: 'Never done one, currently in road runners.',
  score: 12,
  comments: 40,
  ageHours: 2,
  replyWindow: 0.8,
  question: true,
  ...over,
});

test('server.radarOptions: a rewritten pair is SUPPLIED and reaches the assembled Radar prompt', () => {
  db.prepare("INSERT INTO accounts (id, platform, handle, persona, status, created_at) VALUES (?, 'reddit', 'u/sup', '', 'connected', ?)").run('acc_sup', new Date().toISOString());
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get('acc_sup') as AccountRow;
  // A heavily rewritten draft — edit_ratio well past editPairs' 0.35 gate.
  tracking.recordTracked(row, {
    subreddit: 'fitness',
    targetRef: 't3_sup1',
    targetUrl: 'https://reddit.com/r/fitness/comments/sup1/x/',
    targetTitle: 'Shoes?',
    targetText: null,
    targetAuthor: 'u/op',
    yourRef: 't1_sup1',
    yourUrl: 'https://reddit.com/r/fitness/comments/sup1/x/c1/',
    draftText: 'You should consider a stable trainer with a firm heel and a roomy toe box for your first race.',
    postedText: 'flat, firm shoe. nothing bouncy. mine were $60 court shoes and they were fine.',
  });
  const opts = radarOptions(row, { rules: {}, examples: [], examplesBySub: {}, voiceProfile: '', kbQuery: '' });
  assert.ok(opts.editPairs && opts.editPairs.length >= 1, 'radarOptions must SUPPLY editPairs — a renderer alone proves nothing');
  const prompt = buildRadarPrompt('persona', [cand()], opts);
  assert.match(prompt, /court shoes and they were fine/, 'the rewritten FINAL text must reach the assembled Radar prompt');
  // The same text must not ALSO appear as a plain example — examplesFor dedups against the
  // pairs, and scanReddit now builds its example blocks through it with this same set.
  assert.equal(prompt.split('court shoes and they were fine').length - 1, 1, 'a rewritten reply renders once (as a pair), not twice');
});

// The scan's comment mapping is the other half of the Radar supply side: parseTopComments
// set `rank`, buildRadarPrompt printed it, and a hand-copied object literal between them
// dropped it — every real scan told the model to "target the #1 or #2 comment" over lines
// that carried no rank. Drive the real mapping into the real renderer.
test('server.candidateComment: rank and both reply counts survive the scan mapping into the Radar prompt', () => {
  // Reddit authors are bare names; the renderer adds the u/ prefix.
  const tc = candidateComment({ ref: 't1_top', author: 'veteran', text: 'Flat shoes. Court shoes are fine.', score: 120, ageHours: 1, replies: 2, under: 7, rank: 1, url: 'https://reddit.com/x' } as Parameters<typeof candidateComment>[0]);
  const prompt = buildRadarPrompt('persona', [cand({ topComments: [tc] })], {});
  assert.match(prompt, /\[t1_top by u\/veteran · #1, 120 pts, 1h, 2 direct replies, 7 comments under it\]/, 'rank + direct replies + subtree size all reach the comment line');
});

// The REPLY supplier. Its renderer tests pass literals in; this drives replyCtx against the
// DB and asserts the assembled buildPrompt string for the three signals that were
// renderer-only: the cross-sub edit-pair top-up and the
// "already said" block from the topComments sink.
test('server.replyCtx: edit pairs (cross-sub) and already-said comments are SUPPLIED and reach buildPrompt', () => {
  db.prepare("INSERT INTO accounts (id, platform, handle, persona, status, created_at) VALUES (?, 'reddit', 'u/rep', '', 'connected', ?)").run('acc_rep', new Date().toISOString());
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get('acc_rep') as AccountRow;
  // The only pair lives in r/fitness; the draft below is for r/running. The pair block
  // claims no per-community origin, so topping up cross-sub is honest — and required, or
  // every sub without its own pair lost the best voice signal there is.
  tracking.recordTracked(row, {
    subreddit: 'fitness',
    targetRef: 't3_rep1',
    targetUrl: 'https://reddit.com/r/fitness/comments/rep1/x/',
    targetTitle: 'Shoes?',
    targetText: null,
    targetAuthor: 'u/op',
    yourRef: 't1_rep1',
    yourUrl: 'https://reddit.com/r/fitness/comments/rep1/x/c1/',
    draftText: 'You should consider a stable trainer with a firm heel and a roomy toe box for your first race.',
    postedText: 'flat, firm shoe. nothing bouncy. mine were $60 court shoes and they were fine.',
  });
  const ctx = replyCtx(row, 'running', 'shoes', { topComments: [{ author: 'u/other', text: 'Zero drop changed everything for my knees', score: 40 }] });
  assert.ok(ctx.editPairs.length >= 1, 'replyCtx must SUPPLY the r/fitness pair to an r/running draft');
  const prompt = buildPrompt('persona', 'Post: which shoes for a first 10k?', ctx);
  assert.match(prompt, /court shoes and they were fine/, 'the pair reaches the assembled reply prompt');
  assert.match(prompt, /Zero drop changed everything for my knees/, 'what has already been said reaches the prompt');
});
