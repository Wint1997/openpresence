import './env.setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import * as queue from '../src/queue.js';

const iso = (h: number) => new Date(Date.now() - h * 3.6e6).toISOString();
function mkAccount(id: string): void {
  db.prepare("INSERT INTO accounts (id, platform, handle, persona, status, created_at) VALUES (?, 'reddit', 'u/t', '', 'connected', ?)").run(id, new Date().toISOString());
}
const status = (id: string) => (db.prepare('SELECT status FROM queue WHERE id = ?').get(id) as { status: string }).status;
function insertRow(
  id: string,
  acct: string,
  r: { kind?: 'opportunity' | 'reply'; status?: string; queuedH?: number; ageHours?: number | null; replyWindow?: number | null; targetRef?: string | null; targetUrl?: string | null; snap?: object | null },
): void {
  db.prepare(
    "INSERT INTO queue (id, account_id, platform, kind, subreddit, title, status, created_at, age_hours, reply_window, target_ref, target_url, post_json) VALUES (?, ?, 'reddit', ?, 'x', 't', ?, ?, ?, ?, ?, ?, ?)",
  ).run(id, acct, r.kind ?? 'opportunity', r.status ?? 'new', iso(r.queuedH ?? 0.1), r.ageHours ?? null, r.replyWindow ?? null, r.targetRef ?? null, r.targetUrl ?? null, r.snap ? JSON.stringify(r.snap) : null);
}
// A liveView-shaped row with no DB behind it, for the pure-function tests.
const bareRow = (over: Partial<queue.QueueItem>): queue.QueueItem => ({
  id: 'x', account_id: 'a', platform: 'reddit', kind: 'opportunity', subreddit: 'x', target_ref: null, target_url: null,
  comment_ref: null, comment_author: null, title: 't', context_text: null, reason: null, draft_text: null,
  reply_window: 0.97, age_hours: 0.1, post_json: null, chain_json: null, dup_pct: null, status: 'new', created_at: iso(1.9),
  ...over,
});

// --- #8 The projection denominator ------------------------------------------------
// scorePost divides the comment count by the post's age in hours, so a 3-minute-old post
// with 4 comments carries commentVelocity 80/h. Projected forward that "buried" the youngest
// RISING picks at ~1.5h — silently, unread — and queue.add never re-queues a seen target.

test('queue.projectedComments: a young snapshot re-derives its velocity over a floored half-hour denominator', () => {
  // scorePost-shaped: 5 comments at 6 minutes old → stored commentVelocity 50/h.
  const young = { post_json: JSON.stringify({ numComments: 5, commentVelocity: 50, ageHours: 0.1 }) };
  // Trusting the stored pace would say 5 + 50 × 1.9 = 100 at 2h — "saturating" off six
  // minutes of data. Floored: 5 / 0.5 = 10/h → 5 + 10 × 1.9 = 24.
  assert.equal(queue.projectedComments(young, 2), 24);
  assert.equal(queue.isBuried(queue.projectedComments(young, 2)!, 2), false, 'the youngest RISING pick is not buried at 2h');
  // At exactly the floor the stored pace is trusted as-is — the ≥0.5h contract is unchanged.
  const atFloor = { post_json: JSON.stringify({ numComments: 20, commentVelocity: 60, ageHours: 0.5 }) };
  assert.equal(queue.projectedComments(atFloor, 1), 50);
});

