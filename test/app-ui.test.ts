import './env.setup.js'; // MUST be first — sets DB_PATH/MOCK before modules evaluate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { db } from '../src/db.js';
import * as queue from '../src/queue.js';

// public/app.js is a zero-build browser script with boot() at the bottom, so it can't be
// imported. The pure helpers under test are top-level `function NAME(` declarations;
// pull each out by brace-matching and evaluate them together. If one is renamed or turned
// into an arrow, this fails loudly at the search — never silently tests a stale copy.
const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'app.js'), 'utf8');
function fnSource(name: string): string {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `public/app.js has no top-level function ${name}`);
  // The body brace is the first `{` AFTER the parameter list closes — a default like
  // `extras = {}` sits inside the parens and would otherwise end the match at once.
  let i = src.indexOf('(', start);
  for (let parens = 0; i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')' && --parens === 0) break;
  }
  let depth = 0;
  i = src.indexOf('{', i);
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) break;
  }
  return src.slice(start, i + 1);
}
type Count = { total?: number; opportunities?: number; replies?: number; newest?: string | null };
type Claude = { queued?: number; running?: number; human?: { queued?: number; running?: number }; background?: { queued?: number; running?: number } } | undefined;
const ui = new Function(
  ['countKey', 'queueListKey', 'pendingText', 'radarPickPayload'].map(fnSource).join('\n') + '\nreturn { countKey, queueListKey, pendingText, radarPickPayload };',
)() as {
  countKey: (c: Count) => string;
  queueListKey: (items: { kind?: string; created_at?: string }[]) => string;
  pendingText: (claude: Claude, own?: { ahead: number; total: number }) => string;
  radarPickPayload: (r: Record<string, unknown>, editorText: string) => { draftText: string; edited: string | undefined };
};

// --- Inbox rebuild gate: countKey on both sides ---------------------------------------
// The server's queue event carries `newest` (MAX(created_at) of status='new'). An add and
// an expiry in the same sweep net to the same three counts, so without it the Inbox
// decided "nothing changed" and the new row never showed until the next event.

test('countKey: newest is part of the key; an older server without it still keys', () => {
  const base = { total: 3, opportunities: 2, replies: 1, newest: '2026-09-15T10:00:00.000Z' };
  assert.equal(ui.countKey(base), '3|2|1|2026-09-15T10:00:00.000Z');
  assert.notEqual(ui.countKey(base), ui.countKey({ ...base, newest: '2026-09-15T11:00:00.000Z' }));
  assert.equal(ui.countKey({ total: 3, opportunities: 2, replies: 1 }), '3|2|1|');
  assert.equal(ui.countKey({ ...base, newest: null }), '3|2|1|');
});

test('queueListKey: the key of the UNFILTERED rendered list equals the event key for the same rows', () => {
  const rows = [
    { id: 'a', kind: 'reply', created_at: '2026-09-15T09:00:00.000Z' },
    { id: 'b', kind: 'opportunity', created_at: '2026-09-15T11:00:00.000Z' },
    { id: 'c', kind: 'opportunity', created_at: '2026-09-15T10:00:00.000Z' },
  ];
  assert.equal(ui.queueListKey(rows), ui.countKey({ total: 3, opportunities: 2, replies: 1, newest: '2026-09-15T11:00:00.000Z' }));
  // The regression: one row expired, one arrived — same three counts, a different newest.
  const after = [rows[1]!, rows[2]!, { id: 'd', kind: 'reply', created_at: '2026-09-15T12:00:00.000Z' }];
  assert.notEqual(ui.queueListKey(after), ui.queueListKey(rows));
  assert.equal(ui.queueListKey([]), ui.countKey({ total: 0, opportunities: 0, replies: 0, newest: null }));
});