test('queue.expireStale: a young snapshot is never expired on projection alone — only the age cap removes it', () => {
  mkAccount('acc_young');
  // The reported case: scanned at 6 minutes old with 5 comments (50/h); the post is 2h old now.
  insertRow('q_young_spec', 'acc_young', { queuedH: 1.9, ageHours: 0.1, replyWindow: 0.97, snap: { numComments: 5, commentVelocity: 50, ageHours: 0.1, createdAt: iso(2) } });
  // Even a young snapshot whose FLOORED projection would bury (30 at 0.1h → 60/h → 30 + 60 × 2.9
  // = 204 at 3h) stays: a projection off minutes of data is a hint for a Re-check, not evidence.
  insertRow('q_young_hot', 'acc_young', { queuedH: 2.9, ageHours: 0.1, replyWindow: 0.97, snap: { numComments: 30, commentVelocity: 300, ageHours: 0.1, createdAt: iso(3) } });
  // …but the reply window still closes at 4h regardless of what the snapshot looked like.
  insertRow('q_young_old', 'acc_young', { queuedH: 4.4, ageHours: 0.1, replyWindow: 0.97, snap: { numComments: 5, commentVelocity: 50, ageHours: 0.1, createdAt: iso(4.5) } });
  // Control: a TRUSTED snapshot (0.5h) with hot numbers is still removed on crowding
  // (30 + 60 × 2.5 = 180 > buried) — the guard is about young snapshots, not all projections.
  insertRow('q_trusted_hot', 'acc_young', { queuedH: 2.5, ageHours: 0.5, replyWindow: 0.9, snap: { numComments: 30, commentVelocity: 60, ageHours: 0.5, createdAt: iso(3) } });
  queue.expireStale();
  assert.equal(status('q_young_spec'), 'new', 'the youngest RISING pick survives to be read');
  assert.equal(status('q_young_hot'), 'new', 'a young snapshot cannot expire on projection, however hot');
  assert.equal(status('q_young_old'), 'expired', 'the 4h age cap is not a projection — it still applies');
  assert.equal(status('q_trusted_hot'), 'expired', 'a trusted snapshot still expires on projected crowding');
});

test('queue.liveView: flags a young snapshot "may be crowded" when the face-value pace says so — never a trusted one', () => {
  const spec = queue.liveView(bareRow({ post_json: JSON.stringify({ numComments: 5, commentVelocity: 50, ageHours: 0.1, createdAt: iso(2) }) }));
  assert.equal(spec.mayBeCrowded, true, 'the stored pace says ~100 comments by now — worth a real read');
  const snap = JSON.parse(spec.post_json!);
  assert.equal(snap.mayBeCrowded, true, 'the card renders from the snapshot, so the flag rides along');
  assert.equal(snap.projectedComments, 24, 'but the number the card shows is the floored projection');
  assert.equal(snap.saturated, false, 'and the trusted number is not "saturating"');
  // The same snapshot minutes after the scan: the face-value pace has not had time to matter.
  const fresh = queue.liveView(bareRow({ created_at: iso(0.1), post_json: JSON.stringify({ numComments: 5, commentVelocity: 50, ageHours: 0.1, createdAt: iso(0.2) }) }));
  assert.equal(fresh.mayBeCrowded, false);
  assert.equal('mayBeCrowded' in JSON.parse(fresh.post_json!), false, 'absent, not false — untouched snapshots stay as they were');
  // A trusted snapshot (≥0.5h) that projects crowded carries `saturated`, not this flag.
  const trusted = queue.liveView(bareRow({ age_hours: 0.5, created_at: iso(1.5), post_json: JSON.stringify({ numComments: 30, commentVelocity: 60, ageHours: 0.5, createdAt: iso(2) }) }));
  assert.equal(trusted.mayBeCrowded, false);
  assert.equal(JSON.parse(trusted.post_json!).saturated, true);
  // Legacy rows without a velocity have no projection and nothing to flag.
  const legacy = queue.liveView(bareRow({ post_json: JSON.stringify({ numComments: 5, ageHours: 0.1, createdAt: iso(2) }) }));
  assert.equal(legacy.mayBeCrowded, false);
});

// --- #1q Cross-account same-post lookup ---------------------------------------------
// Every dedup in queue.ts is per-account. Two of your accounts answering the same thread
// is the pattern that gets both flagged, and nothing per-account can see it coming.

test('queue.postIdFromRow: one post id from the snapshot, the URL, or a t3_ ref — in that order', () => {
  assert.equal(queue.postIdFromRow({ post_json: JSON.stringify({ ref: 't3_Abc12' }) }), 'abc12', 'a fullname ref, normalised');
  assert.equal(queue.postIdFromRow({ post_json: JSON.stringify({ id: 'abc12' }) }), 'abc12', 'a bare snapshot id');
  assert.equal(
    queue.postIdFromRow({ target_url: 'https://www.reddit.com/r/x/comments/abc12/some_title/def34/', target_ref: 't1_def34' }),
    'abc12',
    'a reply row: the comment ref does not name the post, the URL does',
  );
  assert.equal(queue.postIdFromRow({ target_ref: 't3_abc12' }), 'abc12');
  assert.equal(queue.postIdFromRow({ target_ref: 't1_def34' }), null, 'a bare comment ref cannot say which post');
  assert.equal(queue.postIdFromRow({ post_json: '{not json', target_url: 'https://old.reddit.com/r/x/comments/abc12/' }), 'abc12', 'an unparseable snapshot falls through');
  assert.equal(queue.postIdFromRow({ post_json: JSON.stringify({ ref: 't1_def34' }), target_ref: 't3_abc12' }), 'abc12', 'a comment-shaped snapshot ref is not a post id');
  assert.equal(queue.postIdFromRow({}), null);
});