test('queueListKey ↔ countNew: the rendered /queue rows and the SSE event agree on the real module', () => {
  db.prepare("INSERT INTO accounts (id, platform, handle, persona, status, created_at) VALUES ('ui-a', 'reddit', 'u/t', '', 'connected', ?)").run(new Date().toISOString());
  const iso = (minAgo: number) => new Date(Date.now() - minAgo * 60000).toISOString();
  const ins = db.prepare("INSERT INTO queue (id, account_id, platform, kind, subreddit, title, status, created_at) VALUES (?, 'ui-a', 'reddit', ?, 'x', 't', ?, ?)");
  ins.run('ui-q1', 'opportunity', 'new', iso(30));
  ins.run('ui-q2', 'reply', 'new', iso(5));
  ins.run('ui-q3', 'opportunity', 'dismissed', iso(1)); // not 'new': in neither the list nor the count
  const event = queue.countNew();
  assert.equal(typeof event.newest, 'string', 'the event carries newest as a created_at string'); // the client keys on it
  assert.equal(ui.queueListKey(queue.listNew({ interleaveAccounts: true })), ui.countKey(event));
  // A newer 'new' row lands: the event key moves, and so does the list key — to the same value.
  ins.run('ui-q4', 'opportunity', 'new', iso(0));
  assert.notEqual(ui.countKey(queue.countNew()), ui.countKey(event));
  assert.equal(ui.queueListKey(queue.listNew()), ui.countKey(queue.countNew()));
});

// --- pendingLabel: only the human lane ----------------------------------------------
// /api/health's `claude` is { queued, running, human: { queued, running }, background:
// { queued, running } }; queued/running are the two lanes summed. A Rewrite never waits
// on the background sweep's drafts, so the label must read `human`.

test('pendingText: a busy background lane never shows up as a wait; older servers get the old text', () => {
  const busyBackground = { queued: 4, running: 1, human: { queued: 0, running: 1 }, background: { queued: 4, running: 0 } };
  assert.equal(ui.pendingText(busyBackground, { ahead: 0, total: 1 }), 'drafting…');
  assert.equal(ui.pendingText({ human: { queued: 0, running: 0 }, background: { queued: 3, running: 1 } }), '…');
  assert.equal(ui.pendingText({ queued: 3 }), 'queued behind 3 drafts', 'no human object: totals only');
  assert.equal(ui.pendingText({ queued: 1 }), 'queued behind 1 draft');
  assert.equal(ui.pendingText({ queued: 0 }), '…');
  assert.equal(ui.pendingText(undefined), '…');
});

test('pendingText: place in line is exact when every request in the lane is ours, a bound otherwise', () => {
  const lane = { human: { queued: 1, running: 1 } };
  assert.equal(ui.pendingText(lane, { ahead: 0, total: 2 }), 'drafting…', 'first of our two: the one running');
  assert.equal(ui.pendingText(lane, { ahead: 1, total: 2 }), 'queued — 1 ahead', 'second of our two');
  // A request we didn't register (Check angles, a second tab) is in the lane too: we can't
  // order ourselves against it, so the queue depth is what we can honestly claim.
  assert.equal(ui.pendingText({ human: { queued: 2, running: 1 } }, { ahead: 0, total: 1 }), 'queued — 2 ahead');
  assert.equal(ui.pendingText({ human: { queued: 0, running: 1 } }), 'drafting…', 'no own info: running alone is drafting');
  // Our tracker says 3 pending but the lane only holds 2 (one just finished): never claim
  // more ahead than the lane has.
  assert.equal(ui.pendingText({ human: { queued: 1, running: 1 } }, { ahead: 2, total: 3 }), 'queued — 1 ahead');
});

// --- Save-to-Inbox: the machine draft is the baseline ---------------------------------
// Sending the edited text AS draftText made the Inbox score the human's own Radar edit as
// "pasted through" (edit_ratio ~0). draftText is the machine draft; the edit is `edited`.

test('radarPickPayload: draftText is the MACHINE draft; the editor text rides as `edited` only when it differs', () => {
  const r = { targetRef: 't3_a', targetUrl: 'u', draft: 'machine text', post: { ref: 't3_a', subreddit: 'x' } };
  const same = ui.radarPickPayload(r, 'machine text');
  assert.equal(same.draftText, 'machine text');
  assert.equal(same.edited, undefined);
  assert.equal('edited' in JSON.parse(JSON.stringify(same)), false, 'undefined never reaches the wire');
  const edited = ui.radarPickPayload(r, 'my rewrite');
  assert.equal(edited.draftText, 'machine text');
  assert.equal(edited.edited, 'my rewrite');
  // A "N more posts scanned" save: no draft at all, and nothing to call an edit.
  const bare = ui.radarPickPayload({ post: { ref: 't3_b' }, targetRef: 't3_b', reason: '' }, '');
  assert.equal(bare.draftText, '');
  assert.equal(bare.edited, undefined);
  // Typed into an empty Radar box: baseline '' (all yours), and the text is the edit.
  const typed = ui.radarPickPayload({ post: { ref: 't3_c' }, targetRef: 't3_c' }, 'all mine');
  assert.equal(typed.draftText, '');
  assert.equal(typed.edited, 'all mine');
});