// --- #22q Interleave accounts -----------------------------------------------------------

test("queue.listNew({ interleaveAccounts }): round-robins accounts, keeps each account's order; default order untouched", () => {
  mkAccount('acc_il_a');
  mkAccount('acc_il_b');
  const mine = new Set(['acc_il_a', 'acc_il_b']);
  const ids = (rows: { id: string; account_id: string }[]) => rows.filter((r) => mine.has(r.account_id)).map((r) => r.id);
  // Equal windows so recency decides: A1 > A2 > B1 > A3 (newest first).
  insertRow('q_il_a1', 'acc_il_a', { queuedH: 0.01, replyWindow: 0.5 });
  insertRow('q_il_a2', 'acc_il_a', { queuedH: 0.02, replyWindow: 0.5 });
  insertRow('q_il_b1', 'acc_il_b', { queuedH: 0.03, replyWindow: 0.5 });
  insertRow('q_il_a3', 'acc_il_a', { queuedH: 0.04, replyWindow: 0.5 });
  assert.deepEqual(ids(queue.listNew()), ['q_il_a1', 'q_il_a2', 'q_il_b1', 'q_il_a3'], "default: today's order exactly");
  assert.deepEqual(ids(queue.listNew({ interleaveAccounts: false })), ['q_il_a1', 'q_il_a2', 'q_il_b1', 'q_il_a3']);
  assert.deepEqual(ids(queue.listNew({ interleaveAccounts: true })), ['q_il_a1', 'q_il_b1', 'q_il_a2', 'q_il_a3'], "A,B,A,A — B gets a turn before A's second");
  // Replies stay ahead as a group: two B replies both outrank A's opportunities even interleaved.
  insertRow('q_il_br1', 'acc_il_b', { kind: 'reply', queuedH: 0.05 });
  insertRow('q_il_br2', 'acc_il_b', { kind: 'reply', queuedH: 0.06 });
  const il = ids(queue.listNew({ interleaveAccounts: true }));
  assert.deepEqual(il.slice(0, 2), ['q_il_br1', 'q_il_br2'], 'someone waiting on you outranks alternation');
  assert.deepEqual(il.slice(2), ['q_il_a1', 'q_il_b1', 'q_il_a2', 'q_il_a3'], 'the opportunities still alternate below them');
});

// --- Rising floor, Inbox side ---------------------------------------------------------
// Radar floors a rising post's window at 0.5 (boostRising); the Inbox recomputes the window
// live and had no floor — so the same 3.5h rising post read "open" on Radar and "window
// closed" the moment it was saved.

test('queue.liveReplyWindow: a rising post is floored at 0.5 like boostRising — the same post reads the same on Radar and in the Inbox', () => {
  assert.equal(queue.liveReplyWindow(3.5, 4), 0.13, 'not rising: the age term alone, 1 - 3.5/4');
  assert.equal(queue.liveReplyWindow(3.5, 4, true), 0.5, 'rising: floored, whatever the clock says');
  assert.equal(queue.liveReplyWindow(3, 200, true), 0.5, 'the floor also beats the crowd term (0.25 × 0.2 = 0.05 unfloored)');
  assert.equal(queue.liveReplyWindow(1, 4, true), 0.75, 'a floor, not a cap — a young rising post keeps its real window');
  assert.equal(queue.liveReplyWindow(3.5, 4, false), 0.13, 'explicit false is the default');
  // Through liveView: the snapshot's own isRising flag is what gets passed, and the card
  // reads the same number from both the column and the corrected blob.
  const snapAt = (isRising: boolean) => JSON.stringify({ numComments: 4, commentVelocity: 1, ageHours: 0.5, isRising, createdAt: iso(3.5) });
  const rising = queue.liveView(bareRow({ age_hours: 0.5, created_at: iso(3), post_json: snapAt(true) }));
  assert.equal(rising.reply_window, 0.5, 'the live sort key');
  assert.equal(JSON.parse(rising.post_json!).replyWindow, 0.5, 'what the card renders');
  const plain = queue.liveView(bareRow({ age_hours: 0.5, created_at: iso(3), post_json: snapAt(false) }));
  assert.equal(plain.reply_window, 0.13, 'a non-rising twin still decays to nearly closed');
});

// --- The Inbox change key --------------------------------------------------------------
// The browser skips its rebuild when countNew is unchanged. A tick that adds one pick while
// one rendered row expires nets to the same per-kind counts — the Inbox kept the expired
// row and never showed the new one.

test("queue.countNew: 'newest' moves on every add, so an add-plus-expire that nets to the same counts still changes the key", () => {
  mkAccount('acc_cnt');
  // A row the next expiry pass will NOT touch yet: 3.9h old but still busy (40 comments →
  // ~10/h, above the quiet-aging cutoff), so only the 4h age cap can remove it.
  insertRow('q_cnt_old', 'acc_cnt', { queuedH: 3.8, ageHours: 0.1, replyWindow: 0.97, snap: { numComments: 40, ageHours: 0.1, createdAt: iso(3.9) } });
  const before = queue.countNew();
  assert.equal(status('q_cnt_old'), 'new', 'the rendered row is still live at the first read');
  assert.equal(typeof before.newest, 'string', 'the latest new row is reported as its created_at');
  // The tick: the old row ages past the reply window (expireStale flips it on the next
  // read) while a fresh pick is added in the same breath.
  db.prepare('UPDATE queue SET post_json = ? WHERE id = ?').run(JSON.stringify({ numComments: 40, ageHours: 0.1, createdAt: iso(4.5) }), 'q_cnt_old');
  const added = queue.add({ accountId: 'acc_cnt', platform: 'reddit', kind: 'opportunity', targetRef: 't3_cntnew', draftText: 'd', postJson: JSON.stringify({ numComments: 1, createdAt: iso(0.1) }) })!;
  const after = queue.countNew();
  assert.equal(status('q_cnt_old'), 'expired');
  assert.equal(after.total, before.total, 'one out, one in: the counts the browser used to compare are identical');
  assert.equal(after.opportunities, before.opportunities);
  assert.equal(after.replies, before.replies);
  assert.notEqual(after.newest, before.newest, 'but the key still changes');
  const addedAt = (db.prepare('SELECT created_at FROM queue WHERE id = ?').get(added) as { created_at: string }).created_at;
  assert.equal(after.newest, addedAt, 'newest is the MAX(created_at) among new rows — the pick just added');
});

// --- The human edit rides with the machine draft ----------------------------------------
// Save-to-Inbox keeps draft_text as the MACHINE draft (so how the human rewrote it stays a
// learning signal) and stores the human's edit in post_json.edited; liveView surfaces it.

test("queue.liveView: surfaces the snapshot's 'edited' as a top-level field, null when absent, without disturbing the blob's other keys", () => {
  const withEdit = queue.liveView(bareRow({ draft_text: 'machine', post_json: JSON.stringify({ numComments: 3, createdAt: iso(1), edited: 'x', dup: { pct: 40 } }) }));
  assert.equal(withEdit.edited, 'x');
  assert.equal(withEdit.draft_text, 'machine', 'the machine draft is untouched');
  const blob = JSON.parse(withEdit.post_json!);
  assert.equal(blob.edited, 'x', 'still in the blob too — nothing else about the shape moved');
  assert.deepEqual(blob.dup, { pct: 40 }, 'unknown keys preserved, as for dup / angle');
  const without = queue.liveView(bareRow({ post_json: JSON.stringify({ numComments: 3, createdAt: iso(1) }) }));
  assert.equal(without.edited, null);
  // No age basis at all (no createdAt, no age_hours): the live-window branch is skipped but
  // the edit is still read — it does not depend on time.
  const ageless = queue.liveView(bareRow({ age_hours: null, post_json: JSON.stringify({ edited: 'y' }) }));
  assert.equal(ageless.edited, 'y');
  assert.equal(queue.liveView(bareRow({ post_json: null })).edited, null, 'no snapshot');
  assert.equal(queue.liveView(bareRow({ post_json: '{not json' })).edited, null, 'unparseable snapshot');
  assert.equal(queue.liveView(bareRow({ post_json: JSON.stringify({ edited: 7 }) })).edited, null, 'only a string counts as an edit');
});