// --- Rebuilds that land while you type ----------------------------------------------
// The real handlers, run against a scripted page: the free identifiers each touches
// (document, state, api, render…) are supplied as fakes, so the assertions are about what
// the shipped function DOES, not about a copy of its logic.
function withGlobals<T>(names: string[], globals: Record<string, unknown>): T {
  const keys = Object.keys(globals);
  return new Function(...keys, names.map(fnSource).join('\n') + `\nreturn { ${names.join(', ')} };`)(...keys.map((k) => globals[k])) as T;
}
type FakeNode = { id: string; tag: string; classes: Set<string>; focused: number; scrolled: number; classList: { toggle(c: string, on: boolean): void }; focus(): void; scrollIntoView(): void };
function fakeCard(id: string): { id: string; node: FakeNode; actions: Record<string, () => void> } {
  const node: FakeNode = {
    id,
    tag: 'DIV',
    classes: new Set(),
    focused: 0,
    scrolled: 0,
    classList: { toggle: (c, on) => void (on ? node.classes.add(c) : node.classes.delete(c)) },
    focus: () => node.focused++,
    scrollIntoView: () => node.scrolled++,
  };
  return { id, node, actions: {} };
}
// A page whose focus is wherever the test puts it. `main` is the scroll container
// (tabindex=-1); `field` stands in for a draft textarea inside another card.
function fakePage(active: 'body' | 'main' | 'field' | 'button' | 'select' | 'none') {
  const body = { tagName: 'BODY' };
  const field = { tagName: 'TEXTAREA' };
  const button = { tagName: 'BUTTON' };
  const select = { tagName: 'SELECT' };
  const main = { tagName: 'MAIN', contains: (n: unknown) => n === field || n === button || n === select };
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const document = {
    body,
    activeElement: active === 'none' ? null : ({ body, main, field, button, select } as Record<string, unknown>)[active],
    addEventListener: (t: string, f: (e: unknown) => void) => void (listeners[t] = [...(listeners[t] || []), f]),
    removeEventListener: (t: string, f: (e: unknown) => void) => void (listeners[t] = (listeners[t] || []).filter((g) => g !== f)),
    contains: () => true,
  };
  return { document, $: (sel: string) => (sel === '#main' ? main : { classList: { contains: () => true } }), listeners, field, button };
}

test('cursorIndex: the same card by id, else its successor by index, else nothing', () => {
  const { cursorIndex } = withGlobals<{ cursorIndex: (cards: { id: string }[], id: unknown, index: unknown) => number }>(['cursorIndex'], {});
  const cards = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(cursorIndex(cards, 'b', 0), 1, 'id wins over index');
  assert.equal(cursorIndex(cards, 'gone', 1), 1, 'the card left: its successor now sits at the index');
  assert.equal(cursorIndex(cards, 'gone', 9), 2, 'clamped to the last card');
  assert.equal(cursorIndex(cards, '', 2), 2, "'' is what queueCursorLeaving writes — a real fallback, not 'nothing remembered'");
  assert.equal(cursorIndex(cards, null, 1), -1, 'nothing remembered');
  assert.equal(cursorIndex(cards, undefined, 1), -1);
  assert.equal(cursorIndex([], 'a', 0), -1, 'nothing to land on');
  assert.equal(cursorIndex(cards, 'gone', undefined), -1, 'no index to fall back to');
});