// --- The cross-account index -----------------------------------------------------------

// --- The burial line scales with the sub ------------------------------------------------
// The Radar scales "crowded" to the subreddit (saturatedAbove: 80 sub-blind, up to 240 with
// a baseline) and stores the line it judged the post against as the snapshot's crowdAbove.
// The Inbox buried on a fixed 120: a busy sub's pick chosen at 130 comments was drafted and
// then expired on the very next Inbox read.

test("queue.isBuried / buriedAboveFor: the crowd closer takes the row's line; age and quiet-aging do not move", () => {
  assert.equal(queue.isBuried(130, 1.5), true, 'the sub-blind default is still 120');
  assert.equal(queue.isBuried(130, 1.5, 240), false, 'a busy sub calls 130 mid-thread');
  assert.equal(queue.isBuried(250, 1.5, 240), true, 'the scaled line still closes');
  assert.equal(queue.isBuried(10, 5, 1000), true, 'the 4h age cap is not a crowd rule');
  assert.equal(queue.isBuried(5, 3, 1000), true, 'nor is quiet-aging');
  const line = (snap: unknown) => queue.buriedAboveFor({ post_json: typeof snap === 'string' ? snap : JSON.stringify(snap) });
  assert.equal(line({ crowdAbove: 160 }), 240, "1.5× the Radar's line — the old 120/80 ratio");
  assert.equal(line({ crowdAbove: 80 }), 120, 'a sub-blind pick lands on the old number exactly');
  assert.equal(line({ crowdAbove: 240 }), 360);
  assert.equal(line({ numComments: 5 }), 120, 'a row written before crowdAbove existed keeps 120');
  assert.equal(queue.buriedAboveFor({ post_json: null }), 120);
  assert.equal(line('{not json'), 120);
  assert.equal(line({ crowdAbove: 0 }), 120, 'zero is no line');
  assert.equal(line({ crowdAbove: 'x' }), 120, 'nor is a string');
});

test("queue.expireStale: buries on the snapshot's scaled line, and never crowd-expires a row the Radar picked past that line", () => {
  mkAccount('acc_crowd');
  // Scanned at 1.5h with 100 comments doing 30/h; the post is 2.5h old now → projected 130.
  const snap = (over: object) => ({ numComments: 100, commentVelocity: 30, ageHours: 1.5, createdAt: iso(2.5), ...over });
  insertRow('q_cr_scaled', 'acc_crowd', { queuedH: 1, ageHours: 1.5, replyWindow: 0.6, snap: snap({ crowdAbove: 160 }) }); // line 240
  insertRow('q_cr_blind', 'acc_crowd', { queuedH: 1, ageHours: 1.5, replyWindow: 0.6, snap: snap({}) }); //                 line 120
  insertRow('q_cr_scaled_full', 'acc_crowd', { queuedH: 1, ageHours: 1.5, replyWindow: 0.6, snap: snap({ numComments: 200, commentVelocity: 60, crowdAbove: 160 }) }); // 260 > 240
  // The Radar picked these KNOWING the count was already past the line (130 > 120): the
  // projection adds nothing the pick did not have, so only the age cap may remove them.
  insertRow('q_cr_picked', 'acc_crowd', { queuedH: 1, ageHours: 1.5, replyWindow: 0.6, snap: snap({ numComments: 130 }) });
  insertRow('q_cr_picked_legacy', 'acc_crowd', { queuedH: 1, ageHours: 1.5, replyWindow: 0.6, snap: { numComments: 130, ageHours: 1.5, createdAt: iso(2.5) } });
  insertRow('q_cr_picked_old', 'acc_crowd', { queuedH: 3, ageHours: 1.5, replyWindow: 0.6, snap: snap({ numComments: 130, createdAt: iso(4.5) }) });
  queue.expireStale();
  assert.equal(status('q_cr_scaled'), 'new', "130 projected in a sub whose line is 240 is mid-thread — the Radar's own call");
  assert.equal(status('q_cr_blind'), 'expired', 'the same snapshot without a stored line is judged on the sub-blind 120');
  assert.equal(status('q_cr_scaled_full'), 'expired', 'the scaled line still closes when the projection crosses it');
  assert.equal(status('q_cr_picked'), 'new', 'picked at 130 against 120: the projection cannot second-guess the pick');
  assert.equal(status('q_cr_picked_legacy'), 'new', 'a no-velocity row is judged on its scan count — the same rule protects it');
  assert.equal(status('q_cr_picked_old'), 'expired', 'but the age cap still applies to every row');
});