test('cursorTo: a quiet restore never takes focus from a field, a button or a select — j/k always do', () => {
  const run = (active: Parameters<typeof fakePage>[0], quiet: boolean) => {
    const page = fakePage(active);
    const { cursorTo } = withGlobals<{ cursorTo: (cards: unknown[], i: number, quiet: boolean) => void }>(['focusIsFree', 'cursorTo'], { document: page.document, $: page.$ });
    const cards = [fakeCard('a'), fakeCard('b')];
    cursorTo(cards, 1, quiet);
    return cards;
  };
  for (const active of ['field', 'button', 'select'] as const) {
    const cards = run(active, true);
    assert.equal(cards[1]!.node.focused, 0, `quiet restore with a ${active} focused: the ${active} keeps the keyboard`);
    assert.ok(cards[1]!.node.classes.has('kbactive'), 'the ring still marks the remembered card');
    assert.ok(!cards[0]!.node.classes.has('kbactive'));
    assert.equal(cards[1]!.node.scrolled, 0, 'quiet: the scroll restore owns the viewport');
  }
  for (const active of ['body', 'main', 'none'] as const) {
    const cards = run(active, true);
    assert.equal(cards[1]!.node.focused, 1, `quiet restore with ${active} focused: nothing to steal from, the card takes it`);
  }
  // A deliberate move (j/k) is the user asking for the card: focus + scroll, whatever had it.
  const moved = run('field', false);
  assert.equal(moved[1]!.node.focused, 1);
  assert.equal(moved[1]!.node.scrolled, 1);
});

test('attachQueueKeyboard: the restore after a rebuild leaves the caret in your draft; the next j takes the cursor', () => {
  // Typing in another card's draft when a rebuild (Re-check resolved, tab-back detect,
  // the 120s poll) re-attaches: the remembered card must NOT get focus, or the rest of the
  // sentence runs as verbs (x dismiss, m mark, c copy&open).
  const page = fakePage('field');
  const state: Record<string, unknown> = { view: 'queue', queueActiveId: 'b', queueActiveIndex: 1, queueKey: null };
  const { attachQueueKeyboard } = withGlobals<{ attachQueueKeyboard: (cards: unknown[], extras?: unknown) => void }>(['cursorIndex', 'focusIsFree', 'cursorTo', 'attachQueueKeyboard'], {
    document: page.document,
    $: page.$,
    state,
  });
  const cards = [fakeCard('a'), fakeCard('b'), fakeCard('c')];
  attachQueueKeyboard(cards);
  assert.deepEqual(
    cards.map((c) => c.node.focused),
    [0, 0, 0],
    'nothing focused: the draft keeps the keyboard',
  );
  assert.ok(cards[1]!.node.classes.has('kbactive'), 'the cursor is still remembered on b');
  assert.equal(state.queueActiveId, 'b');
  // Keys typed INTO the draft are ignored by the handler (they're prose), as before.
  const key = page.listeners.keydown!.at(-1)!;
  let dismissed = 0;
  cards[1]!.actions.dismiss = () => dismissed++;
  key({ key: 'x', target: page.field, preventDefault() {} });
  assert.equal(dismissed, 0, 'x typed in the draft is a letter, not a dismiss');
  // Out of the field, j is a deliberate move: focus + scroll onto c.
  key({ key: 'j', target: { tagName: 'DIV' }, preventDefault() {} });
  assert.equal(cards[2]!.node.focused, 1);
  assert.equal(state.queueActiveId, 'c');
  // The same restore with nothing focused (the torn-down list left focus on body): the
  // remembered card takes focus, so triage carries on where it was.
  const idle = fakePage('body');
  const st2: Record<string, unknown> = { view: 'queue', queueActiveId: 'gone', queueActiveIndex: 1, queueKey: null };
  const k2 = withGlobals<{ attachQueueKeyboard: (cards: unknown[]) => void }>(['cursorIndex', 'focusIsFree', 'cursorTo', 'attachQueueKeyboard'], { document: idle.document, $: idle.$, state: st2 });
  const cards2 = [fakeCard('a'), fakeCard('b')];
  k2.attachQueueKeyboard(cards2);
  assert.equal(cards2[1]!.node.focused, 1, 'the successor at the index takes the cursor and the focus');
  assert.equal(st2.queueActiveId, 'b');
});