test("queue.liveView: 'saturated' and 'may be crowded' judge against the snapshot's crowdAbove, not a fixed 80", () => {
  // Trusted snapshot projecting 130: crowded on the sub-blind 80, mid-thread on a 160 line.
  const trusted = (over: object) => JSON.stringify({ numComments: 100, commentVelocity: 30, ageHours: 1.5, createdAt: iso(2.5), ...over });
  const busySub = JSON.parse(queue.liveView(bareRow({ age_hours: 1.5, created_at: iso(1), post_json: trusted({ crowdAbove: 160 }) })).post_json!);
  assert.equal(busySub.projectedComments, 130);
  assert.equal(busySub.saturated, false, "the Radar called this open; the card must not badge it 'saturating'");
  assert.equal(busySub.crowdAbove, 160, 'the line rides through the corrected blob');
  const blind = JSON.parse(queue.liveView(bareRow({ age_hours: 1.5, created_at: iso(1), post_json: trusted({}) })).post_json!);
  assert.equal(blind.saturated, true, 'the same numbers on a sub-blind row do');
  // Young snapshot whose face-value pace projects 110: "may be crowded" on 80, not on 160.
  const young = (over: object) => JSON.stringify({ numComments: 10, commentVelocity: 100, ageHours: 0.1, createdAt: iso(1.1), ...over });
  assert.equal(queue.liveView(bareRow({ created_at: iso(1), post_json: young({ crowdAbove: 160 }) })).mayBeCrowded, false);
  assert.equal(queue.liveView(bareRow({ created_at: iso(1), post_json: young({}) })).mayBeCrowded, true);
});

test("queue.refreshSnapshot: a re-check keeps the pick's crowdAbove — a single-post read has no sub baseline to replace it with", () => {
  mkAccount('acc_rcc');
  insertRow('q_rcc', 'acc_rcc', { queuedH: 0.5, ageHours: 1.5, replyWindow: 0.6, snap: { ref: 't3_rcc', numComments: 100, commentVelocity: 30, ageHours: 1.5, createdAt: iso(2), crowdAbove: 160 } });
  // The live read reports the sub-blind 80 (and 140 comments — past the sub-blind 120).
  queue.refreshSnapshot('q_rcc', { numComments: 140, ageHours: 2, commentVelocity: 20, replyWindow: 0.4, saturated: false, createdAt: iso(2), crowdAbove: 80 });
  assert.equal(JSON.parse(queue.getById('q_rcc')!.post_json!).crowdAbove, 160, 'the line is a property of the pick, not of the re-check');
  assert.equal(queue.buriedAboveFor(queue.getById('q_rcc')!), 240);
  queue.expireStale();
  assert.equal(status('q_rcc'), 'new', 'so the refreshed row (140 on a 240 line) survives the next pass instead of expiring on 120');
  queue.refreshSnapshot('q_rcc', { numComments: 141, ageHours: 2, replyWindow: 0.4 });
  assert.equal(JSON.parse(queue.getById('q_rcc')!.post_json!).crowdAbove, 160, 'a read that offers no line leaves it alone too');
  // A row that never had a line takes whatever the read offers — the only source it has.
  insertRow('q_rcc_legacy', 'acc_rcc', { queuedH: 0.5, ageHours: 1.5, replyWindow: 0.6, snap: { ref: 't3_rcl', numComments: 20, commentVelocity: 5, ageHours: 1.5, createdAt: iso(2) } });
  queue.refreshSnapshot('q_rcc_legacy', { numComments: 22, ageHours: 2, replyWindow: 0.4, crowdAbove: 80 });
  assert.equal(JSON.parse(queue.getById('q_rcc_legacy')!.post_json!).crowdAbove, 80);
});