test('Radar paint() delegates its cursor to the shared guarded helper — no direct focus() left', () => {
  // paint() is a closure inside renderRadar, so it can't be driven here; pin the wiring
  // instead: the only focus() in the Radar view goes through cursorTo (tested above).
  const radar = fnSource('renderRadar');
  assert.ok(radar.includes('cursorTo(cards, i, quiet)'), 'focusAt delegates to cursorTo');
  assert.ok(radar.includes('cursorIndex(cards, state.radarActiveId, state.radarActiveIndex)'), 'the restore uses the shared lookup');
  assert.ok(!/\.node\.focus\(/.test(radar), 'no card is focused directly — that is the regression');
  // A fresh scan and a different account start with no cursor: the old index would land
  // on an arbitrary card of a list you never triaged.
  const scan = radar.slice(radar.indexOf('async function doScan'));
  const clear = scan.indexOf('state.radarActiveId = null');
  assert.ok(clear >= 0 && clear < scan.indexOf('paint(data)'), 'doScan clears the cursor before painting the new list');
  assert.ok(radar.includes('state.radarCursorAcct !== acct.id'), 'switching accounts clears the cursor');
});

test('Inbox: every manual rebuild goes through the gated path (typing gate + caret restore), never load() directly', () => {
  const q = fnSource('renderQueue');
  assert.ok(q.includes('const reload = () => requestQueueRefresh();'), 'reload is the gated request');
  assert.ok(q.includes('queueCard(it, reload, drop)'), 'cards get the gated reload (Mark posted, Dismiss/Undo, Re-check, tab-back detect)');
  assert.ok(!q.includes('await load()'), 'no toolbar path (sweep, Detect posted, Dismiss all, Check angles) tears the list down directly');
  // The initial load is the one direct call left: nothing is on screen yet to protect.
  assert.equal((q.match(/^\s*load\(\);$/gm) || []).length, 1);
});

test('refreshBadge: the 120s poll rebuilds an open Inbox whose count moved (expiry never emits) — through the gate', async () => {
  const calls: string[] = [];
  const make = (view: string, key: unknown, count: Record<string, unknown>) => {
    const state = { view, queueCountKey: key };
    const { refreshBadge } = withGlobals<{ refreshBadge: () => Promise<void> }>(['countKey', 'refreshBadge'], {
      state,
      api: async () => count,
      applyBadge: (c: unknown) => calls.push('badge:' + JSON.stringify(c)),
      requestQueueRefresh: () => calls.push('refresh'),
    });
    return refreshBadge;
  };
  const c = { total: 2, opportunities: 1, replies: 1, newest: '2026-09-15T10:00:00.000Z' };
  calls.length = 0;
  await make('queue', '3|2|1|2026-09-15T10:00:00.000Z', c)(); // a row expired since the last render
  assert.deepEqual(calls, ['badge:' + JSON.stringify(c), 'refresh']);
  calls.length = 0;
  await make('queue', '2|1|1|2026-09-15T10:00:00.000Z', c)(); // exactly what's on screen
  assert.deepEqual(calls, ['badge:' + JSON.stringify(c)], 'same key: a rebuild would only tear down what you had focused');
  calls.length = 0;
  await make('radar', 'x', c)();
  assert.deepEqual(calls, ['badge:' + JSON.stringify(c)], 'not the Inbox: badge only');
  calls.length = 0;
  await make('queue', undefined, c)();
  assert.deepEqual(calls, ['badge:' + JSON.stringify(c)], 'no key yet: the first load is in flight and keys itself');
  calls.length = 0;
  const failing = withGlobals<{ refreshBadge: () => Promise<void> }>(['countKey', 'refreshBadge'], {
    state: { view: 'queue', queueCountKey: 'x' },
    api: async () => {
      throw new Error('down');
    },
    applyBadge: () => calls.push('badge'),
    requestQueueRefresh: () => calls.push('refresh'),
  });
  await failing.refreshBadge();
  assert.deepEqual(calls, [], 'a failed poll is silent, as before');
});

test("SSE 'accounts': reason:'pacing' only refetches the snapshot on Radar; a session change still re-renders; Accounts never mid-field", async () => {
  // Server payloads (src/server.ts): { account, reason: 'pacing' } after Mark posted /
  // tab-back detection / the scheduler's detect; { resuming: N } or { account } for a
  // session (re)connecting / settled. The handler reads `reason` and nothing else.
  const fired: { listeners: Record<string, (ev: { data: string }) => void> } = { listeners: {} };
  class FakeEventSource {
    constructor(_url: string) {}
    addEventListener(name: string, fn: (ev: { data: string }) => void) {
      fired.listeners[name] = fn;
    }
  }
  const run = async (view: string, payload: unknown, opts: { ops?: number; fieldFocused?: boolean } = {}) => {
    const calls: string[] = [];
    const state = { view, ops: opts.ops || 0, queueCountKey: 'k' };
    const { subscribeEvents } = withGlobals<{ subscribeEvents: () => void }>(['subscribeEvents'], {
      window: { EventSource: FakeEventSource },
      EventSource: FakeEventSource,
      state,
      loadAccounts: async () => {
        calls.push('loadAccounts');
      },
      render: () => calls.push('render'),
      requestQueueRefresh: () => calls.push('requestQueueRefresh'),
      mainFieldFocused: () => !!opts.fieldFocused,
      applyBadge: () => {},
      countKey: () => 'k',
    });
    subscribeEvents();
    fired.listeners.accounts!({ data: JSON.stringify(payload) });
    await new Promise((r) => setTimeout(r, 0)); // loadAccounts().then(...)
    return calls;
  };
  // The regression: Mark posted → pacing event → the whole Radar list torn down for a pill.
  assert.deepEqual(await run('radar', { account: 'a', reason: 'pacing' }), ['loadAccounts'], 'Radar + pacing: snapshot only, the pill reads it on its next paint');
  assert.deepEqual(await run('radar', { account: 'a' }), ['loadAccounts', 'render'], 'Radar + a session settled: the connect banner must flip');
  assert.deepEqual(await run('radar', { resuming: 2 }), ['loadAccounts', 'render'], 'Radar + boot-resume: "connecting…"');
  assert.deepEqual(await run('accounts', { account: 'a', reason: 'pacing' }), ['loadAccounts', 'render'], 'Accounts shows replies-today: a render is fine with no field in use');
  assert.deepEqual(await run('accounts', { account: 'a', reason: 'pacing' }, { fieldFocused: true }), ['loadAccounts'], 'Accounts + a focused field: never destroy it under the caret');
  assert.deepEqual(await run('accounts', { account: 'a' }, { fieldFocused: true }), ['loadAccounts'], 'same guard for a session change');
  assert.deepEqual(await run('queue', { account: 'a', reason: 'pacing' }), ['loadAccounts', 'requestQueueRefresh'], 'Inbox path unchanged: its own gated refresh');
  assert.deepEqual(await run('radar', { account: 'a' }, { ops: 1 }), ['loadAccounts'], 'an in-flight Rewrite is never torn down');
  assert.deepEqual(await run('respond', { account: 'a' }), ['loadAccounts'], 'other views: snapshot only, as before');
});

// --- Copy the user reads -----------------------------------------------------------------
type FakeEl = { tag: string; className?: string; title?: string; text: string };
const fakeEl = (tag: string, props: Record<string, string> = {}, ...kids: (string | FakeEl)[]): FakeEl => ({ tag, ...props, text: kids.map((k) => (typeof k === 'string' ? k : k.text)).join('') });


test("Inbox: the All view's round-robin order is explained, with the key the account pills actually start at", () => {
  const { interleaveHint } = withGlobals<{ interleaveHint: () => FakeEl }>(['interleaveHint'], { el: fakeEl });
  const hint = interleaveHint();
  assert.equal(hint.className, 'kbhint', 'the page’s help style');
  // acctSeg numbers the pills in render order and 'All' is pushed first, so key 1 is All
  // and the accounts run from 2. Promising "1–9 picks an account" made key 1 read as broken.
  assert.equal(hint.text, 'Alternating by account — press 2+ to see one account in its own order (1 is All).');
  assert.ok(fnSource('renderQueue').includes("acctSeg('all'"), 'All is a pill too, so it takes the first digit');
  const q = fnSource('renderQueue');
  assert.ok(q.includes("if (acct === 'all') rows.unshift(interleaveHint())"), 'shown only on the interleaved All view, only when the account pills are (>1 account)');
});
