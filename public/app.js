'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  // Skip undefined values. `title` and friends are non-nullable reflected DOMStrings, so
  // Object.assign-ing undefined stringifies it — a conditional `title: cond ? '…' :
  // undefined` shipped a tooltip reading literally "undefined". Dropping the key lets
  // callers write conditional props without a per-site ternary on the whole object.
  for (const [k, v] of Object.entries(props)) if (v !== undefined) n[k] = v;
  for (const k of kids) n.append(k?.nodeType ? k : document.createTextNode(k ?? ''));
  return n;
};

const state = { view: 'radar', accounts: [], platforms: [], selectedAccount: null };

// --- theme (system / light / dark) -------------------------------------------
function applyTheme(mode) {
  if (mode === 'system') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = mode;
  try {
    localStorage.setItem('op-theme', mode);
  } catch {
    /* storage unavailable — theme just won't persist */
  }
  document.querySelectorAll('#themeToggle button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
}
function initTheme() {
  let saved = 'system';
  try {
    saved = localStorage.getItem('op-theme') || 'system';
  } catch {
    /* ignore */
  }
  applyTheme(saved);
  document.querySelectorAll('#themeToggle button').forEach((b) => (b.onclick = () => applyTheme(b.dataset.mode)));
}

async function api(path, opts) {
  const res = await fetch('/api' + path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(msg, isErr = false, action = null) {
  const t = $('#toast');
  clearTimeout(toastTimer);
  t.replaceChildren(el('span', {}, msg));
  t.className = 'toast' + (isErr ? ' err' : '') + (action ? ' hasaction' : '');
  if (action) {
    const b = el('button', { className: 'toast-action' }, action.label || 'Undo');
    b.onclick = () => {
      clearTimeout(toastTimer);
      t.classList.add('hidden');
      action.fn();
    };
    t.append(b);
  }
  toastTimer = setTimeout(() => t.classList.add('hidden'), action || isErr ? 6000 : 3500);
}

let lastFocus = null;
let modalOnClose = null;
function openModal(node, onClose) {
  lastFocus = document.activeElement;
  modalOnClose = onClose || null;
  const card = $('#modalCard');
  card.replaceChildren(node);
  $('#modal').classList.remove('hidden');
  const f = card.querySelector('input, textarea, select, button, [href]');
  if (f) f.focus();
}
function closeModal() {
  $('#modal').classList.add('hidden');
  const cb = modalOnClose;
  modalOnClose = null;
  if (cb) cb();
  if (lastFocus && lastFocus.focus) lastFocus.focus();
}
$('#modal').addEventListener('click', (e) => {
  if (e.target === $('#modal')) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').classList.contains('hidden')) closeModal();
});

// --- data --------------------------------------------------------------------
async function loadAccounts() {
  const prev = state.connSnapshot || {};
  state.accounts = await api('/accounts');
  // A live account dropping to not-connected (window closed / session died) was only a
  // quiet pill you had to happen to notice — and background scans for it silently stop.
  // loadAccounts is the one place every refresh (SSE, poll, connect) funnels through, so
  // catch the connected→not transition here and say it loudly, from whatever tab you're on.
  const next = {};
  const firstLoad = !state.connSnapshot;
  for (const a of state.accounts) {
    next[a.id] = a.connected;
    if (!firstLoad && a.platform === 'reddit' && prev[a.id] === true && a.connected === false && !a.resuming) {
      toast(`⚠ ${a.handle} disconnected from Reddit — its browser window closed. Background scans for it are paused until you re-connect (Account → Connect).`, true);
    }
  }
  state.connSnapshot = next;
  renderRail();
}

function renderRail() {
  const box = $('#railAccounts');
  box.replaceChildren();
  if (!state.accounts.length) {
    box.append(el('div', { className: 'pill', style: 'padding:6px 9px' }, 'no accounts yet'));
    return;
  }
  for (const a of state.accounts) {
    const b = el(
      'button',
      { className: 'rail-acct' + (state.selectedAccount === a.id ? ' on' : '') },
      el('span', { className: 'pill' }, a.platform.slice(0, 4)),
      el('span', { className: 'h' }, a.handle),
    );
    b.onclick = () => {
      state.selectedAccount = a.id;
      state.view = 'radar';
      render();
    };
    box.append(b);
  }
}

// --- views -------------------------------------------------------------------
function viewHead(title, sub, action) {
  const h = el('div', { className: 'head' }, el('div', {}, el('h1', {}, title), sub ? el('p', {}, sub) : ''));
  if (action) h.append(action);
  return h;
}

const platformInfo = (p) => state.platforms.find((x) => x.platform === p);
const truncate = (s, n) => (s && s.length > n ? s.slice(0, n).trimEnd() + '…' : s || '');

function copyBtn(getText, label) {
  const b = el('button', { className: 'btn sm' }, label || 'Copy');
  b.onclick = async () => {
    try {
      await navigator.clipboard.writeText(getText());
      const o = b.textContent;
      b.textContent = 'Copied ✓';
      setTimeout(() => (b.textContent = o), 1500);
    } catch {
      toast('Copy failed — select the text and copy manually.', true);
    }
  };
  return b;
}

// In-app "mark posted" dialog (replaces native prompt/confirm). Resolves true if
// tracked, false if the user cancels/dismisses. FIRST tries to auto-detect the reply
// you actually posted (so no link to paste); only falls back to the manual dialog on
// a miss / stale match / offline. Auto-fills the URL from the clipboard as a backup.
// Only auto-record (skip the dialog) for a reply posted in the last 15 min — you click
// "Mark posted" right after posting, so a genuine match is fresh. A tight window guards
// against silently attaching an OLDER organic comment you left on the same thread (for a
// post-level target many of your comments share the parent) when the brand-new reply
// hasn't surfaced in the feed yet: older matches fall through to the confirm dialog.
const AUTO_RECORD_MAX_MIN = 15;
function markPosted(acct, info) {
  return new Promise((resolve) => {
    (async () => {
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };

      // Auto-detect: if this connected account already replied to the target, record
      // it immediately — no pasted link, no dialog. A recent match auto-records; an
      // older match pre-fills the dialog for confirmation; a miss/error falls through.
      let prefillUrl = '';
      if (acct && acct.connected && info.targetRef) {
        const detected = await Promise.race([
          api(`/accounts/${acct.id}/tracked/detect-one`, { method: 'POST', body: { targetRef: info.targetRef } }).catch(() => null),
          new Promise((r) => setTimeout(() => r(null), 8000)),
        ]);
        // Already tracked (e.g. the refocus reconcile in #7 recorded it) — say so and
        // stop, rather than falling through to the dialog and creating a duplicate row.
        if (detected && detected.alreadyTracked) {
          done(true);
          toast('Already tracked ✓');
          return;
        }
        if (detected && detected.found) {
          if (detected.agoMin <= AUTO_RECORD_MAX_MIN) {
            try {
              const r = await api(`/accounts/${acct.id}/tracked`, {
                method: 'POST',
                body: { ...info, yourRef: detected.yourRef, yourUrl: detected.yourUrl, postedText: detected.postedText || info.postedText },
              });
              done(true);
              toast(r.monitored ? `Detected your reply (${detected.agoMin || 0}m ago) — tracking ✓` : 'Detected & recorded ✓');
              return;
            } catch {
              /* fall through to the manual dialog */
            }
          } else {
            prefillUrl = detected.yourUrl || ''; // older match — let the user confirm
          }
        }
      }

      // Manual dialog (detection missed / stale / offline).
      let clip = '';
      try {
        clip = (await navigator.clipboard.readText()) || '';
      } catch {
        /* clipboard read blocked */
      }
      const looksLike = /reddit\.com\/r\/[^\s]+\/comments\/[^\s]+\/[^\s]+/.test(clip);
      const urlInput = el('input', { value: prefillUrl || (looksLike ? clip.trim() : ''), placeholder: 'https://www.reddit.com/r/…/comments/… (optional)' });
      const save = el('button', { className: 'btn primary' }, 'Save & track');
      const recordOnly = el('button', { className: 'btn ghost' }, 'Record without link');
      async function submit(withUrl) {
        save.disabled = recordOnly.disabled = true;
        try {
          const r = await api(`/accounts/${acct.id}/tracked`, {
            method: 'POST',
            body: { ...info, yourUrl: withUrl ? urlInput.value.trim() : '' },
          });
          done(true);
          closeModal();
          toast(r.monitored ? 'Marked — tracking its upvotes ✓' : 'Marked (no link, so not monitored).');
        } catch (e) {
          toast(e.message, true);
          save.disabled = recordOnly.disabled = false;
        }
      }
      save.onclick = () => submit(true);
      recordOnly.onclick = () => submit(false);
      urlInput.onkeydown = (e) => {
        if (e.key === 'Enter') submit(true);
      };
      openModal(
        el(
          'div',
          {},
          el('h2', {}, 'Mark posted'),
          el('div', { className: 'help', style: 'margin-bottom:12px' }, prefillUrl ? 'Found a reply you posted on this thread — confirm the link to track its upvotes and replies, or record without a link.' : 'Paste your posted comment/post URL to track its upvotes and replies over time — or record without a link. This powers the learning loop.'),
          el('div', { className: 'field' }, el('label', {}, 'Your comment / post URL'), urlInput),
          el('div', { className: 'modal-foot' }, el('span', { className: 'guard-line' }, 'tracking is optional'), el('div', { className: 'actions' }, el('button', { className: 'btn ghost', onclick: closeModal }, 'Cancel'), recordOnly, save)),
        ),
        () => done(false),
      );
    })();
  });
}

function sparkline(samples) {
  if (!samples || samples.length < 2) return el('span', { className: 'guard-line' }, samples && samples.length ? '1 sample so far' : 'no samples yet — Refresh performance');
  const scores = samples.map((s) => s.score);
  const max = Math.max(...scores, 1);
  const min = Math.min(...scores, 0);
  const w = 130, hh = 26, n = scores.length;
  const pts = scores
    .map((v, i) => {
      const x = (i / (n - 1)) * (w - 2) + 1;
      const y = hh - 1 - ((v - min) / (max - min || 1)) * (hh - 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', w);
  svg.setAttribute('height', hh);
  svg.setAttribute('viewBox', `0 0 ${w} ${hh}`);
  const poly = document.createElementNS(ns, 'polyline');
  poly.setAttribute('points', pts);
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke', 'var(--accent)');
  poly.setAttribute('stroke-width', '1.5');
  svg.appendChild(poly);
  return svg;
}

// Only the activity-hours line survives here. "Best reply hours" averaged a handful of
// your own upvotes with no N floor (one +2 comment crowned 3pm), and the server no
// longer sends it. Active hours measure the SUBREDDIT — fresh posts per scan — and are
// only a comparison once scans span >= 3 distinct hours; below that it's a record of
// when you happen to scan, so say nothing rather than something misleading.
function timingLine(timing) {
  const active = (timing && timing.activeHours) || [];
  if (active.length < 3) return null;
  const fmt = (h) => `${((h + 11) % 12) + 1}${h < 12 ? 'am' : 'pm'}`;
  return el('div', { className: 'guard-line', style: 'margin:2px 2px 10px' }, `⏱ Timing (observed from your scans): of the hours you scan, you tend to see the most fresh posts around ${active.map((a) => fmt(a.hour)).join(', ')}`);
}
// Post age for a pill. Sub-6-minute posts read "just now" — "0h old" was a literal
// truth that looked like a bug.
function ageLabel(h) {
  if (typeof h !== 'number') return '';
  return h < 0.1 ? 'just now' : h + 'h old';
}
// Handles are stored as "u/name" (connect writes the prefix) but some paths carry a
// bare name; render either as exactly one "u/".
function uName(h) {
  return 'u/' + String(h || '').replace(/^u\//, '');
}

// --- engagement-signal UI helpers -------------------------------------------
// Pre-copy "AI smell" linter (A9): flag the tells that get replies removed/downvoted.
// ONE rule table: the server's TELL_RULES (src/linter.ts) is fetched once at boot from
// /api/lint-rules and compiled here, so the browser and the server can't disagree about
// what a tell is — the hand-synced mirror this used to be drifted every time a rule
// changed. The inline list is ONLY the fallback for when that fetch fails (server down
// mid-reload); it is not a second source of truth, so don't add rules here — add them
// server-side and they arrive on the next load.
const AI_TELLS_FALLBACK = [
  { re: /—/g, label: 'em dash' },
  { re: /\bit'?s not (just|only|about)\b[^.?!]*,?\s*it'?s\b/gi, label: '“it’s not X, it’s Y”' },
  { re: /\b(delve|tapestry|meticulous|nuanced?|underscore|testament|realm|landscape|beacon|multifaceted|paradigm)\b/gi, label: 'AI vocab' },
  { re: /\b(in conclusion|moreover|furthermore|firstly|secondly|at the end of the day|that said)\b/gi, label: 'transition scaffolding' },
  { re: /\*\*[^*]+\*\*/g, label: 'bold' },
  { re: /^\s*[-*] .+(\n\s*[-*] .+){2,}/gm, label: 'bullet list' },
  { re: /\b(great question|great point|absolutely!?|i completely agree|happy to help|thanks for sharing|hope this helps|feel free to|best of luck|solid choice|game-?changer)\b/gi, label: 'generic filler' },
];
let AI_TELLS = AI_TELLS_FALLBACK;
async function loadLintRules() {
  try {
    const r = await api('/lint-rules');
    const compiled = [];
    for (const rule of (r && r.rules) || []) {
      try {
        compiled.push({ re: new RegExp(rule.source, rule.flags || 'g'), label: rule.label });
      } catch {
        /* one malformed rule must not take the whole linter down — skip it, keep the rest */
      }
    }
    if (compiled.length) AI_TELLS = compiled;
  } catch {
    /* offline / older server — the inline fallback stands for this page load */
  }
}
function aiLint(text) {
  const s = String(text || '');
  const hits = [];
  const seen = new Set();
  for (const t of AI_TELLS) {
    const n = (s.match(t.re) || []).length;
    if (n) {
      hits.push(t.label + (n > 1 ? ` ×${n}` : ''));
      seen.add(t.label);
    }
  }
  // Distributional tells the word table can't express as a single regex. Each yields to
  // a same-labelled server rule if one ever arrives, so nothing can double-fire.
  if (!seen.has('rule-of-three') && /\b[\w'-]+, [\w'-]+,? and [\w'-]+\b/.test(s)) hits.push('rule-of-three');
  if (!seen.has('even sentence lengths')) {
    const sents = s.split(/[.!?]+(?:\s|$)/).map((x) => x.trim()).filter(Boolean);
    if (sents.length >= 4) {
      const lens = sents.map((x) => x.split(/\s+/).length);
      const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
      const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length);
      if (mean > 6 && sd / mean < 0.35) hits.push('even sentence lengths');
    }
  }
  return hits;
}
function lintLine(text) {
  const hits = aiLint(text);
  // NOT "reads clean" — this is a surface denylist (em dash, AI vocab, rule-of-three…),
  // so a bland, stance-free, perfectly-AI draft with none of those tokens passes it. A
  // green "clean" would assert human when it can't know that (and imply a removal-safety
  // it has no view into). Say what it actually checked: no obvious tells, still your read.
  return hits.length
    ? el('div', { className: 'lint warn', title: 'These are common AI giveaways — the check is surface-level, so passing it is not proof a draft reads human.' }, '⚠ AI tells: ' + hits.join(', ') + ' — worth editing before you paste')
    : el('div', { className: 'lint ok', title: 'No common AI tells matched — but this only checks surface patterns, not whether it genuinely sounds like you. Give it a read before posting.' }, 'no obvious tells found — still read it');
}
// Hours -> a short human duration. Sub-hour matters here: the reply window closes at
// 4h, so "waiting 12m" and "waiting 3h" are different situations.
function fmtDur(h) {
  if (!(h >= 0)) return '?';
  if (h < 1) return Math.max(1, Math.round(h * 60)) + 'm';
  if (h < 24) return Math.round(h * 10) / 10 + 'h';
  return Math.round(h / 24) + 'd';
}

function accountChip(acct) {
  return el('span', { className: 'acct-chip', title: 'This draft is for ' + (acct.handle || 'this account') + ' — post it while logged in as this account.' }, '👤 ' + (acct.handle || 'account'));
}
// Open a Reddit URL in the account's own logged-in browser window (so you always land
// in the right session) and bring it to front.
// Falls back to a normal browser tab if that account isn't connected.
async function openInAccount(acct, url) {
  if (!url) return;
  try {
    await api(`/accounts/${acct.id}/reddit/open`, { method: 'POST', body: { url } });
  } catch {
    window.open(url, '_blank', 'noreferrer');
  }
}
function openAccountBtn(acct, url, label) {
  const b = el('button', { className: 'btn sm ghost' }, label || 'Open');
  b.onclick = () => openInAccount(acct, url);
  return b;
}

// After "Copy & open" you leave for Reddit, post, and nothing pulled you back to
// reconcile — the old toast told you to hunt for a comment URL that Mark-posted already
// auto-detects. Instead: remember what you're about to post, and when you tab BACK
// (reconcileAwaitingPosts on refocus) silently check if the reply landed and record it.
// This is the same detect the manual dialog does, moved to the moment you actually return.
function awaitPost(acct, info, onPosted) {
  if (!acct || !acct.id || !info || !info.targetRef) return;
  state.awaitingPosts = state.awaitingPosts || [];
  const key = acct.id + '|' + info.targetRef;
  state.awaitingPosts = state.awaitingPosts.filter((e) => e.key !== key); // refresh, don't duplicate
  state.awaitingPosts.push({ key, acctId: acct.id, info, onPosted, at: Date.now(), tries: 0 });
  if (state.awaitingPosts.length > 20) state.awaitingPosts = state.awaitingPosts.slice(-20);
}

let reconciling = false;
let lastReconcileAt = 0;
async function reconcileAwaitingPosts() {
  if (reconciling || !(state.awaitingPosts && state.awaitingPosts.length)) return;
  // Rapid alt-tabbing fires focus+visibilitychange repeatedly; each pass is a Reddit
  // read per awaiting item, so throttle to once per 10s. The genuine "I posted, came
  // back" case is well inside that; the pending item just waits for the next return.
  if (Date.now() - lastReconcileAt < 10_000) return;
  lastReconcileAt = Date.now();
  reconciling = true;
  try {
    const acctById = new Map((state.accounts || []).map((a) => [a.id, a]));
    for (const e of [...state.awaitingPosts]) {
      const drop = () => (state.awaitingPosts = state.awaitingPosts.filter((x) => x !== e));
      // Stop reading forever for something never posted: age it out at 45 min / 12 tries.
      if (Date.now() - e.at > 45 * 60_000 || e.tries > 12) {
        drop();
        continue;
      }
      const acct = acctById.get(e.acctId);
      if (!acct || !acct.connected) continue; // no session to detect through — try next return
      e.tries++;
      let d;
      try {
        // sinceMs = when Copy was clicked. The server refuses to call a comment older than
        // the draft "your posted version of it" — without this, an unrelated comment you'd
        // left on the same post hours earlier got recorded (and learned from) as ours.
        d = await api(`/accounts/${e.acctId}/tracked/detect-one`, { method: 'POST', body: { targetRef: e.info.targetRef, sinceMs: e.at } });
      } catch {
        continue; // transient read failure — retry on the next refocus
      }
      if (d && d.alreadyTracked) {
        drop();
        try {
          e.onPosted && e.onPosted();
        } catch {
          /* card gone */
        }
        continue;
      }
      if (d && d.older) {
        // An older comment of yours is on this thread, not the one you just copied. Never
        // auto-record it — keep waiting for the new reply, and tell you ONCE so a manual
        // Mark posted can confirm if it really was the one.
        if (!e.olderNotified) {
          e.olderNotified = true;
          const url = d.yourUrl;
          toast(`Found an older comment of yours on this thread (${d.agoMin != null ? fmtDur(d.agoMin / 60) + ' ago' : 'earlier'}) — Mark posted to confirm`, false, url ? { label: 'Open it', fn: () => openInAccount(acct, url) } : null);
        }
        continue;
      }
      if (d && d.found) {
        try {
          await api(`/accounts/${e.acctId}/tracked`, { method: 'POST', body: { ...e.info, yourRef: d.yourRef, yourUrl: d.yourUrl, postedText: d.postedText || e.info.postedText } });
          drop();
          try {
            e.onPosted && e.onPosted();
          } catch {
            /* card gone */
          }
          toast(`Detected your reply in r/${e.info.subreddit || '?'} — tracked ✓`);
          requestQueueRefresh();
          refreshBadge();
        } catch {
          /* record failed — leave it; a manual Mark posted still works */
        }
      }
      // found:false → not posted yet; keep it for the next time you come back.
    }
  } finally {
    reconciling = false;
  }
}
// Outcome rate (B5): upvotes per hour since posting — a ratio, not a vanity total.
function upvoteRate(t) {
  if (!t.your_ref || !t.posted_at) return '';
  const hrs = (Date.now() - new Date(t.posted_at).getTime()) / 3.6e6;
  if (hrs < 0.5 || (t.last_score || 0) <= 1) return '';
  return (t.last_score / hrs).toFixed(1) + '▲/h';
}
// Tiny, safe Reddit-markdown preview (B8): escape first, then a few inline rules.
function mdPreview(text) {
  let s = String(text || '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  s = s
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^&gt; ?(.*)$/gm, '<blockquote>$1</blockquote>')
    .replace(/\n/g, '<br>');
  const box = el('div', { className: 'md-preview' });
  box.innerHTML = s;
  return box;
}
// A draft editor with live lint, a markdown-preview toggle, and an "unreviewed"
// state that clears once you edit it (B4/B8/A9).
function draftEditor(initial, label, onEdit) {
  const wrap = el('div', { className: 'draft-wrap unreviewed' });
  const ta = el('textarea', { value: initial || '' });
  let lint = lintLine(initial || '');
  const preview = el('div', { style: 'display:none' });
  const toggle = el('button', { className: 'btn xs ghost', type: 'button' }, '👁 Preview');
  let showing = false;
  toggle.onclick = () => {
    showing = !showing;
    if (showing) {
      preview.replaceChildren(mdPreview(ta.value));
      preview.style.display = '';
      ta.style.display = 'none';
      toggle.textContent = '✎ Edit';
    } else {
      preview.style.display = 'none';
      ta.style.display = '';
      toggle.textContent = '👁 Preview';
    }
  };
  const setLint = () => lint.replaceWith((lint = lintLine(ta.value)));
  ta.oninput = () => {
    wrap.classList.remove('unreviewed'); // editing = reviewed
    setLint();
    if (onEdit) onEdit(ta.value); // persist edits so a re-render doesn't lose them
  };
  const labelEl = el('span', { className: 'guard-line' }, label || 'Suggested reply — edit, then copy');
  wrap.append(el('div', { className: 'draft-toolbar' }, labelEl, toggle), ta, preview);
  const lintHost = el('div', {});
  lintHost.append(lint);
  wrap.append(lintHost);
  // set(v): update text programmatically (rewrite / clean-up) and refresh lint.
  const set = (v) => {
    ta.value = v;
    setLint();
    if (onEdit) onEdit(v);
  };
  // setLabel: the Inbox flips the caption between "no draft yet" and "edit, then copy"
  // as a draft lands, without rebuilding the editor under you.
  return { node: wrap, get: () => ta.value, set, ta, tells: () => aiLint(ta.value), setLabel: (t) => (labelEl.textContent = t) };
}

function conversationCard(acct, item) {
  const box = el('div', {});
  const draftBtn = el('button', { className: 'btn primary sm' }, '🤖 Draft a reply');
  draftBtn.onclick = () =>
    genRedditDraft(acct, `On your post "${item.linkTitle}" in r/${item.subreddit}, u/${item.author} replied:\n${item.text}`, box, draftBtn, {
      targetRef: item.ref,
      postRef: item.linkRef, // the thread's t3_, so the server can rebuild YOUR post + the chain
      targetUrl: item.url,
      subreddit: item.subreddit,
      title: item.linkTitle,
      commentRef: item.ref, // it's a reply to their comment
      commentAuthor: item.author,
    });
  return el(
    'div',
    { className: 'card' },
    el(
      'div',
      { className: 'meta', style: 'width:100%' },
      el(
        'div',
        { className: 'top' },
        el('span', { className: 'by' }, 'u/' + item.author),
        el('span', { className: 'pill' }, 'r/' + item.subreddit),
        item.unread ? el('span', { className: 'pill', style: 'color:var(--accent-ink)' }, 'unread') : '',
        item.queued ? el('span', { className: 'pill ' + (item.queued === 'dismissed' || item.queued === 'expired' ? 'pill--muted' : 'pill--warn'), title: queuedWhy(item.queued) }, '📥 ' + queuedLabel(item.queued)) : '',
      ),
      el('div', { className: 'guard-line', style: 'margin:2px 0' }, 'on your post: ' + (item.linkTitle || '')),
      el('div', { className: 'txt' }, item.text),
    ),
    el('div', { className: 'actions', style: 'margin-top:10px' }, item.url ? openAccountBtn(acct, item.url, 'Open') : '', draftBtn),
    box,
  );
}

async function renderConversations(acct, list) {
  list.replaceChildren(el('div', { className: 'empty' }, 'Loading replies to your posts…'));
  try {
    const items = await api(`/accounts/${acct.id}/reddit/conversations`);
    if (!items.length) {
      list.replaceChildren(el('div', { className: 'empty' }, 'No recent replies to your posts.'));
      return;
    }
    const toInbox = el('button', { className: 'btn xs ghost' }, 'Drafted replies in Inbox →');
    toInbox.onclick = () => {
      state.view = 'queue';
      state.queueFilter = 'reply';
      // Scope the Inbox to THIS account's replies — the ones being viewed here. Without
      // this, a stale account facet selected earlier would silently hijack the jump and
      // show a different account's replies (or an empty "no replies for <other>").
      state.queueAccount = acct.id;
      render();
    };
    list.replaceChildren(el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 2px 12px' }, el('span', { className: 'pill' }, `${items.length} replies to your posts · live view`), toInbox));
    for (const it of items) list.append(conversationCard(acct, it));
  } catch (e) {
    list.replaceChildren(el('div', { className: 'empty' }, 'Could not load replies: ' + e.message));
  }
}

// --- Tracked replies (performance over time) ---------------------------------
async function renderTracked(main) {
  const acct = state.accounts.find((a) => a.id === state.selectedAccount) || state.accounts[0];
  if (!acct) {
    main.append(viewHead('Tracked', 'Mark replies as posted to monitor how they perform.'), el('div', { className: 'empty' }, 'Add an account first.'));
    return;
  }
  state.selectedAccount = acct.id;
  renderRail();
  const refresh = el('button', { className: 'btn primary sm' }, 'Refresh performance');
  main.append(viewHead('Tracked replies', `${acct.handle} · upvotes & replies over time`, refresh));

  // Manually add anything to track by pasting its permalink (NEW).
  if (acct.platform === 'reddit') {
    const permalink = el('input', { placeholder: 'Paste a Reddit post or comment permalink to track it…', style: 'flex:1' });
    const addBtn = el('button', { className: 'btn sm' }, '+ Track');
    addBtn.onclick = async () => {
      const url = permalink.value.trim();
      if (!url) return;
      addBtn.disabled = true;
      addBtn.textContent = 'Reading…';
      try {
        const r = await api(`/accounts/${acct.id}/tracked/manual`, { method: 'POST', body: { url } });
        permalink.value = '';
        toast(`Tracking: ${(r.tracked.title || r.tracked.text || '').slice(0, 60) || 'added'} ✓`);
        await load();
      } catch (e) {
        toast(e.message, true);
      } finally {
        addBtn.disabled = false;
        addBtn.textContent = '+ Track';
      }
    };
    permalink.onkeydown = (e) => {
      if (e.key === 'Enter') addBtn.onclick();
    };
    main.append(el('div', { className: 'card row', style: 'gap:8px' }, permalink, addBtn));
  }

  const learning = el('div', {});
  const list = el('div', {});
  main.append(learning, list);

  // "What Claude is learning from": the exact examples + edit pairs the drafting prompt
  // gets for this account, from the same server accessor the prompt reads — not a
  // score-ranked "top replies" list. At real counts a comment's score is mostly thread
  // timing, so "what worked" conditioned drafts on noise. Edit pairs are the strongest
  // signal here: how YOU rewrote a draft is direct evidence of the voice, so each is
  // labelled by how much of it you rewrote.
  async function loadLearning() {
    let l;
    try {
      l = await api(`/accounts/${acct.id}/learning`);
    } catch {
      learning.replaceChildren(); // older server / blip — the tracked list below still renders
      return;
    }
    const examples = (l && l.examples) || [];
    const pairs = (l && l.editPairs) || [];
    if (!examples.length && !pairs.length) {
      learning.replaceChildren();
      return;
    }
    learning.replaceChildren(
      el(
        'div',
        { className: 'card', style: 'margin-bottom:14px' },
        el('div', { className: 'pill', style: 'margin-bottom:8px' }, '🧠 What Claude is learning from'),
        ...pairs.map((pr) =>
          el(
            'div',
            { className: 'learn-pair' },
            el('span', { className: 'pill pill--warn', title: 'Edit ratio: how different what you posted was from what Claude drafted. High ratios teach the most.' }, `you rewrote ${Math.round((pr.ratio || 0) * 100)}% of this draft`),
            el('div', { className: 'learn-draft', title: 'What Claude drafted' }, truncate(pr.draft || '', 160)),
            el('div', { className: 'learn-final', title: 'What you actually posted' }, truncate(pr.final || '', 160)),
          ),
        ),
        ...examples.map((ex) => el('div', { className: 'worked-row' }, el('span', { className: 'pill' }, 'example'), el('span', { className: 'worked-txt' }, truncate(ex, 140)))),
        el('div', { className: 'guard-line', style: 'margin-top:6px' }, 'These go into every draft for this account as replies you posted — edit pairs first, since how you rewrote a draft is the truest voice signal there is.'),
      ),
    );
  }

  async function load() {
    list.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
    loadLearning(); // independent fetch — never holds the tracked list hostage
    try {
      const rows = await api(`/accounts/${acct.id}/tracked`);
      if (!rows.length) {
        list.replaceChildren(el('div', { className: 'empty' }, 'Nothing tracked yet. On the radar or in a thread, draft a reply and click "Mark posted", or paste a Reddit permalink above to track any post or comment.'));
        return;
      }
      list.replaceChildren();
      for (const t of rows) list.append(trackedCard(acct, t, load));
    } catch (e) {
      list.replaceChildren(el('div', { className: 'empty' }, 'Error: ' + e.message));
    }
  }
  refresh.onclick = async () => {
    refresh.disabled = true;
    refresh.textContent = 'Refreshing…';
    try {
      const r = await api(`/accounts/${acct.id}/tracked/refresh`, { method: 'POST' });
      toast(`Updated ${r.updated} tracked replies.`);
    } catch (e) {
      toast(e.message, true);
    } finally {
      refresh.disabled = false;
      refresh.textContent = 'Refresh performance';
      await load();
    }
  };
  load();
}

function trackedCard(acct, t, reload) {
  const del = el('button', { className: 'btn sm danger' }, 'Remove');
  del.onclick = async () => {
    await api(`/accounts/${acct.id}/tracked/${t.id}`, { method: 'DELETE' });
    reload();
  };
  return el(
    'div',
    { className: 'card row' },
    el(
      'div',
      { className: 'meta', style: 'min-width:0;flex:1' },
      el(
        'div',
        { className: 'top' },
        el('span', { className: 'pill' }, t.subreddit ? 'r/' + t.subreddit : t.platform),
        el('span', { className: 'pill' }, '▲ ' + t.last_score),
        el('span', { className: 'pill' }, t.last_replies + ' replies'),
        upvoteRate(t) ? el('span', { className: 'pill pill--muted' }, upvoteRate(t)) : '',
        t.your_ref ? '' : el('span', { className: 'pill', style: 'color:var(--faint)' }, 'not monitored'),
      ),
      t.target_title || t.target_text
        ? el('div', { className: 'target-ctx' }, el('span', { className: 'guard-line' }, '↳ ' + (t.target_author ? 'u/' + t.target_author + ': ' : '') + truncate(t.target_title || t.target_text || '', 140)))
        : '',
      t.posted_text || t.draft_text ? el('div', { className: 'txt', style: 'margin:6px 0' }, truncate(t.posted_text || t.draft_text || '', 200)) : '',
      sparkline(t.samples),
    ),
    el(
      'div',
      { className: 'actions' },
      t.target_url ? openAccountBtn(acct, t.target_url, 'Context') : '',
      t.your_url ? openAccountBtn(acct, t.your_url, 'Your reply') : '',
      del,
    ),
  );
}

// --- Reddit radar (read-only browser session) --------------------------------
async function renderRadar(main, acct, info) {
  // Drop any stale triage listener from a prior account/scan up front — paint()
  // re-adds it, but if this render shows an uncached account (no paint) or the
  // conversations view, the old listener must not linger and act on gone cards.
  if (state.radarKey) {
    document.removeEventListener('keydown', state.radarKey);
    state.radarKey = null;
  }
  // The remembered cursor is this account's list; another account's paint must not land
  // on "the card at that index" of a list you never triaged.
  if (state.radarCursorAcct !== acct.id) {
    state.radarCursorAcct = acct.id;
    state.radarActiveId = null;
    state.radarActiveIndex = null;
  }
  const cfgField = (info.configFields && info.configFields[0]) || { name: 'subreddits', label: 'Subreddits', help: '' };
  const input = el('input', { value: (acct.config && acct.config[cfgField.name]) || '', placeholder: cfgField.help || '' });
  const save = el('button', { className: 'btn sm' }, 'Save');
  const connect = el('button', { className: 'btn sm ghost' }, 'Connect / re-login');
  const repliesBtn = el('button', { className: 'btn sm' }, '💬 Replies to me');
  const scan = el('button', { className: 'btn primary sm' }, '📡 Scan for opportunities');
  const onlyNew = el('input', { type: 'checkbox' });
  const onlyNewLabel = el('label', { className: 'guard-line', style: 'display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap' }, onlyNew, 'only new since last scan');
  const sortSel = el('select', { className: 'sort-sel' }, el('option', { value: 'momentum' }, 'Sort: momentum'), el('option', { value: 'window' }, 'Sort: reply window'), el('option', { value: 'newest' }, 'Sort: newest'));
  sortSel.value = state.radarSort || 'momentum';
  sortSel.onchange = () => {
    state.radarSort = sortSel.value;
    // Hand the keyboard back: the repaint's cursor restore deliberately won't take focus
    // from a field, and the select is one — so j/k died after every sort change (and on
    // Windows the arrow keys then changed the sort again instead of moving the cursor).
    sortSel.blur();
    if (state.radarCache && state.radarCache[acct.id]) paint(state.radarCache[acct.id]);
  };

  main.append(viewHead('Radar', `${acct.handle} · live on-demand scan · read-only · results are ephemeral — save keepers to the Inbox`, el('span', { className: 'chip chip--browser' }, 'browser · read-only')));
  main.append(
    el(
      'div',
      { className: 'card row' },
      el('div', { className: 'meta', style: 'flex:1' }, el('label', { className: 'pill', style: 'margin-bottom:6px' }, cfgField.label), input),
      el('div', { className: 'actions' }, save, connect, repliesBtn, scan),
    ),
  );
  main.append(
    el(
      'div',
      { style: 'display:flex;justify-content:space-between;align-items:center;gap:12px;margin:2px 2px 14px;flex-wrap:wrap' },
      el('div', { className: 'guard-line' }, 'Ranked by real momentum (log score · comment velocity · age, saturation-dampened) plus Claude’s read of where a reply adds value — not a virality predictor. Read-only: nothing posts from here.'),
      el('div', { style: 'display:flex;align-items:center;gap:12px' }, sortSel, onlyNewLabel),
    ),
  );
  const timing = el('div', {});
  main.append(timing);
  const list = el('div', {});
  main.append(list);

  save.onclick = async () => {
    save.disabled = true;
    try {
      const cfg = { ...(acct.config || {}), [cfgField.name]: input.value };
      await api(`/accounts/${acct.id}/config`, { method: 'PUT', body: { config: cfg } });
      acct.config = cfg;
      if (state.radarCache) delete state.radarCache[acct.id]; // config changed — old scan is stale
      toast('Saved.');
    } catch (e) {
      toast(e.message, true);
    } finally {
      save.disabled = false;
    }
  };

  connect.onclick = () => doConnect(acct, connect);

  repliesBtn.onclick = () => {
    if (state.radarKey) {
      document.removeEventListener('keydown', state.radarKey);
      state.radarKey = null;
    }
    timing.replaceChildren();
    renderConversations(acct, list);
  };

  // Cache the last scan per account so switching tabs and coming back doesn't
  // wipe the loaded opportunities (they live in state, not just the DOM).
  state.radarCache = state.radarCache || {};

  // One comparator for the picks AND the scanned list, so the sort control means the
  // same thing in both. Takes a bare post (picks pass r.post).
  const postCmp = (sort) => (a, b) => {
    if (sort === 'window') return (b.replyWindow || 0) - (a.replyWindow || 0);
    if (sort === 'newest') return (a.ageHours || 0) - (b.ageHours || 0);
    return (b.momentum || 0) - (a.momentum || 0);
  };

  // Every post the scan read, minus the picks. The ranking prompt is a judgement call on
  // a handful (topK); the rest were read, scored and dropped — and a human skimming
  // titles finds things a ranking prompt won't. Collapsed by default, filtered to posts
  // whose reply window is still open (a closed one is a wasted click), sorted like the
  // picks. No draft is made until you ask: Draft goes to Respond, Save queues it with
  // an empty draft for the Inbox's Rewrite — nothing spends ~40s on a post you skimmed.
  function scannedRow(p) {
    const openBtn = el('button', { className: 'btn xs ghost', onclick: () => openInAccount(acct, p.url) }, 'Open');
    const draftBtn = el('button', { className: 'btn xs ghost', title: 'Load this thread on the Respond tab and draft a reply there' }, 'Draft');
    draftBtn.onclick = () => {
      state.respondPrefill = p.url;
      state.selectedAccount = acct.id;
      state.view = 'respond';
      render();
    };
    const saveBtn = el('button', { className: 'btn xs ghost', title: 'Queue it in the Inbox with no draft yet — Rewrite there writes one when you get to it' }, '📥 Save to Inbox');
    saveBtn.onclick = async () => {
      const label = saveBtn.textContent;
      saveBtn.disabled = true;
      saveBtn.textContent = 'Saving…';
      try {
        const res = await api(`/accounts/${acct.id}/queue-picks`, { method: 'POST', body: { picks: [radarPickPayload({ post: p, targetRef: p.ref, targetUrl: p.url, reason: '' }, '')] } });
        saveBtn.textContent = res.saved ? 'Saved to Inbox ✓' : 'Already in Inbox';
        refreshBadge();
      } catch (e) {
        toast(e.message, true);
        saveBtn.textContent = label;
        saveBtn.disabled = false;
      }
    };
    return el(
      'div',
      { className: 'scan-row' },
      el(
        'div',
        { style: 'flex:1;min-width:0;display:flex;flex-direction:column;gap:3px' },
        el(
          'div',
          { className: 'top', style: 'flex-wrap:wrap;gap:4px' },
          el('span', { className: 'pill' }, 'r/' + (p.subreddit || '?')),
          el('span', { className: 'pill' }, ageLabel(p.ageHours)),
          el('span', { className: 'pill pill--muted' }, (p.numComments ?? 0) + ' comments'),
          p.isRising ? el('span', { className: 'pill pill--fresh' }, '🚀 rising') : '',
          p.question ? el('span', { className: 'pill' }, 'question') : '',
          (p.replyWindow || 0) <= 0 ? el('span', { className: 'pill pill--muted', title: 'Past the 4h reply window — a new top-level reply here is unlikely to be seen.' }, 'window closed') : '',
        ),
        el('span', { className: 'scan-title' }, p.title || '(no title)'),
      ),
      el('div', { className: 'actions', style: 'flex-shrink:0' }, openBtn, draftBtn, saveBtn),
    );
  }
  function scannedSection(data, sort) {
    const picked = new Set((data.ranked || []).map((r) => r.post && r.post.ref));
    const rest = (data.all || []).filter((p) => p && p.ref && !picked.has(p.ref));
    if (!rest.length) return '';
    const showAll = !!state.radarAllShowClosed;
    const open = rest.filter((p) => (p.replyWindow || 0) > 0);
    const closed = rest.length - open.length;
    const shown = (showAll ? rest : open).slice().sort(postCmp(sort));
    const det = el('details', { className: 'scanned', open: !!state.radarAllOpen });
    det.ontoggle = () => (state.radarAllOpen = det.open); // remembered across re-paints / tab returns
    det.append(el('summary', {}, el('span', { className: 'pill' }, `${rest.length} more post${rest.length === 1 ? '' : 's'} scanned`), el('span', { className: 'guard-line' }, showAll ? ` · showing all ${shown.length}` : ` · ${open.length} with the reply window still open`)));
    const body = el('div', { className: 'scanned-body' });
    if (closed) {
      const toggle = el('button', { className: 'btn xs ghost', type: 'button' }, showAll ? 'hide closed windows' : `show all (${closed} past the window)`);
      toggle.onclick = () => {
        state.radarAllShowClosed = !showAll;
        state.radarAllOpen = true;
        paint(data);
      };
      body.append(el('div', { style: 'display:flex;justify-content:flex-end;margin:2px 0 4px' }, toggle));
    }
    if (!shown.length) body.append(el('div', { className: 'guard-line', style: 'padding:6px 0' }, 'Every other post is past its reply window.'));
    for (const p of shown) body.append(scannedRow(p));
    det.append(body);
    return det;
  }

  function paint(data) {
    noteTeardown(); // a repaint destroys a focused card draft — the cursor restore below must not grab focus for it
    const tl = timingLine(data.timing);
    timing.replaceChildren(...(tl ? [tl] : []));
    if (state.radarKey) {
      document.removeEventListener('keydown', state.radarKey);
      state.radarKey = null;
    }
    const sort = state.radarSort || 'momentum';
    const ranked = data.ranked || [];
    let cards = [];
    if (!ranked.length) {
      list.replaceChildren(el('div', { className: 'empty' }, data.emptyMsg || 'No opportunities loaded yet — hit Scan. This is a live, on-demand scan; results are ephemeral. Save any you want to keep to the Inbox.'));
    } else {
      const meta = `${ranked.length} opportunities · scanned ${data.scanned} posts · ${data.newCount} new` + (data.examples ? ` · learning from ${data.examples} of your past replies` : '');
      const legend = el('div', { className: 'kbhint' }, 'Keys: ', el('kbd', {}, 'j'), ' ', el('kbd', {}, 'k'), ' move · ', el('kbd', {}, 'c'), ' copy&open · ', el('kbd', {}, 'o'), ' open · ', el('kbd', {}, 'v'), ' comments · ', el('kbd', {}, 'm'), ' mark posted · ', el('kbd', {}, 'e'), ' edit · ', el('kbd', {}, 'r'), ' rewrite · ', el('kbd', {}, 's'), ' save');
      // Save-all: promote every not-yet-queued pick (with edits) into the durable Inbox.
      const saveAll = el('button', { className: 'btn xs ghost' }, '📥 Save all to Inbox');
      saveAll.onclick = async () => {
        const picks = cards.filter((c) => !c.isQueued()).map((c) => c.payload());
        if (!picks.length) return toast('Nothing left to save — every pick here is already in your Inbox, dismissed, posted, or aged out.');
        saveAll.disabled = true;
        saveAll.textContent = 'Saving…';
        try {
          const res = await api(`/accounts/${acct.id}/queue-picks`, { method: 'POST', body: { picks } });
          toast(`Saved ${res.saved} to Inbox.`);
          cards.forEach((c) => c.markSaved());
          refreshBadge();
        } catch (e) {
          toast(e.message, true);
        } finally {
          saveAll.disabled = false;
          saveAll.textContent = '📥 Save all to Inbox';
        }
      };
      list.replaceChildren(el('div', { style: 'display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin:4px 2px 8px' }, el('span', { className: 'pill' }, meta), saveAll), legend);
      const ordered = ranked.slice().sort((a, b) => postCmp(sort)(a.post, b.post));
      cards = ordered.map((r, i) => {
        const c = radarCard(acct, r, i + 1);
        list.append(c.node);
        return c;
      });
    }
    list.append(scannedSection(data, sort));
    if (!cards.length) return;
    // Keyboard triage: move through the ranked list and act without the mouse.
    let active = -1;
    const focusAt = (i, quiet) => {
      if (i < 0 || i >= cards.length) return;
      active = i;
      state.radarActiveId = cards[i].id;
      state.radarActiveIndex = i;
      cursorTo(cards, i, quiet);
    };
    // Re-paint (sort change, tab return): put the cursor back on the SAME card by id, else
    // the card now at that index — never silently back to "nothing selected". Quiet, so
    // it takes focus only if nothing else has it (cursorTo): a scan that lands while you
    // type in the subreddit box must not turn the rest of your typing into verbs.
    const back = cursorIndex(cards, state.radarActiveId, state.radarActiveIndex);
    if (back >= 0) focusAt(back, true);
    const onKey = (e) => {
      if (state.view !== 'radar') return;
      if (!$('#modal').classList.contains('hidden')) return; // don't drive cards behind an open modal
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'input' || tag === 'select' || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'j' || k === 'arrowdown') {
        focusAt(Math.min(cards.length - 1, active + 1));
        e.preventDefault();
      } else if (k === 'k' || k === 'arrowup') {
        focusAt(Math.max(0, (active < 0 ? 1 : active) - 1));
        e.preventDefault();
      } else if (active >= 0) {
        const a = cards[active].actions;
        if (k === 'c') a.copyOpen();
        else if (k === 'o') a.open();
        else if (k === 'v') a.view();
        else if (k === 'm') a.mark();
        else if (k === 'e') {
          a.edit();
          e.preventDefault();
        } else if (k === 'r') a.rewrite();
        else if (k === 's') a.save();
      }
    };
    document.addEventListener('keydown', onKey);
    state.radarKey = onKey;
  }

  async function doScan() {
    // Scan reads SAVED config, so persist whatever's typed first — otherwise it fails
    // with "add subreddits" while they sit visibly in the box (the separate Save button
    // nobody noticed). And check the two preconditions up front so the user gets ONE
    // clear next step instead of a spinner that ends in a raw error.
    const typed = input.value.trim();
    // Empty check FIRST — before any save. Otherwise clicking Scan with a cleared box
    // would persist '' and silently wipe the account's saved subreddit list.
    if (!typed) {
      list.replaceChildren(el('div', { className: 'empty' }, 'Add one or more subreddits to the box above, then Scan.'));
      return;
    }
    if (typed !== (((acct.config && acct.config[cfgField.name]) || '') + '').trim()) {
      try {
        const cfg = { ...(acct.config || {}), [cfgField.name]: input.value };
        await api(`/accounts/${acct.id}/config`, { method: 'PUT', body: { config: cfg } });
        acct.config = cfg;
        if (state.radarCache) delete state.radarCache[acct.id];
      } catch {
        /* the scan below will surface a clearer error than a half-saved config would */
      }
    }
    if (!acct.connected) {
      list.replaceChildren(el('div', { className: 'empty' }, 'This account isn’t connected to Reddit yet — click “Connect / re-login” above, log in once, then Scan.'));
      return;
    }
    timing.replaceChildren();
    const elapsed = el('span', { className: 'elapsed' }, '0s');
    const t0 = Date.now();
    const tick = setInterval(() => (elapsed.textContent = Math.round((Date.now() - t0) / 1000) + 's'), 1000);
    list.replaceChildren(el('div', { className: 'loading-row' }, el('span', { className: 'spinner' }), el('span', {}, 'Scanning subreddits, reading top comments, and drafting with Claude — a full scan can take a minute or two…'), elapsed));
    try {
      const q = onlyNew.checked ? '?onlyNew=1' : '';
      const data = await api(`/accounts/${acct.id}/reddit/radar${q}`);
      if (!data.ranked.length) {
        data.emptyMsg = data.scanned
          ? `Claude didn’t flag a strong opportunity among ${onlyNew.checked ? data.newCount + ' new' : data.scanned} posts. Try again later, uncheck "only new", or add subreddits.`
          : 'No posts came back — check the subreddits, and use Connect if reading is blocked.';
      }
      state.radarCache[acct.id] = data;
      clearInterval(tick);
      // A fresh scan is a fresh list: the cursor starts unset, not on whichever card now
      // sits at the index you'd reached in the old one.
      state.radarActiveId = null;
      state.radarActiveIndex = null;
      paint(data);
    } catch (e) {
      clearInterval(tick);
      // Don't cache failures — leave any prior results in place. A lost session mid-scan
      // gets the same clear next step as the up-front check, not a raw "Radar failed".
      const msg = /not connected|log ?in|session/i.test(e.message)
        ? 'Lost the Reddit session — click “Connect / re-login” above, log in again, then Scan.'
        : 'Radar failed: ' + e.message;
      list.replaceChildren(el('div', { className: 'empty' }, msg));
    }
  }
  scan.onclick = doScan;

  // Returning to the tab: restore the last scan instead of a blank list.
  if (state.radarCache[acct.id]) paint(state.radarCache[acct.id]);
  // Let the SSE handler repaint THIS list (for the pacing pill after you post) without a
  // whole-view render(): paint keeps the subreddit box, the sort and the scroll position,
  // and its cursor restore puts the keyboard back on the same card.
  state.radarRepaint = () => {
    if (state.radarCache && state.radarCache[acct.id]) paint(state.radarCache[acct.id]);
  };
}

// Human label for a pick's Inbox state (shown as a badge on Radar/conversation cards).
function queuedLabel(status) {
  return status === 'done' ? 'posted ✓' : status === 'dismissed' ? 'dismissed' : status === 'expired' ? 'expired' : 'in Inbox';
}
// Why a Save did nothing. "Already in Inbox" was said for all four states — including
// 'expired', where it's simply false: the item is NOT in the Inbox and can't be put
// back. Saying which one it is beats a tidy lie.
function queuedWhy(status) {
  return status === 'done'
    ? 'You already posted this one'
    : status === 'dismissed'
      ? 'You dismissed this one'
      : status === 'expired'
        ? 'Aged out — past its 4h reply window'
        : 'Already in Inbox';
}

// The ONE shared opportunity-card body (top pills + why-metrics + freshness/dup/
// queued badges + reason + linted editor), rendered identically on Radar and the
// Inbox so the two cards can't drift. Returns the body node, the editor handle, and
// the lifecycle chip. `post` may be partial (Inbox rows without a snapshot still get
// freshness from reply_window); why-metrics only render when momentum is present.
function oppCardBody(vm) {
  const p = vm.post || {};
  const ed = draftEditor(vm.draftSeed ?? '', vm.editorLabel, vm.onEdit);
  const targetLine = vm.commentRef ? el('div', { className: 'guard-line', style: 'margin:2px 0 0' }, `↳ reply targets a comment by u/${vm.commentAuthor || '?'}`) : '';
  // The card is kept deliberately spare. The scan + Claude already ranked and filtered these
  // down to the ones worth your time, so the raw signals it ranked on — velocity, comment
  // rate, reply window, momentum, near-duplicate % — are intentionally omitted: they were
  // clutter you never acted on. What stays is what helps you decide to POST.
  const warnings = el('div', { className: 'warns' });
  // Everything in `warnings` INFORMS and, at most, demotes a button. Nothing here blocks.
  //
  // Near-duplicate: only a strong match with something YOU already posted ('self'), with
  // the earlier reply linked so it's checkable rather than a bare claim. Sibling matches
  // (another draft from the same scan) were clutter nobody acted on.
  const dup = p.dup || vm.dup;
  if (dup && dup.kind === 'self' && (dup.pct || 0) >= 75) {
    const url = (dup.meta && dup.meta.url) || dup.url;
    const pill = el('span', { className: 'pill pill--warn', title: 'You already posted something very similar. Repeating yourself reads as canned — reword or skip.' }, `⚠ ~${Math.round(dup.pct)}% like one of your earlier replies`);
    if (url) pill.append(' ', el('a', { href: url, target: '_blank', rel: 'noreferrer', className: 'pill-link' }, 'see it'));
    warnings.append(pill);
  }
  if (vm.mayBeCrowded || p.mayBeCrowded) warnings.append(el('span', { className: 'pill pill--warn', title: 'Projected from the scan-time pace, which was too young to trust — Re-check reads the real count.' }, 'may be crowded — re-check'));
  // Cadence: you posted less than the pacing gap ago. The pill says how long; Copy & open
  // is dimmed, never disabled.
  let paceHold = false;
  const acctLive = vm.acct && (state.accounts || []).find((a) => a.id === vm.acct.id);
  const pacing = acctLive && acctLive.pacing;
  if (pacing && pacing.lastPostedAt && pacing.gapMin > 0) {
    const sinceMin = (Date.now() - Date.parse(pacing.lastPostedAt)) / 60000;
    if (sinceMin >= 0 && sinceMin < pacing.gapMin) {
      paceHold = true;
      const wait = Math.max(1, Math.ceil(pacing.gapMin - sinceMin));
      warnings.append(el('span', { className: 'pill pill--warn', title: `A short pause between replies keeps each one considered. Suggested gap: ~${pacing.gapMin}m.` }, `⏱ posted ${sinceMin < 1 ? '<1m' : Math.round(sinceMin) + 'm'} ago from ${uName(acctLive.handle)} — wait ~${wait}m`));
    }
  }
  // Angle check: an explicit judgement you asked for (not a raw spec), so it stays. A
  // 'taken' verdict normally expires the row — except on one you rewrote yourself, which is
  // kept and badged instead, so the call stays yours.
  if (p.angle && p.angle.verdict === 'partial') warnings.append(el('span', { className: 'pill pill--warn', title: p.angle.why || 'The thread’s top comments already touch on this angle — consider a different take.' }, '⚠ angle partly covered'));
  if (p.angle && p.angle.verdict === 'taken') warnings.append(el('span', { className: 'pill pill--warn', title: (p.angle.why || 'A top comment already makes this point.') + ' Kept because you rewrote this draft — yours may still be worth posting.' }, '⚠ angle already made — kept, you edited it'));
  const stateChip = el('span', { className: 'card-state', style: 'display:none' });
  const top = el(
    'div',
    { className: 'top' },
    vm.rank ? el('span', { className: 'pill' }, '#' + vm.rank) : '',
    vm.kind ? el('span', { className: 'chip ' + (vm.kind === 'reply' ? 'chip--browser' : '') }, vm.kind) : '',
    el('span', { className: 'by' }, 'r/' + (vm.subreddit || '?')),
    p.isRising ? el('span', { className: 'pill pill--fresh' }, '🚀 rising') : '',
    p.question ? el('span', { className: 'pill' }, 'question') : '',
    // Score, comment count, the reply-window badge and momentum are omitted by design — the
    // scan already ranked on them; you don't re-filter by hand. Age stays as light context.
    typeof p.ageHours === 'number' ? el('span', { className: 'pill', title: 'How old the post is right now' }, ageLabel(p.ageHours)) : '',
    vm.queuedHours != null
      ? el(
          'span',
          {
            className: 'pill pill--muted',
            // Replies are conversations and never age out — don't tell someone their
            // 3-day-old reply is about to expire.
            title:
              vm.kind === 'reply'
                ? 'How long this has been sitting in your Inbox. Replies to you never expire.'
                : 'How long this has been sitting in your Inbox. Opportunities expire once the post passes 4h old — the point where the reply window closes.',
          },
          '📥 waiting ' + fmtDur(vm.queuedHours),
        )
      : '',
    vm.acct ? accountChip(vm.acct) : '',
    vm.queued ? el('span', { className: 'pill ' + (vm.queued === 'dismissed' || vm.queued === 'expired' ? 'pill--muted' : 'pill--warn'), title: queuedWhy(vm.queued) }, '📥 ' + queuedLabel(vm.queued)) : '',
    // Inbox rows saved from Radar with a hand edit: says why the box differs from the draft.
    vm.editedHint ? el('span', { className: 'pill pill--muted', title: 'You changed this draft on the Radar tab before saving it. The box shows your version; the machine draft stays the baseline Mark posted learns from.' }, '✎ your Radar edit') : '',
    stateChip,
  );
  const body = el(
    'div',
    { className: 'meta', style: 'width:100%' },
    top,
    el('div', { className: 'name', style: 'margin:6px 0 4px;font-size:15px' }, vm.title || '(no title)'),
    targetLine,
    warnings,
    vm.reason ? el('div', { className: 'sum', style: 'margin:8px 0' }, '🧠 ' + vm.reason) : '',
    // The structured chain when we have it; otherwise the reply text we DO have stored.
    conversationBlock(vm.chain) || storedReplyBlock(vm),
    ed.node,
  );
  // paceHold lets the card DEMOTE its primary action (dim) — the card decides, the body
  // only reports what it saw.
  return { body, ed, stateChip, paceHold };
}

// "Replies to me" rows store their context as:
//   On your post "TITLE" in r/SUB, u/AUTHOR replied:
//   <their actual words>
// The header duplicates what the card already shows; the BODY under it is the thing you
// need to read — and nothing rendered it. chain_json would be richer, but it is NULL on
// every real reply row, so relying on it alone left the card blank in practice.
function parseReplyContext(contextText) {
  const s = String(contextText || '').trim();
  if (!s) return null;
  const withAuthor = s.match(/u\/([A-Za-z0-9_-]+)\s+replied:\s*\n/);
  if (withAuthor) return { author: withAuthor[1], body: s.slice(withAuthor.index + withAuthor[0].length).trim() };
  const bare = s.match(/replied:\s*\n/);
  if (bare) return { author: '', body: s.slice(bare.index + bare[0].length).trim() };
  return { author: '', body: s }; // unknown shape — better to show it than to show nothing
}

/** The person's reply, rendered from the stored context when there's no chain. Replies only:
 *  an opportunity's context_text is the POST body, which the card presents differently. */
function storedReplyBlock(vm) {
  if (vm.kind !== 'reply') return '';
  const parsed = parseReplyContext(vm.contextText);
  if (!parsed || !parsed.body) return '';
  const body = parsed.body.length > 2500 ? parsed.body.slice(0, 2500) + '…' : parsed.body;
  return el(
    'div',
    { className: 'convo' },
    el(
      'div',
      { className: 'comment' },
      el('div', { className: 'top' }, el('span', { className: 'by' }, 'u/' + (vm.commentAuthor || parsed.author || '?')), el('span', { className: 'pill pill--fresh', title: 'This is what your draft replies to.' }, '↳ replying to this')),
      el('div', { className: 'txt' }, body),
    ),
  );
}

// The conversation being replied to. A "Replies to me" Inbox card showed the POST's title
// and "🧠 Reply from u/x" but never what the person actually SAID — the one thing you need
// to judge the draft, and unlike an opportunity a reply row has no post_json, so there was
// no "View comments" escape hatch either. chain_json already carries it (the post, every
// ancestor, and the target, each marked mine/target) — it just was never rendered. Reuses
// the thread view's .comment styling so it reads the same everywhere.
function conversationBlock(chain) {
  if (!Array.isArray(chain) || !chain.length) return '';
  const box = el('div', { className: 'convo' });
  for (const c of chain) {
    if (!c) continue;
    const text = c.kind === 'post' ? [c.title, c.text].filter(Boolean).join('\n') : c.text || '';
    if (!text.trim()) continue;
    box.append(
      el(
        'div',
        { className: 'comment' },
        el(
          'div',
          { className: 'top' },
          el('span', { className: 'by' }, c.mine ? 'you' : 'u/' + (c.author || '?')),
          c.kind === 'post' ? el('span', { className: 'pill pill--muted' }, 'post') : '',
          c.target ? el('span', { className: 'pill pill--fresh', title: 'This is what your draft replies to.' }, '↳ replying to this') : '',
        ),
        // gapBefore: ancestors above this one couldn't be fetched — say so rather than let
        // the card imply this is a direct reply to the post.
        c.gapBefore ? el('div', { className: 'guard-line' }, '⋯ earlier context unavailable') : '',
        el('div', { className: 'txt' }, text.length > 1500 ? text.slice(0, 1500) + '…' : text),
      ),
    );
  }
  return box.childNodes.length ? box : '';
}

// --- live-refresh coordination + edit durability -----------------------------
// Long ops (Rewrite / Clean up) must NOT be interrupted by the Inbox's destructive
// SSE re-render: a background sweep landing mid-rewrite would tear the card down,
// drop the pending result, and jump the page to the top. Track in-flight ops and
// DEFER the queue refresh (preserving scroll) until they finish.
state.ops = 0;
state.queueRefreshPending = false;
state.queueScroll = null;
function beginOp() {
  state.ops++;
}
function endOp() {
  state.ops = Math.max(0, state.ops - 1);
  if (state.ops === 0 && state.queueRefreshPending) {
    state.queueRefreshPending = false;
    // Only fire the deferred refresh if the Inbox is STILL the open view — else we'd
    // re-render an unrelated view and stamp its scrollTop into state.queueScroll.
    // Re-request rather than render directly, so the typing gate below still applies:
    // you may have started typing a note while the rewrite ran.
    if (state.view === 'queue') requestQueueRefresh();
  }
}
// SSE handlers call this instead of render(): remember the Inbox scroll position so
// the rebuild doesn't jump to the top, and defer entirely while an op is running — or
// while you're TYPING. A rebuild destroys the textarea under the caret (the edit is
// buffered, the caret and your train of thought are not), so a background sweep landing
// mid-sentence used to bounce you out of the box. Hold it until the field blurs or the
// typing pauses for 2s, then rebuild and put the caret back where it was.
function requestQueueRefresh() {
  if (state.view !== 'queue') return; // it's the INBOX's rebuild — never rebuild another view from here
  const m = $('#main');
  if (m) state.queueScroll = m.scrollTop;
  if (state.ops > 0) {
    state.queueRefreshPending = true;
    return;
  }
  const field = typingField();
  if (field) {
    state.queueRefreshPending = true;
    armTypingFlush(field);
    return;
  }
  rebuildQueue(false);
}
// Fetch first, swap second. render() tears the Inbox down synchronously and only then
// awaits /queue, so for that round-trip every keystroke landed on a torn-down list — with
// the old key handler still attached to it. Here the old cards (and the field under the
// caret) stay live until the replacement rows are in hand; renderQueue's load consumes
// state.queuePrefetch and rebuilds in one synchronous step, restoring scroll and caret.
let queueRebuild = null; // the in-flight fetch; a request during it flags one more pass
let queueRebuildAgain = false;
function rebuildQueue(idle) {
  if (queueRebuild) {
    queueRebuildAgain = true;
    return;
  }
  queueRebuild = (async () => {
    let items = null;
    try {
      items = await api('/queue');
    } catch {
      /* no prefetch: render() reloads the old way and shows the error */
    }
    if (state.view !== 'queue') return;
    // The gates again, as of NOW: an op or a fresh field of typing may have started during
    // the fetch, and each re-requests when it clears.
    if (state.ops > 0) {
      state.queueRefreshPending = true;
      return;
    }
    const field = typingField();
    if (field && !idle) {
      state.queueRefreshPending = true;
      armTypingFlush(field);
      return;
    }
    state.queueRefocus = caretOf(field); // where the caret is at swap time, not when the flush was armed
    state.queuePrefetch = items;
    const m = $('#main');
    if (m) state.queueScroll = m.scrollTop;
    render();
    state.queuePrefetch = null; // consumed synchronously by renderQueue's load; never let it go stale
  })().finally(() => {
    queueRebuild = null;
    if (queueRebuildAgain) {
      queueRebuildAgain = false;
      requestQueueRefresh(); // something changed mid-fetch; this pass may have missed it
    }
  });
}
// Where the caret is, for renderList to put it back after the swap. Null when no Inbox
// field has focus (a blur-triggered flush: you were done there).
function caretOf(field) {
  const card = field && field.closest ? field.closest('.card[data-qid]') : null;
  return card ? { id: card.dataset.qid, tag: field.tagName.toLowerCase(), cls: field.className, start: field.selectionStart, end: field.selectionEnd } : null;
}
function typingField() {
  const m = $('#main');
  const ae = document.activeElement;
  return m && ae && ae !== m && m.contains(ae) && /^(textarea|input)$/i.test(ae.tagName) ? ae : null;
}
// A field inside #main has the keyboard — typing, or a select being changed. A render()
// now would destroy it under you. Selects too, unlike typingField(): that one feeds the
// caret restore, which has nothing to put back in a select.
function mainFieldFocused() {
  const m = $('#main');
  const ae = document.activeElement;
  return !!(m && ae && ae !== m && m.contains(ae) && /^(textarea|input|select)$/i.test(ae.tagName));
}
const typingArmed = new WeakSet();
let typingIdleTimer = null;
// `idle` = the 2s pause fired: rebuild even though the field still has focus (the caret
// is remembered and restored). Without it, only a blur flushes — and a blur that lands
// in ANOTHER field (Tab from the draft to the note box) keeps holding instead.
function flushQueueRefresh(idle) {
  clearTimeout(typingIdleTimer);
  typingIdleTimer = null;
  if (!state.queueRefreshPending || state.ops > 0 || state.view !== 'queue') return;
  const still = typingField();
  if (still && !idle) {
    armTypingFlush(still);
    return;
  }
  state.queueRefreshPending = false;
  const m = $('#main');
  if (m) state.queueScroll = m.scrollTop;
  rebuildQueue(idle);
}
function armTypingFlush(field) {
  const idle = () => {
    clearTimeout(typingIdleTimer);
    // 2s of no typing: rebuild even though the field has focus (rebuildQueue captures the
    // caret at swap time so renderList can restore it).
    typingIdleTimer = setTimeout(() => flushQueueRefresh(true), 2000);
  };
  idle();
  if (typingArmed.has(field)) return;
  typingArmed.add(field);
  field.addEventListener('input', idle);
  // Blur = you're done there. The short delay lets the click that took focus away (a
  // Rewrite button in the same card) land on its button before the card is rebuilt.
  field.addEventListener('blur', () => setTimeout(() => flushQueueRefresh(false), 300));
}

// In-progress Inbox draft edits live in state.queueEdits (keyed by item id) so they
// survive SSE re-renders and tab navigation. Mirror them to localStorage (debounced)
// so they ALSO survive a full page reload / browser restart.
const QUEUE_EDITS_KEY = 'op-queue-edits';
function loadQueueEdits() {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_EDITS_KEY) || '{}') || {};
  } catch {
    return {};
  }
}
let queueEditsTimer = null;
function persistQueueEdits() {
  if (queueEditsTimer) clearTimeout(queueEditsTimer);
  queueEditsTimer = setTimeout(() => {
    try {
      localStorage.setItem(QUEUE_EDITS_KEY, JSON.stringify(state.queueEdits || {}));
    } catch {
      /* storage full/unavailable — edits still persist in memory for this session */
    }
  }, 400);
}

// The shared Rewrite / Shorter / Clean-up trio (draft + refine), wired for any card
// that has an account + a context string — so the Inbox gets the same drafting
// affordances Radar has, not just a linted editor it can't act on.
// The refs the SERVER needs to rebuild the real conversation (post + every comment
// above the target, marked with who wrote what). We send refs, not a hand-built
// string: six call sites each built their own and drifted into seven different ones,
// three of them broken. `context` still rides along as the last-resort fallback.
// Inbox rows produced before chain_json existed have NULL here — that's expected, and
// the server just falls back to a live rebuild or the legacy context string.
function parseChain(raw) {
  try {
    const c = raw ? JSON.parse(raw) : null;
    return Array.isArray(c) && c.length ? c : undefined;
  } catch {
    return undefined;
  }
}

function draftRefs(target) {
  const t = target || {};
  const isT1 = (s) => String(s || '').startsWith('t1_');
  // A reply row has no post snapshot, but its permalink carries the post id:
  // /r/X/comments/{POSTID}/slug/{commentid}/ — recover t3_{POSTID} so re-drafting a reply
  // can rebuild the thread chain. Without this, Rewrite on a reply card had no postRef, so
  // resolveChain could never rebuild, and the draft lost the "don't contradict what you
  // already said in this thread" context (which lives entirely in the chain).
  const fromUrl = String(t.targetUrl || '').match(/\/comments\/([a-z0-9]+)/i);
  return {
    postRef: (t.post && t.post.ref) || t.postRef || (String(t.targetRef || '').startsWith('t3_') ? t.targetRef : undefined) || (fromUrl ? `t3_${fromUrl[1]}` : undefined),
    targetRef: isT1(t.targetRef) ? t.targetRef : isT1(t.commentRef) ? t.commentRef : undefined,
    chain: t.chain, // a persisted Inbox chain, for when there's no live session
  };
}

// While a Claude call is pending, the button shows where it is in line. The CLI is a
// single-file queue (~40s a call), so "…" for two minutes with no explanation read as a
// hang; "2 ahead" is the truth. Polls /health every 3s only while pending.
// This page's own pending human calls, in submission order. The lane is FIFO, so when
// every request in it is ours a call's index here is exactly how many are ahead of it —
// and index 0 is the one drafting. Calls we didn't register (a second tab, Check angles)
// make the lane's queue depth the honest upper bound instead.
const ownPending = [];
function pendingLabel(btn) {
  btn.textContent = '…';
  let stopped = false;
  const token = {};
  ownPending.push(token);
  const tick = async () => {
    if (stopped) return;
    try {
      const h = await api('/health');
      if (stopped) return;
      btn.textContent = pendingText(h.claude, { ahead: ownPending.indexOf(token), total: ownPending.length });
    } catch {
      /* health blip — keep whatever the button says */
    }
  };
  const iv = setInterval(tick, 3000);
  return () => {
    stopped = true;
    clearInterval(iv);
    const i = ownPending.indexOf(token);
    if (i >= 0) ownPending.splice(i, 1);
  };
}
// The button text from /health's `claude` counts: { queued, running, human: { queued,
// running }, background: { … } }. Only the HUMAN lane counts — a Rewrite never waits on the
// background sweep's drafts, so the old "queued behind 3 drafts" (both lanes summed)
// promised a wait that wasn't real. `own` = { ahead, total } from ownPending; without it,
// or with requests in the lane we don't know about, the queue depth is the bound we can
// state ("N ahead"), never "N behind you". An older server sends totals only → the old text.
function pendingText(claude, own) {
  const c = claude || {};
  const human = c.human;
  if (!human) {
    const n = c.queued || 0;
    return n > 0 ? `queued behind ${n} draft${n === 1 ? '' : 's'}` : '…';
  }
  const inLane = (human.running || 0) + (human.queued || 0);
  if (!inLane) return '…'; // ours hasn't registered yet, or just finished
  const o = own || { ahead: 0, total: 1 };
  const ahead = inLane <= o.total ? Math.min(o.ahead, inLane - 1) : human.queued || 0;
  return ahead > 0 ? `queued — ${ahead} ahead` : 'drafting…';
}

function rewriteControls(acct, ctxFn, ed, subreddit, refs = {}, opts = {}) {
  // ...refs is what lets the server rebuild the REAL conversation (post + ancestors +
  // who wrote what). Omit it and drafting silently degrades to the legacy context string.
  // opts.onMachine(text) fires with every draft CLAUDE produced (refine / regenerate /
  // clean-up) so the card can move its baseline: edit_ratio on Mark-posted must measure
  // only the HUMAN delta, and a rewrite the machine did is not your edit. It may return a
  // promise (the Inbox PUTs the baseline to the row) and is AWAITED before the op-gate
  // clears: the deferred rebuild that endOp fires re-reads the row, and un-awaited it read
  // the old baseline. opts.onSettled() fires after every call, once the button is idle.
  const machine = async (text) => {
    if (!text || !opts.onMachine) return;
    try {
      await opts.onMachine(text);
    } catch {
      /* a baseline that fails to save must not undo a rewrite that succeeded */
    }
  };
  const settled = () => {
    if (opts.onSettled) opts.onSettled();
  };
  //
  // REFINE the current draft (the default when you have text + an instruction): sends
  // your on-screen draft to /reddit/refine and edits IT — so a note like "less salesy"
  // changes what's there and your hand-edits survive. This is what "how to rewrite"
  // should have always done; it used to REGENERATE from scratch and throw your edits away.
  async function refineCurrent(instruction, btn, doneMsg) {
    const label = btn.textContent;
    btn.disabled = true;
    const stop = pendingLabel(btn);
    beginOp();
    try {
      const res = await api(`/accounts/${acct.id}/reddit/refine`, { method: 'POST', body: { context: ctxFn(), draft: ed.get(), instruction, subreddit, ...refs } });
      if (res.draft) {
        ed.set(res.draft);
        await machine(res.draft);
      }
      toast(doneMsg || 'Revised.');
    } catch (e) {
      toast(e.message, true);
    } finally {
      stop();
      btn.disabled = false;
      btn.textContent = label;
      endOp();
      settled();
    }
  }
  // REGENERATE a fresh take from scratch — the escape hatch when the draft is just wrong
  // and you want a different angle. Only when the box is empty (and any typed guidance
  // still rides along as a hint).
  async function regenerate(btn, guidance) {
    const label = btn.textContent;
    btn.disabled = true;
    const stop = pendingLabel(btn);
    beginOp();
    try {
      const res = await api(`/accounts/${acct.id}/reddit/draft`, { method: 'POST', body: { context: ctxFn() + (guidance ? `\n\n(Guidance: ${guidance})` : ''), subreddit, ...refs } });
      if (res.draft) {
        ed.set(res.draft);
        await machine(res.draft);
      }
      toast('Fresh draft.');
    } catch (e) {
      toast(e.message, true);
    } finally {
      stop();
      btn.disabled = false;
      btn.textContent = label;
      endOp();
      settled();
    }
  }
  // The feedback box: say what to change / what's off, then Rewrite edits the CURRENT
  // draft accordingly. Empty + Rewrite = a fresh regenerate. Enter triggers Rewrite.
  const directionInput = el('input', { className: 'mini-input', placeholder: 'what to change (optional)…', title: 'Type what you want changed about the current draft (e.g. "less salesy", "drop the first line", "it’s too long") — Rewrite edits THIS draft. Leave it empty for a fresh take from scratch.' });
  const rewriteBtn = el('button', { className: 'btn sm ghost' }, '↻ Rewrite');
  rewriteBtn.onclick = () => {
    const g = directionInput.value.trim();
    // Guidance + an existing draft → refine it. Otherwise regenerate (carrying any guidance).
    if (g && ed.get().trim()) refineCurrent(g, rewriteBtn, 'Revised.');
    else regenerate(rewriteBtn, g);
  };
  directionInput.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      rewriteBtn.click();
    }
  };
  const shorterBtn = el('button', { className: 'btn sm ghost', title: 'Shorten the current draft (keeps your edits).' }, 'Shorter');
  shorterBtn.onclick = () => (ed.get().trim() ? refineCurrent('make it noticeably shorter and more casual', shorterBtn, 'Shortened.') : regenerate(shorterBtn, 'make it short and casual'));
  const cleanBtn = el('button', { className: 'btn sm ghost', title: 'Remove flagged AI tells — or, if none are flagged, rewrite for a more human read. The linter only sees surface patterns, so a tell-free draft can still read robotic.' }, '✨ Clean up');
  cleanBtn.onclick = async () => {
    const tells = ed.tells();
    cleanBtn.disabled = true;
    const stop = pendingLabel(cleanBtn);
    beginOp();
    try {
      // Always do something useful. A draft can clear the surface denylist and still
      // read obviously AI (no stance, symmetric hedging, four tidy paragraphs) — so with
      // no tells flagged, fall back to a general "sound like a real person" pass instead
      // of refusing. This is the humanize button the shared card was missing.
      const instruction = tells.length
        ? 'remove these AI tells while keeping the substance and voice: ' + tells.join(', ')
        : 'Rewrite so it reads like a real person wrote it: vary the rhythm, take a clear stance, cut anything that sounds like AI, keep the substance and the account’s voice.';
      const res = await api(`/accounts/${acct.id}/reddit/refine`, { method: 'POST', body: { context: ctxFn(), draft: ed.get(), instruction, subreddit, avoidTells: tells.length ? tells : undefined, ...refs } });
      if (res.draft) {
        ed.set(res.draft);
        await machine(res.draft);
      }
      toast(tells.length ? 'Cleaned up.' : 'Rewrote for a more human read.');
    } catch (e) {
      toast(e.message, true);
    } finally {
      stop();
      cleanBtn.disabled = false;
      cleanBtn.textContent = '✨ Clean up';
      endOp();
      settled();
    }
  };
  return { directionInput, rewriteBtn, shorterBtn, cleanBtn, rewrite: () => rewriteBtn.click(), clean: () => cleanBtn.click() };
}

function radarCard(acct, r, rank) {
  const p = r.post;
  const ctx = () =>
    r.commentRef
      ? `Post in r/${p.subreddit}: ${p.title}\n${p.text || ''}\n\nReplying to this comment by u/${r.commentAuthor}:`
      : `Post in r/${p.subreddit} by u/${p.author}:\nTitle: ${p.title}\n${p.text || ''}`;

  // Durable edits: seed from any prior edit so a re-render (view switch, SSE) never
  // discards what you typed; persist every keystroke back onto the item.
  const { body, ed, stateChip, paceHold } = oppCardBody({
    acct,
    rank,
    subreddit: p.subreddit,
    title: p.title,
    commentRef: r.commentRef,
    commentAuthor: r.commentAuthor,
    reason: r.reason,
    post: p,
    dupPct: r.dupPct,
    dup: r.dup,
    queued: r.queued,
    draftSeed: r.edited ?? r.draft ?? '',
    onEdit: (v) => (r.edited = v),
  });
  // r.draft is the baseline Mark-posted reports as draftText; a machine rewrite moves it
  // so edit_ratio only ever measures what YOU changed afterwards.
  const rw = rewriteControls(acct, ctx, ed, p.subreddit, draftRefs({ post: p, targetRef: r.targetRef }), { onMachine: (t) => (r.draft = t) });

  const card = el('div', { className: 'card', tabIndex: 0 });
  function setState(s) {
    r.state = s;
    card.classList.toggle('is-copied', s === 'copied');
    card.classList.toggle('is-posted', s === 'posted');
    if (s === 'copied') {
      stateChip.className = 'card-state copied';
      stateChip.textContent = 'copied';
      stateChip.style.display = '';
    } else if (s === 'posted') {
      stateChip.className = 'card-state posted';
      stateChip.textContent = 'posted ✓';
      stateChip.style.display = '';
    }
  }

  const copyOpen = el('button', { className: 'btn sm primary' + (paceHold ? ' dim' : '') }, '📋 Copy & open thread');
  copyOpen.onclick = async () => {
    try {
      await navigator.clipboard.writeText(ed.get());
    } catch {
      /* clipboard may be blocked; still open the thread */
    }
    // Open the SPECIFIC target — the comment permalink when this pick targets a
    // comment, otherwise the post — so you land where you'll actually reply.
    await openInAccount(acct, r.targetUrl || p.url);
    setState('copied');
    awaitPost(acct, { targetRef: r.targetRef, targetUrl: r.targetUrl, subreddit: p.subreddit, draftText: r.draft, postedText: ed.get() }, () => setState('posted'));
    toast(`Copied — opened in ${acct.handle}'s window. When you’ve posted, tab back here — it usually finds your reply automatically.`);
  };
  async function doMark() {
    const ok = await markPosted(acct, { targetRef: r.targetRef, targetUrl: r.targetUrl, subreddit: p.subreddit, draftText: r.draft, postedText: ed.get() });
    if (ok) setState('posted');
  }
  const markBtn = el('button', { className: 'btn sm' }, 'Mark posted');
  markBtn.onclick = doMark;

  // Save to the durable Inbox (the quick-scan → save-the-search promote). Sends the
  // pick + the machine draft, with the CURRENT editor text riding along as `edited` when
  // it differs, so a saved draft keeps your edits without being scored as the machine's.
  async function doSave(btn) {
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
      const res = await api(`/accounts/${acct.id}/queue-picks`, { method: 'POST', body: { picks: [radarPickPayload(r, ed.get())] } });
      r.queued = res.saved ? 'new' : r.queued || 'new';
      btn.textContent = res.saved ? 'Saved to Inbox ✓' : queuedWhy(r.queued);
      refreshBadge();
    } catch (e) {
      toast(e.message, true);
      btn.textContent = label;
    } finally {
      btn.disabled = false;
    }
  }
  const saveBtn = el('button', { className: 'btn sm ghost' }, '📥 Save to Inbox');
  saveBtn.onclick = () => doSave(saveBtn);

  card.append(
    body,
    el(
      'div',
      { className: 'actions', style: 'margin-top:10px;flex-wrap:wrap' },
      copyOpen,
      p.url ? openAccountBtn(acct, p.url, 'Open post') : '',
      el('button', { className: 'btn sm', onclick: () => openRedditThread(acct, p) }, 'View comments'),
      rw.directionInput,
      rw.rewriteBtn,
      rw.shorterBtn,
      rw.cleanBtn,
      copyBtn(() => ed.get(), 'Copy'),
      saveBtn,
      markBtn,
    ),
  );
  if (r.state) setState(r.state); // restore lifecycle across re-renders
  return {
    node: card,
    id: r.targetRef || p.ref, // the keyboard cursor survives a re-paint by this, not by index
    actions: {
      copyOpen: () => copyOpen.click(),
      mark: doMark,
      edit: () => ed.ta.focus(),
      rewrite: rw.rewrite,
      clean: rw.clean,
      save: () => saveBtn.click(),
      open: () => openInAccount(acct, r.targetUrl || p.url), // look, don't copy
      view: () => openRedditThread(acct, p),
    },
    isQueued: () => !!r.queued,
    payload: () => radarPickPayload(r, ed.get()),
    markSaved: () => {
      r.queued = r.queued || 'new';
      saveBtn.textContent = 'Saved to Inbox ✓';
    },
  };
}

// The subset of a Radar pick we send to Save-to-Queue: a compact post snapshot + the
// MACHINE draft as draftText — the baseline the Inbox's Mark-posted measures edit_ratio
// against — and your editor text as `edited`, only when it differs. Sending the edited
// text AS the draft made the Inbox score your own rewrite as "pasted through"
// (edit_ratio ~0) and learn nothing from it. Mirrors postSnapshot server-side; the server
// keeps `edited` inside post_json and the live row exposes it as it.edited.
function radarPickPayload(r, editorText) {
  const p = r.post || {};
  const draftText = r.draft || '';
  return {
    targetRef: r.targetRef,
    targetUrl: r.targetUrl,
    subreddit: p.subreddit,
    commentRef: r.commentRef,
    commentAuthor: r.commentAuthor,
    reason: r.reason,
    draftText,
    edited: typeof editorText === 'string' && editorText !== draftText ? editorText : undefined,
    dupPct: r.dupPct,
    dup: r.dup, // or a Save-to-Inbox card silently loses the label the scan computed
    post: {
      ref: p.ref,
      id: p.id,
      subreddit: p.subreddit,
      title: p.title,
      text: p.text,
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
      createdAt: p.createdAt,
      // The sub's crowd line this post was judged against. Without it every saved pick fell
      // back to the sub-blind default, so a busy-sub pick the Radar chose at 130 comments
      // was expired by the Inbox on the next read — drafted, saved, gone.
      crowdAbove: p.crowdAbove,
    },
  };
}

// A draft card for the Respond tab / in-thread drafting, built from the SAME shared
// pieces as Radar and Inbox — oppCardBody (chips, why-metrics, freshness, lint-aware
// editor) + the Rewrite/Shorter/Clean-up trio + the copy&open → mark-posted lifecycle.
// A draft you get from a pasted link should behave exactly like one the radar found,
// not be a bare textarea with fewer options.
function respondCard(acct, drafted, ctxFn, target) {
  const t = target || {};
  const { body, ed, stateChip, paceHold } = oppCardBody({
    acct,
    kind: t.commentRef ? 'reply' : null,
    subreddit: t.subreddit,
    title: t.title,
    commentRef: t.commentRef,
    commentAuthor: t.commentAuthor,
    reason: drafted.summary,
    post: t.post,
    draftSeed: drafted.draft ?? '',
    editorLabel: 'Draft — edit, then copy',
  });
  // drafted.draft is what Mark-posted reports as the baseline — move it with each machine rewrite.
  const rw = rewriteControls(acct, ctxFn, ed, t.subreddit, draftRefs(t), { onMachine: (v) => (drafted.draft = v) });
  const card = el('div', { className: 'card', tabIndex: 0, style: 'margin:8px 0' });
  const setState = (s) => {
    card.classList.toggle('is-copied', s === 'copied');
    card.classList.toggle('is-posted', s === 'posted');
    stateChip.className = 'card-state ' + s;
    stateChip.textContent = s === 'posted' ? 'posted ✓' : 'copied';
    stateChip.style.display = '';
  };

  const copyOpen = el('button', { className: 'btn sm primary' + (paceHold ? ' dim' : '') }, '📋 Copy & open');
  copyOpen.onclick = async () => {
    try {
      await navigator.clipboard.writeText(ed.get());
    } catch {
      /* clipboard may be blocked; still open the thread */
    }
    if (t.targetUrl) await openInAccount(acct, t.targetUrl); // land on the exact comment/post
    setState('copied');
    awaitPost(acct, { targetRef: t.targetRef, targetUrl: t.targetUrl, subreddit: t.subreddit, draftText: drafted.draft, postedText: ed.get() }, () => setState('posted'));
    toast(`Copied — opened in ${acct.handle}'s window. Tab back after posting — it usually reconciles automatically.`);
  };
  const markBtn = el('button', { className: 'btn sm' }, '✓ Mark posted');
  markBtn.onclick = async () => {
    const ok = await markPosted(acct, { targetRef: t.targetRef, targetUrl: t.targetUrl, subreddit: t.subreddit, draftText: drafted.draft, postedText: ed.get() });
    if (ok) setState('posted');
  };

  card.append(body, el('div', { className: 'actions', style: 'margin-top:10px;flex-wrap:wrap' }, copyOpen, markBtn, rw.directionInput, rw.rewriteBtn, rw.shorterBtn, rw.cleanBtn));
  return card;
}

async function genRedditDraft(acct, context, box, btn, target) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Drafting…';
  try {
    const r = await api(`/accounts/${acct.id}/reddit/draft`, { method: 'POST', body: { context, subreddit: target && target.subreddit, ...draftRefs(target) } });
    box.replaceChildren(respondCard(acct, r, () => context, target));
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

// Shared thread renderer: a post header + "Draft reply to post", then the flattened
// comments each with their own "Draft reply" and "Open" (the comment's permalink).
// Used by the View-comments modal AND the Respond tab. opts.focusRef highlights and
// scrolls to a specific comment (when you pasted a comment link). Each draft lands
// in a box right under the thing it replies to.
function threadView(acct, d, opts = {}) {
  const post = d.post || {};
  const focusRef = opts.focusRef || null;
  const wrap = el('div', {});
  const postDraftBox = el('div', {});
  const draftForPost = el('button', { className: 'btn primary sm' }, '🤖 Draft reply to post');
  const draftPost = () =>
    genRedditDraft(acct, `Post in r/${post.subreddit} by u/${post.author}:\nTitle: ${post.title}\n${post.text || ''}`, postDraftBox, draftForPost, {
      targetRef: post.ref,
      targetUrl: post.url,
      subreddit: post.subreddit,
      title: post.title,
      post, // full scorePost metrics → same why-metrics/freshness chips as Radar
    });
  draftForPost.onclick = draftPost;

  wrap.append(
    el(
      'div',
      { className: 'top', style: 'flex-wrap:wrap;gap:6px' },
      el('span', { className: 'pill' }, 'r/' + (post.subreddit || '?')),
      el('span', { className: 'by' }, 'u/' + (post.author || '?')),
      typeof post.score === 'number' ? el('span', { className: 'pill' }, post.score + ' pts') : '',
      accountChip(acct),
      post.url ? openAccountBtn(acct, post.url, 'Open post') : '',
    ),
    el('div', { className: 'name', style: 'font-size:16px;margin:8px 0 6px' }, post.title || '(untitled)'),
    post.text ? el('div', { className: 'screen' }, post.text) : '',
    el('div', { className: 'actions', style: 'margin:8px 0' }, draftForPost),
    postDraftBox,
  );

  const commentsBox = el('div', { style: 'margin-top:12px;border-top:1px solid var(--hair);padding-top:12px' });
  commentsBox.append(el('div', { className: 'pill', style: 'margin-bottom:10px' }, (d.comments || []).length + ' comments'));
  if (!(d.comments || []).length) commentsBox.append(el('div', { className: 'empty' }, 'No comments yet.'));
  let focusNode = null;
  let focusDraft = null; // set WITH focusNode, so 'found it' and 'can draft it' never disagree
  for (const c of d.comments || []) {
    const isFocus = !!focusRef && c.ref === focusRef;
    const draftBox = el('div', {});
    const draftBtn = el('button', { className: 'btn sm primary' }, '🤖 Draft reply');
    const draftComment = () =>
      genRedditDraft(acct, `Post in r/${post.subreddit}: ${post.title}\n${post.text || ''}\n\nReplying to this comment by u/${c.author}:\n${c.text}`, draftBox, draftBtn, {
        targetRef: c.ref,
        targetUrl: c.url || post.url,
        subreddit: post.subreddit,
        title: post.title,
        commentRef: c.ref, // → "↳ reply targets a comment by u/x" + the reply chip
        commentAuthor: c.author,
        post,
      });
    draftBtn.onclick = draftComment;
    const node = el(
      'div',
      { className: 'comment' + (isFocus ? ' kbactive' : ''), style: `margin-left:${Math.min(c.depth, 6) * 16}px` },
      el(
        'div',
        { className: 'top' },
        el('span', { className: 'by' }, 'u/' + c.author),
        el('span', { className: 'pill' }, c.score + ' pts'),
        isFocus ? el('span', { className: 'pill pill--fresh' }, '↳ the comment you linked') : '',
        c.url ? openAccountBtn(acct, c.url, 'Open') : '',
      ),
      el('div', { className: 'txt' }, c.text),
      el('div', { className: 'actions', style: 'margin-top:6px' }, draftBtn),
      draftBox,
    );
    if (isFocus) {
      focusNode = node;
      focusDraft = draftComment;
    }
    commentsBox.append(node);
  }
  // If you pasted a comment link but that comment isn't in the thread (removed,
  // collapsed, or too deep), say so instead of silently showing an unrelated list.
  if (focusRef && !focusNode) {
    commentsBox.insertBefore(el('div', { className: 'lint warn', style: 'margin-bottom:10px' }, '↳ the specific comment you linked isn’t shown here (it may be removed, collapsed, or very deep). You can still reply to the post or another comment.'), commentsBox.children[1] || null);
  }
  wrap.append(commentsBox);
  if (focusNode) setTimeout(() => focusNode.scrollIntoView({ behavior: 'smooth', block: 'center' }), 60);
  // Auto-draft (Respond only — see opts.autoDraft). Comment link → reply to THAT
  // comment; post link → reply to the post. A comment link whose comment isn't in the
  // thread drafts NOTHING: a post reply is a different artifact aimed at someone else,
  // and silently substituting it would spend ~40s of quota on the wrong thing. Separate
  // timeout from the scroll so neither is hostage to the other.
  const autoTarget = focusRef ? focusDraft : draftPost;
  if (opts.autoDraft && autoTarget) setTimeout(autoTarget, 0);
  return wrap;
}

async function openRedditThread(acct, p) {
  openModal(el('div', {}, el('h2', {}, 'Loading thread…')));
  let d;
  try {
    d = await api(`/accounts/${acct.id}/reddit/comments?ref=${encodeURIComponent(p.ref)}`);
  } catch (e) {
    openModal(el('div', {}, el('h2', {}, 'Could not load thread'), el('p', {}, e.message)));
    return;
  }
  if (!d.post) d.post = p;
  openModal(
    el(
      'div',
      {},
      // View-comments is for READING. Never auto-draft here: every draft is a ~40s
      // Claude call on the user's subscription, and peeking at a thread is not a
      // request for a reply. Explicit, so a future edit can't flip the default.
      threadView(acct, d, { autoDraft: false }),
      el('div', { className: 'modal-foot' }, el('span', { className: 'guard-line' }, 'draft a reply to the post or any comment, then copy it into Reddit yourself'), el('div', { className: 'actions' }, el('button', { className: 'btn ghost', onclick: closeModal }, 'Close'))),
    ),
  );
}

// The Respond tab: paste a Reddit post/comment link you found while browsing, load
// the thread, and draft a reply to the post or any comment (copy-only).
async function renderRespond(main) {
  const acct = state.accounts.find((a) => a.id === state.selectedAccount) || state.accounts[0];
  if (!acct) {
    main.append(viewHead('Respond', 'Paste a Reddit link and get help drafting a reply.'), el('div', { className: 'empty' }, 'Add a Reddit account first.'));
    return;
  }
  state.selectedAccount = acct.id;
  renderRail();
  const input = el('input', { placeholder: 'Paste a Reddit post or comment link…', style: 'width:100%' });
  const loadBtn = el('button', { className: 'btn primary sm' }, 'Load');
  // Default ON: pasting a link here means "I want to reply to this". The opt-out is for
  // when you just want to read the thread — each draft is a ~40s subscription call.
  const auto = el('input', { type: 'checkbox' });
  try {
    auto.checked = localStorage.getItem('op-respond-autodraft') !== '0';
  } catch {
    auto.checked = true;
  }
  auto.onchange = () => {
    try {
      localStorage.setItem('op-respond-autodraft', auto.checked ? '1' : '0');
    } catch {
      /* storage unavailable — the choice just won't persist */
    }
  };
  const autoLabel = el('label', { className: 'guard-line', style: 'display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap', title: 'Start drafting as soon as the thread loads — for a comment link, a reply to that comment; for a post link, a reply to the post.' }, auto, 'Auto-draft on load');
  main.append(viewHead('Respond', `${acct.handle} · paste a link to something you found while browsing, then draft a reply to the post or any comment`, el('span', { className: 'chip chip--browser' }, 'copy-only')));
  main.append(el('div', { className: 'card', style: 'display:flex;gap:8px;align-items:center' }, el('div', { style: 'flex:1;min-width:0' }, input), autoLabel, loadBtn));
  const out = el('div', {});
  main.append(out);

  async function load() {
    const url = input.value.trim();
    if (!url) return toast('Paste a Reddit post or comment link first.', true);
    if (!acct.connected) return toast('Connect this account to Reddit first (Radar → Connect).', true);
    out.replaceChildren(el('div', { className: 'loading-row' }, el('span', { className: 'spinner' }), el('span', {}, 'Loading thread…')));
    try {
      const d = await api(`/accounts/${acct.id}/reddit/thread?url=${encodeURIComponent(url)}`);
      out.replaceChildren(el('div', { className: 'card' }, threadView(acct, d, { focusRef: d.focusRef, autoDraft: auto.checked })));
    } catch (e) {
      out.replaceChildren(el('div', { className: 'empty' }, 'Could not load: ' + e.message));
    }
  }
  loadBtn.onclick = load;
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      load();
    }
  };
  // Arrived from a Radar "Draft" click: the link is already known, so load it as if
  // pasted. Consumed on read — a later manual visit starts blank.
  if (state.respondPrefill) {
    input.value = state.respondPrefill;
    state.respondPrefill = null;
    load();
  }
}

async function renderRadarView(main) {
  // Same reason as the Accounts tab: this view gates on acct.connected, and a window
  // you closed since page-load won't be reflected in the cached snapshot.
  await loadAccounts().catch(() => {});
  const acct = state.accounts.find((a) => a.id === state.selectedAccount) || state.accounts[0];
  if (!acct) {
    main.append(
      viewHead('Radar', 'Watch subreddits, rank opportunities, and draft replies to copy.'),
      el('div', { className: 'firstrun' }, el('h3', {}, 'Welcome to OpenPresence'), el('ol', {}, el('li', {}, el('span', {}, 'Add a Reddit account — '), el('button', { className: 'btn sm primary', onclick: openAddAccount }, '+ Add account')), el('li', {}, 'Connect it to Reddit'), el('li', {}, 'Add subreddits to watch'), el('li', {}, 'Scan for opportunities'))),
    );
    return;
  }
  state.selectedAccount = acct.id;
  renderRail();
  // First-run guidance until the account is connected with subreddits set.
  const hasSubs = (((acct.config && acct.config.subreddits) || '') + '').trim().length > 0;
  // An account that's ALREADY set up (it has a saved login profile, or watched subs)
  // and just isn't connected right now doesn't need onboarding read back to it — it
  // needs one button. Only a genuinely new account gets the checklist.
  const setUpBefore = !!acct.hasProfile || hasSubs;
  if (setUpBefore && !acct.connected) {
    // Already set up, just not connected right now (window closed, or still resuming
    // at boot). One line + one button — never the onboarding checklist again.
    const reconnect = el('button', { className: 'btn sm primary' }, 'Connect / re-login');
    reconnect.onclick = () => doConnect(acct, reconnect);
    main.append(
      el(
        'div',
        { className: 'card', style: 'margin-bottom:16px;display:flex;gap:10px;align-items:center;flex-wrap:wrap' },
        acct.resuming ? el('span', { className: 'pill' }, '⟳ connecting…') : el('span', { className: 'pill pill--warn' }, '○ not connected'),
        el(
          'span',
          { className: 'guard-line', style: 'flex:1;min-width:220px;margin:0' },
          acct.resuming
            ? `Restoring ${acct.handle}'s saved login — the browser window is opening…`
            : `${acct.handle}'s Reddit window isn’t open, so scanning and drafting are paused. Your login is saved — this just re-opens it.`,
        ),
        acct.resuming ? '' : reconnect,
      ),
    );
  } else if (!acct.connected || !hasSubs) {
    const connect = el('button', { className: 'btn sm primary' }, acct.connected ? 'Re-connect' : 'Connect to Reddit');
    connect.onclick = () => doConnect(acct, connect);
    // While the boot-resume is restoring this account, don't tell the user to log in —
    // we're re-opening their saved login right now, and the SSE 'accounts' event will
    // flip this to done on its own within a few seconds.
    const loginStep = acct.connected
      ? el('li', { className: 'done' }, el('span', {}, 'Logged into Reddit ✓'))
      : acct.resuming
        ? el('li', {}, el('span', {}, 'Restoring your saved login — the browser window is opening…'))
        : el('li', {}, el('span', {}, 'Log into Reddit once — '), connect);
    main.append(
      el(
        'div',
        { className: 'firstrun', style: 'margin-bottom:16px' },
        el('h3', {}, `Finish setup for ${acct.handle}`),
        el(
          'ol',
          {},
          el('li', { className: 'done' }, 'Account added'),
          loginStep,
          el('li', { className: hasSubs ? 'done' : '' }, hasSubs ? 'Subreddits set ✓' : 'Add subreddits to watch below, then Save'),
          el('li', {}, 'Scan for opportunities'),
        ),
      ),
    );
  }
  await renderRadar(main, acct, platformInfo(acct.platform));
}

// Shared "log into Reddit" flow, used by the radar and the first-run checklist.
async function doConnect(acct, btn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Opening browser…';
  toast('A browser window is opening — log into Reddit there; it detects you automatically.');
  try {
    const r = await api(`/accounts/${acct.id}/reddit/connect`, { method: 'POST' });
    toast('Connected as u/' + r.user);
    await loadAccounts();
    render();
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

async function renderAccounts(main) {
  // state.accounts is a snapshot; connectivity changes behind it (you close a Reddit
  // window and nothing tells us). This tab is ABOUT connection state, so read it live
  // on entry — otherwise it stays wrong until you click Check health.
  await loadAccounts().catch(() => {});
  // One connected Reddit account: offer "Add" only until there is one.
  let add = '';
  if (!state.accounts.length) {
    add = el('button', { className: 'btn primary sm' }, '+ Add account');
    add.onclick = openAddAccount;
  }
  main.append(viewHead('Account', 'Your Reddit account reads through its own logged-in browser window. Keep that window open (minimized is fine) — scans read through it, so closing it pauses scanning until you re-connect.', add));

  if (!state.accounts.length) {
    main.append(el('div', { className: 'empty' }, 'No account yet. Add your Reddit account to begin.'));
    return;
  }
  for (const a of state.accounts) {
    const persona = el('button', { className: 'btn sm ghost' }, 'Persona');
    const learn = el('button', { className: 'btn sm ghost' }, a.learned === 'approved' ? '🧠 Learned' : a.learned === 'draft' ? '🧠 Learned · review' : '🧠 Learn account');
    if (a.learned === 'draft') learn.classList.add('warn');
    learn.onclick = () => openLearn(a);
    const del = el('button', { className: 'btn sm danger' }, 'Remove');
    const health = el('button', { className: 'btn sm ghost' }, '❤ Check health');
    health.onclick = async () => {
      health.disabled = true;
      health.textContent = 'Checking…';
      try {
        const r = await api(`/accounts/${a.id}/health`);
        const parts = [];
        // Rate-limited = nothing was re-tested; say so rather than pass cached values off as fresh.
        if (r.rateLimited) parts.push('Reddit is rate-limiting — couldn’t re-test, showing the last known values');
        parts.push(r.connected || r.karma != null ? `Karma ${r.karma ?? '?'} · ${r.ageDays ?? '?'}d old` : 'karma/age need Connect');
        toast(parts.join(' · '));
        await loadAccounts();
        render();
      } catch (e) {
        toast(e.message, true);
      } finally {
        health.disabled = false;
        health.textContent = '❤ Check health';
      }
    };
    persona.onclick = () => openPersona(a);
    del.onclick = async () => {
      if (!confirm(`Remove ${a.handle}? Its logged-in browser profile is closed and forgotten.`)) return;
      await api(`/accounts/${a.id}`, { method: 'DELETE' });
      await loadAccounts();
      render();
    };
    const m = a.meta;
    const isReddit = a.platform === 'reddit';
    const metaRow = isReddit
      ? el(
          'div',
          { className: 'acct-meta' },
          m && m.karma != null ? el('span', { className: 'pill' }, m.karma + ' karma') : '',
          m && m.age_days != null ? el('span', { className: 'pill' }, m.age_days + 'd old') : '',
        )
      : '';
    // Usage meter (#11): how hard this account has driven Claude (drafts + a notional
    // cost the CLI reports) and how many replies you recorded today. Deliberately framed
    // as ACTIVITY, not remaining quota — the CLI can't report the Max cap headlessly.
    const u = a.usage;
    // Total tokens (input + output) the CLI reported, not the notional cost — on a Max
    // subscription you don't pay per token, so the dollar figure was meaningless; tokens
    // are the truer "how hard did I drive Claude" volume. Compact: 24.5k / 1.2M.
    const tok = (n) => {
      const t = Number(n) || 0;
      if (t >= 1e6) return (t / 1e6).toFixed(t >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
      if (t >= 1e3) return (t / 1e3).toFixed(t >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
      return String(t);
    };
    const toks = (w) => tok((w.inputTokens || 0) + (w.outputTokens || 0));
    const usageRow =
      isReddit && u
        ? el(
            'div',
            {
              className: 'acct-meta',
              style: 'margin-top:6px',
              title: 'Claude usage this account has driven (drafts = CLI calls; tokens = input+output the CLI reported) plus replies you recorded today. This is your activity to help pace the weekly Max cap — NOT remaining quota, which the CLI can’t report.',
            },
            el('span', { className: 'pill pill--muted' }, `today: ${u.today.calls} draft${u.today.calls === 1 ? '' : 's'} · ${toks(u.today)} tok · ${u.postsToday} posted`),
            el('span', { className: 'pill pill--muted' }, `7d: ${u.week.calls} drafts · ${toks(u.week)} tok`),
          )
        : '';
    // Connect lived only on the Radar tab, so the Accounts card told you to connect
    // ("not connected") with no way to do it. Put
    // the action where the instruction is, when the account actually needs it.
    const actions = [health, persona, learn, del];
    if (isReddit && !a.connected && !a.resuming) {
      const connect = el('button', { className: 'btn sm primary' }, a.hasProfile || a.status === 'reconnect_required' ? 'Re-connect' : 'Connect to Reddit');
      connect.onclick = () => doConnect(a, connect);
      actions.unshift(connect);
    }
    main.append(
      el(
        'div',
        { className: 'card row' },
        el(
          'div',
          { className: 'meta' },
          el(
            'div',
            { className: 'top' },
            el('span', { className: 'name' }, a.display || a.handle),
            el('span', { className: 'chip' }, a.platform),
            // Order matters. `resuming` wins: at boot we're restoring this very session,
            // so neither "not connected" (tells you to click Connect) nor a stale
            // reconnect_required from last run is true yet. Otherwise a dead session
            // still has its page OPEN, so `connected` alone would read green while every
            // read silently returns nothing — prefer the status the scheduler sets.
            isReddit
              ? a.resuming
                ? el('span', { className: 'pill', title: 'Restoring your saved login — the browser window is opening.' }, '⟳ connecting…')
                : a.status === 'reconnect_required'
                  ? el('span', { className: 'pill pill--warn', title: 'Your Reddit session expired — background scans are skipping this account until you re-connect.' }, '⚠ reconnect required')
                  : el('span', { className: 'pill', title: a.connected ? 'Reading through this account’s open Reddit window. Keep it open (minimized is fine) — closing it pauses scans for this account.' : 'No open Reddit session — background scans skip this account. Click Connect to open its window and log in.' }, a.connected ? '● connected' : '○ not connected')
              : '',
          ),
          el('div', { className: 'sub' }, a.handle),
          metaRow,
          usageRow,
        ),
        el('div', { className: 'actions' }, ...actions),
      ),
    );
  }
  // Global Reddit read budget (shared IP, R4) — one line, since it isn't per-account.
  // Appended SYNCHRONOUSLY as an empty placeholder, then FILLED when /health resolves,
  // so a re-render (SSE) landing mid-fetch can't append a duplicate line — a superseded
  // render's late fill just lands on its own detached node.
  const readsLine = el('div', { className: 'guard-line', style: 'margin-top:10px', title: 'Reddit reads this hour. A safety ceiling to stay well under Reddit’s rate limits — automation eases off near it; your manual actions always run.' });
  main.append(readsLine);
  api('/health')
    .then((h) => {
      if (!h.reddit) return;
      const rl = h.reddit.rateLimitedUntil;
      readsLine.textContent = (rl ? `⚠ Reddit is rate-limiting — automation paused until ${new Date(rl).toLocaleTimeString()}. ` : '') + `Reddit reads this hour: ${h.reddit.readsThisHour} / ${h.reddit.readBudget}`;
    })
    .catch(() => {
      /* health unavailable — leave the line empty */
    });
}

// Learn account: read this account's own Reddit history and describe who it has said it
// is + how it actually writes. Explicitly a REVIEW screen — nothing here reaches a draft
// until you approve it, because a profile colours every reply this account writes.
function openLearn(a) {
  const facts = el('textarea', { style: 'min-height:150px', placeholder: 'Nothing learned yet — or write it yourself.' });
  const voice = el('textarea', { style: 'min-height:120px', placeholder: 'Nothing learned yet — or write it yourself.' });
  const status = el('div', { className: 'subtle' }, 'Loading…');
  const run = el('button', { className: 'btn ghost' }, 'Learn from history');
  const approve = el('button', { className: 'btn primary' }, 'Approve & use');
  const saveDraft = el('button', { className: 'btn ghost' }, 'Save without approving');
  let approved = false;
  let dirty = false; // the user has typed — the in-flight load must not overwrite them
  // We never saw what's stored, so we must not let anything overwrite it. Only a
  // successful learn clears this: a fresh read is authoritative content in its own right.
  let unseen = false;
  let superseded = false; // a learn finished — the initial load's result is stale now
  facts.oninput = voice.oninput = () => (dirty = true);
  const setSaving = (on) => (approve.disabled = saveDraft.disabled = !on || unseen);

  const paint = (p, extra) => {
    approved = p?.status === 'approved';
    if (!dirty) {
      facts.value = p?.facts || '';
      voice.value = p?.voice || '';
    }
    approve.textContent = approved ? 'Save & keep using' : 'Approve & use';
    const when = p?.learned_at ? new Date(p.learned_at).toLocaleString() : null;
    status.textContent = !p
      ? 'Not learned yet. Reading this account’s history takes ~40s.'
      : `${approved ? '✓ Approved — shaping this account’s drafts' : '⚠ Draft — NOT used until you approve it'}${when ? ` · last read ${when}` : ''}${p.sample_n ? ` · from ${p.sample_n} of its own posts/comments` : ''}${extra ? ` · ${extra}` : ''}`;
    status.className = 'subtle' + (p && !approved ? ' warn' : '');
  };

  // A learn can finish before this does; its result is the newer truth, so a late
  // arrival here must not repaint over it (or re-lock saving on a profile we now have).
  api(`/accounts/${a.id}/profile`)
    .then((p) => {
      if (!superseded) paint(p);
    })
    .catch((e) => {
      if (superseded) return;
      // A failed load must NOT render as "not learned yet" with empty boxes: saving from
      // that state would overwrite a profile we never managed to show. Say so, and take
      // saving off the table until we actually have content.
      status.textContent = `Couldn’t load this account’s profile: ${e.message}. Close and reopen, or read the history — saving is disabled so nothing gets overwritten.`;
      status.className = 'subtle warn';
      unseen = true;
      setSaving(false);
    });

  run.onclick = async () => {
    if (facts.value.trim() || voice.value.trim()) {
      if (!confirm('Re-reading history replaces what’s below with a fresh draft, and it will need approving again. Continue?')) return;
    }
    superseded = true; // whatever the initial load returns now, this read is newer
    run.disabled = true;
    setSaving(false);
    run.textContent = 'Reading history…';
    status.textContent = 'Fetching this account’s posts and comments, then asking Claude to describe them. ~40s.';
    try {
      const p = await api(`/accounts/${a.id}/learn`, { method: 'POST', body: {} });
      dirty = false; // a fresh read supersedes whatever was in the boxes
      unseen = false; // and it's real content, so saving is safe again even if the load failed
      paint(p, `read ${p.samplePosts} posts + ${p.sampleComments} comments`);
      a.learned = p?.status ?? null; // a re-learn dropped it back to draft — don't leave the card saying "Learned"
      toast('Learned. Read it over — it stays off until you approve.');
    } catch (e) {
      toast(e.message, true);
      status.textContent = e.message;
      status.className = 'subtle warn';
    } finally {
      run.disabled = false;
      setSaving(true); // a no-op while `unseen` — the load-failure lockout must survive this
      run.textContent = 'Learn from history';
    }
  };

  const put = async (ok) => {
    setSaving(false);
    try {
      await api(`/accounts/${a.id}/profile`, { method: 'PUT', body: { facts: facts.value, voice: voice.value, approved: ok } });
      closeModal();
      await loadAccounts(); // the card's label is rebuilt from these rows, not from `a`
      render();
      toast(ok ? 'Approved — this now shapes every draft for this account.' : 'Saved as a draft. It won’t affect drafts until approved.');
    } catch (e) {
      // Leave the modal open with their text intact — a silent failure here reads as
      // "saved" and they'd never know the approval didn't land.
      toast(e.message, true);
      status.textContent = `Not saved: ${e.message}`;
      status.className = 'subtle warn';
      setSaving(true);
    }
  };
  approve.onclick = () => put(true);
  saveDraft.onclick = () => put(false);

  openModal(
    el(
      'div',
      {},
      el('h2', {}, 'Learn account'),
      el('div', { className: 'pill' }, a.handle),
      el('div', { className: 'subtle', style: 'margin-top:8px' }, 'Reads this account’s own past posts and comments to work out what it has said about itself and how it actually writes. Persona says how you WANT to sound; this is how you DID sound — so for voice, this wins.'),
      status,
      el(
        'div',
        { className: 'field', style: 'margin-top:12px' },
        el('label', {}, 'Facts it has stated about itself'),
        el('div', { className: 'help' }, 'Only things said outright — these get treated as true in every future draft, so delete anything you don’t want asserted.'),
        facts,
      ),
      el('div', { className: 'field' }, el('label', {}, 'How it writes'), el('div', { className: 'help' }, 'Tone, vocabulary, sentence length, punctuation and capitalisation habits, slang, how it opens and closes.'), voice),
      el('div', { className: 'modal-foot' }, run, el('div', { className: 'actions' }, el('button', { className: 'btn ghost', onclick: closeModal }, 'Cancel'), saveDraft, approve)),
    ),
  );
}

function openPersona(a) {
  const box = el('textarea', { value: a.persona || '', style: 'min-height:130px' });
  const save = el('button', { className: 'btn primary' }, 'Save persona');
  save.onclick = async () => {
    await api(`/accounts/${a.id}/persona`, { method: 'PUT', body: { persona: box.value } });
    a.persona = box.value;
    closeModal();
    toast('Persona saved.');
  };
  openModal(
    el(
      'div',
      {},
      el('h2', {}, 'Persona / voice'),
      el('div', { className: 'pill' }, a.handle),
      el('div', { className: 'field', style: 'margin-top:12px' }, el('label', {}, 'How should Claude sound for this account?'), el('div', { className: 'help' }, 'e.g. "Warm, concise, first-person. Avoids jargon and exclamation marks. Signs off with the brand name."'), box),
      el('div', { className: 'modal-foot' }, el('span', {}), el('div', { className: 'actions' }, el('button', { className: 'btn ghost', onclick: closeModal }, 'Cancel'), save)),
    ),
  );
}

function openAddAccount() {
  const persona = el('textarea', { placeholder: 'Optional. You can set this later.' });
  const save = el('button', { className: 'btn primary' }, 'Add account');
  save.onclick = async () => {
    save.disabled = true;
    save.textContent = 'Adding…';
    try {
      await api('/accounts', { method: 'POST', body: { platform: 'reddit', persona: persona.value } });
      await loadAccounts();
      closeModal();
      toast('Account added ✓ — open it and click Connect to log into Reddit.');
      render();
    } catch (e) {
      toast(e.message, true);
      save.disabled = false;
      save.textContent = 'Add account';
    }
  };

  const card = el(
    'div',
    {},
    el('h2', {}, 'Add Reddit account'),
    el(
      'div',
      { className: 'help', style: 'margin-bottom:12px' },
      'No password needed. After adding, open the account and click “Connect / re-login” — a browser window opens for you to log into Reddit once. Reads run through that session; nothing is ever posted from the tool.',
    ),
    el('div', { className: 'field' }, el('label', {}, 'Persona (optional)'), persona),
    el('div', { className: 'modal-foot' }, el('span', { className: 'guard-line' }, 'read-only: nothing is ever posted from the tool'), el('div', { className: 'actions' }, el('button', { className: 'btn ghost', onclick: closeModal }, 'Cancel'), save)),
  );
  openModal(card);
}

async function renderActivity(main) {
  main.append(viewHead('Activity', 'What the app did — especially in the background (auto-scan, monitor, detect) and anything that errored.'));
  const rows = await api('/activity');
  if (!rows.length) {
    main.append(el('div', { className: 'empty' }, 'Nothing logged yet.'));
    return;
  }
  const box = el('div', { className: 'card', style: 'padding:0;overflow:hidden' });
  for (const r of rows) {
    box.append(
      el(
        'div',
        { className: 'activity-row' },
        el('span', { className: 'ts' }, new Date(r.ts).toLocaleString()),
        el('span', { className: 'act' }, r.action),
        el('span', {}, r.detail || r.entity_id || ''),
      ),
    );
  }
  main.append(box);
}

// --- Inbox (durable queue: background opportunities + replies + saved picks) --
// The Inbox's All view isn't in one time order: /queue round-robins across accounts so no
// account monopolises the top (queue.listNew interleaveAccounts). Filtered to one account
// it's that account in its own order. Undocumented, it read as a broken sort.
function interleaveHint() {
  // The account keys start at 2: key 1 is the All pill itself (the pills render their own
  // digit, so promising "1-9 picks an account" here just made key 1 look broken).
  return el('div', { className: 'kbhint', style: 'margin:0 2px' }, 'Alternating by account — press ', el('kbd', {}, '2'), '+', ' to see one account in its own order (', el('kbd', {}, '1'), ' is All).');
}

async function renderQueue(main) {
  state.queueEdits = state.queueEdits || loadQueueEdits(); // hydrate reload-persisted edits on first entry
  state.queueLifecycle = state.queueLifecycle || {}; // per-item unreviewed→copied→posted chip, survives SSE re-render
  // Every rebuild a button or a card asks for — Mark posted, Dismiss / Undo, Re-check,
  // Check angles, the sweep, Detect posted, tab-back detection — goes through the same
  // gate as an SSE event. Calling load() directly tore the list down NOW: a Re-check or a
  // sweep takes seconds, you'd moved on to another card's draft, and it vanished under
  // the caret — then the cursor restore focused the remembered card, so the rest of your
  // sentence ran as verbs (x dismiss, m mark, c copy&open). The gated path holds the
  // rebuild until you pause or leave the field, keeps the scroll, and puts the caret
  // back. Off the Inbox it's a no-op: nothing to rebuild there.
  const reload = () => requestQueueRefresh();
  const check = el('button', { className: 'btn sm', title: 'Run the same scan Radar does across every connected account, right now, into the Inbox' }, '↻ Run background sweep now');
  const detect = el('button', { className: 'btn sm ghost', title: 'Check your account for replies/posts you actually made and mark the matching items posted (no copy-the-link needed)' }, '✓ Detect posted');
  detect.onclick = async () => {
    const connected = state.accounts.filter((a) => a.connected && a.platform === 'reddit');
    if (!connected.length) return toast('Connect a Reddit account first (Radar → Connect).', true);
    detect.disabled = true;
    const label = detect.textContent;
    detect.textContent = 'Checking…';
    let replies = 0;
    let posts = 0;
    let failed = 0;
    try {
      for (const a of connected) {
        try {
          const r = await api(`/accounts/${a.id}/detect-posted`, { method: 'POST' });
          replies += r.replies || 0;
          posts += r.posts || 0;
        } catch {
          failed++;
        }
      }
      const n = replies + posts;
      if (failed === connected.length) toast('Detection failed — is your Reddit session still connected?', true);
      else toast(n ? `Marked ${n} as posted (${replies} repl${replies === 1 ? 'y' : 'ies'}, ${posts} post${posts === 1 ? '' : 's'}).` : 'Nothing new detected as posted yet.');
    } finally {
      detect.disabled = false;
      detect.textContent = label;
      reload();
      refreshBadge();
    }
  };
  main.append(viewHead('Inbox', 'Everything waiting for review — background auto-scans, "Run sweep now", and picks you saved from Radar. Replies to you come first.', el('div', { className: 'actions' }, detect, check)));

  // Segment the one list into All / Opportunities / Replies (the split countNew
  // already computes server-side). state.queueFilter persists a deep-link from Radar.
  const filterBar = el('div', { style: 'display:flex;flex-direction:column;gap:8px;margin:2px 2px 12px' });
  const list = el('div', {});
  main.append(filterBar, list);

  const drop = (id) => {
    delete state.queueEdits[id]; // forget an item's buffered edits + lifecycle once it leaves the Inbox
    delete state.queueLifecycle[id];
    persistQueueEdits();
  };

  function renderList(items) {
    // Forget buffered edits/lifecycle for items no longer in the Inbox (expired /
    // handled elsewhere), so these maps can't grow without bound over a long session.
    const liveIds = new Set(items.map((i) => i.id));
    let prunedEdits = false;
    for (const k of Object.keys(state.queueEdits)) if (!liveIds.has(k)) ((prunedEdits = true), delete state.queueEdits[k]);
    for (const k of Object.keys(state.queueLifecycle)) if (!liveIds.has(k)) delete state.queueLifecycle[k];
    if (prunedEdits) persistQueueEdits(); // keep the reload-persisted store in sync (and bounded)
    const filter = state.queueFilter || 'all';
    // Account facet: the distinct accounts that actually have items right now (dedup by
    // id). Only worth surfacing when more than one account is represented — a single-
    // account user never needs it, so it stays hidden entirely.
    const acctsPresent = [...new Map(items.filter((i) => i.account).map((i) => [i.account.id, i.account])).values()];
    const showAcctFilter = acctsPresent.length > 1;
    // Normalize a stale selection (that account's items all cleared) back to "all", so the
    // view can never get stuck scoped to an account with nothing left in it.
    let acct = state.queueAccount || 'all';
    if (acct !== 'all' && !acctsPresent.some((a) => a.id === acct)) acct = 'all';
    state.queueAccount = acct;
    // Faceted counts: each facet counts WITHIN the other facet's current selection, so a
    // pill's number is exactly what you'd see after clicking it.
    const matchKind = (it) => filter === 'all' || it.kind === filter;
    const matchAcct = (it) => acct === 'all' || it.account_id === acct;
    const byAcct = items.filter(matchAcct); // scopes the kind-segment counts
    const byKind = items.filter(matchKind); // scopes the account-pill counts
    const shown = items.filter((it) => matchKind(it) && matchAcct(it));
    const seg = (key, label, n) => {
      const b = el('button', { className: 'btn xs' + (filter === key ? ' primary' : ' ghost') }, `${label} ${n}`);
      b.onclick = () => {
        state.queueFilter = key;
        renderList(items);
      };
      return b;
    };
    // Each account pill carries its keyboard digit (1 = All, 2 = first account…) so the
    // 1-9 shortcut is legible on screen instead of a mapping you have to remember.
    const acctPills = [];
    const acctSeg = (id, label, n) => {
      const digit = acctPills.length + 1;
      const b = el('button', { className: 'btn xs' + (acct === id ? ' primary' : ' ghost'), title: digit <= 9 ? `Press ${digit}` : undefined }, ...(digit <= 9 ? [el('kbd', {}, String(digit))] : []), `${label} ${n}`);
      b.onclick = () => {
        state.queueAccount = id;
        renderList(items);
      };
      acctPills.push(b);
      return b;
    };
    // Segment-aware bulk dismiss (with Undo): clears the currently-shown set, so
    // you can wipe all opportunities in one click while keeping replies.
    const dismissAll = el('button', { className: 'btn xs ghost', style: 'margin-left:auto', title: 'Dismiss exactly what’s shown (respects the account + kind filters) — reversible' }, `Dismiss all${shown.length ? ` (${shown.length})` : ''}`);
    dismissAll.disabled = !shown.length;
    dismissAll.onclick = async () => {
      dismissAll.disabled = true;
      try {
        // Scope the server-side dismiss to the SAME facet the view shows (kind + account),
        // so it clears exactly what's shown — not every account's items of this kind. The
        // server selects by predicate over status='new', so it can't over-dismiss and the
        // returned ids are exactly what changed (drives an accurate Undo + toast count).
        const qp = new URLSearchParams();
        if (filter !== 'all') qp.set('kind', filter);
        if (acct !== 'all') qp.set('account', acct);
        const qs = qp.toString();
        const r = await api(`/queue/dismiss-all${qs ? '?' + qs : ''}`, { method: 'POST' });
        const ids = r.ids || [];
        reload();
        refreshBadge();
        if (ids.length)
          toast(`Dismissed ${ids.length}.`, false, {
            label: 'Undo',
            fn: async () => {
              try {
                await api('/queue/undismiss-all', { method: 'POST', body: { ids } });
                reload();
                refreshBadge();
              } catch (e) {
                toast(e.message, true);
              }
            },
          });
      } catch (e) {
        toast(e.message, true);
        dismissAll.disabled = false;
      }
    };
    // "Check my angles" (Part C): read the current top comments for the shown opportunities
    // and use ONE Claude call to remove the ones whose point has already been made. A few
    // Reddit reads + one ~40s call; the server caps how many it checks.
    const oppShown = shown.filter((it) => it.kind === 'opportunity');
    const angleBtn = el(
      'button',
      { className: 'btn xs ghost', title: 'Read the current top comments for EVERY opportunity shown and flag the ones whose point has already been made — those are removed from the Inbox. One Reddit read each + a Claude call per ~8 items, so a big batch takes a bit.' },
      `Check angles${oppShown.length ? ` (${oppShown.length})` : ''}`,
    );
    angleBtn.disabled = !oppShown.length;
    angleBtn.onclick = async () => {
      angleBtn.disabled = true;
      const orig = angleBtn.textContent;
      angleBtn.textContent = 'Checking angles…';
      // Hold the destructive SSE re-render for the duration (like Re-check / Rewrite): the
      // synchronous disable above only guards THIS button node, so without the op-gate a
      // background scan completing mid-call would rebuild the toolbar with a fresh, enabled
      // button — a second click there is another ~40s Claude call + shared-IP reads.
      beginOp();
      try {
        const r = await api('/queue/check-angles', { method: 'POST', body: { ids: oppShown.map((it) => it.id) } });
        const removed = (r.removed || []).length;
        const partial = (r.partial || []).length;
        const flagged = (r.flagged || []).length; // 'taken', but you had rewritten it — kept and badged
        const ofTotal = r.total > r.checked ? ` of ${r.total}` : '';
        if (!r.checked) toast('Nothing to check — connect an account with opportunities first.', true);
        else toast(
          `Checked ${r.checked}${ofTotal}: ${removed} already answered (removed)${flagged ? `, ${flagged} already answered but kept (you edited them)` : ''}${partial ? `, ${partial} partly covered` : ''}, ${Math.max(0, r.checked - removed - flagged - partial)} still open.` +
            (r.aligned === false ? ' (some results couldn’t be matched — nothing removed for those)' : '') +
            (r.capped ? ` — checked the oldest ${r.checked}, too many at once` : '') +
            (r.rateLimited ? ' — stopped early (Reddit rate-limited)' : ''),
          r.aligned === false,
        );
        reload();
        refreshBadge();
      } catch (e) {
        toast(e.message, true);
      } finally {
        endOp(); // clear the op-gate first, so the reload above isn't deferred onto this
        angleBtn.disabled = !oppShown.length;
        angleBtn.textContent = orig;
      }
    };
    const kindRow = el(
      'div',
      { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' },
      seg('all', 'All', byAcct.length),
      seg('opportunity', 'Opportunities', byAcct.filter((i) => i.kind === 'opportunity').length),
      seg('reply', 'Replies', byAcct.filter((i) => i.kind === 'reply').length),
      angleBtn,
      dismissAll,
    );
    const rows = [kindRow];
    if (showAcctFilter) {
      const acctRow = el(
        'div',
        { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center' },
        el('span', { className: 'kbhint', style: 'margin-right:2px' }, 'Account'),
        acctSeg('all', 'All', byKind.length),
        ...acctsPresent.map((a) => acctSeg(a.id, a.handle || 'account', byKind.filter((i) => i.account_id === a.id).length)),
      );
      rows.unshift(acctRow); // account facet sits ABOVE the kind segments (higher-level scope)
      if (acct === 'all') rows.unshift(interleaveHint()); // the All view's order needs saying, once, where the pills are
    }
    filterBar.replaceChildren(...rows);
    if (!shown.length) {
      // Tear down the previous segment's keyboard handler (it closes over now-detached
      // cards) so keystrokes can't act on a hidden item. Mirrors radar's paint().
      attachQueueKeyboard([]);
      const acctLabel = acct !== 'all' ? ` for ${acctsPresent.find((a) => a.id === acct)?.handle || 'this account'}` : '';
      const kindWord = filter === 'all' ? 'items' : filter === 'reply' ? 'replies' : 'opportunities';
      list.replaceChildren(el('div', { className: 'empty' }, filter === 'all' && acct === 'all' ? 'Inbox is empty. Turn on auto-scan / auto-monitor in Settings, click "Run background sweep now", or save picks from the Radar tab.' : `No ${kindWord}${acctLabel} right now.`));
      state.queueScroll = null; // nothing to restore onto an empty list
      return;
    }
    const legend = el(
      'div',
      { className: 'kbhint' },
      'Keys: ',
      el('kbd', {}, 'j'), ' ', el('kbd', {}, 'k'), ' move · ',
      el('kbd', {}, 'c'), ' copy&open · ',
      el('kbd', {}, 'o'), ' open · ',
      el('kbd', {}, 'v'), ' comments · ',
      el('kbd', {}, 'm'), ' mark posted · ',
      el('kbd', {}, 'e'), ' edit · ',
      el('kbd', {}, 'r'), ' rewrite · ',
      el('kbd', {}, 'x'), ' dismiss · ',
      el('kbd', {}, 'a'), ' check angles',
      ...(showAcctFilter ? [' · ', el('kbd', {}, '1'), '–', el('kbd', {}, '9'), ' account'] : []),
    );
    list.replaceChildren(legend);
    const cards = shown.map((it) => {
      const c = queueCard(it, reload, drop);
      list.append(c.node);
      return c;
    });
    attachQueueKeyboard(cards, { pills: acctPills, angle: angleBtn });
    if (state.queueScroll != null && state.view === 'queue') {
      // Restore the scroll position captured before an SSE-driven rebuild, so a
      // background sweep can't yank the user back to the top of the Inbox. Guarded on
      // the queue view so a late-resolving /queue fetch can't scroll a view we've since
      // navigated to.
      const m = $('#main');
      if (m) m.scrollTop = state.queueScroll;
      state.queueScroll = null;
    }
    // A rebuild that was held while you typed: put the caret back in the same field of
    // the same card. Done after the keyboard's cursor restore so the field wins focus.
    if (state.queueRefocus) {
      const rf = state.queueRefocus;
      state.queueRefocus = null;
      const c = cards.find((x) => x.id === rf.id);
      const field = c && [...c.node.querySelectorAll(rf.tag)].find((n) => n.className === rf.cls);
      if (field) {
        field.focus({ preventScroll: true });
        try {
          field.setSelectionRange(rf.start, rf.end);
        } catch {
          /* not a text field after all — focus is enough */
        }
      }
    }
  }

  async function load() {
    // A manual reload (Re-check, Dismiss, Check angles, a sweep) resolving while you type in
    // another card: remember the caret so renderList puts it back, the way the SSE path
    // does — and tell the cursor restore not to take focus in the meantime.
    if (!state.queueRefocus) state.queueRefocus = caretOf(typingField());
    noteTeardown();
    // Neutralize the previous list's handler before its cards go: until the new list is
    // attached there is nothing valid for a verb to act on, so keys go nowhere.
    attachQueueKeyboard([]);
    // An SSE-driven rebuild fetched /queue BEFORE the teardown (rebuildQueue) and left the
    // rows here, so the swap is one synchronous step with no Loading… gap at all.
    let items = state.queuePrefetch;
    state.queuePrefetch = null;
    if (!items) {
      list.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
      try {
        items = await api('/queue');
      } catch (e) {
        list.replaceChildren(el('div', { className: 'empty' }, 'Error: ' + e.message));
        return;
      }
    }
    // The count this render reflects — from the unfiltered list, since the SSE count is
    // server-wide. An SSE count that matches it means nothing to rebuild — a no-op rebuild
    // still tears down whatever you had focused.
    state.queueCountKey = queueListKey(items);
    renderList(items);
  }
  check.onclick = async () => {
    check.disabled = true;
    const label = check.textContent;
    check.textContent = 'Sweeping…';
    try {
      const r = await api('/run-automation', { method: 'POST' });
      // 202 = a scheduled sweep is already mid-flight; ours wasn't started (it'd have
      // queued a duplicate radar prompt). Say that, not "Found undefined opportunities".
      if (r.running) toast(r.note || 'A background sweep is already running — its results will land in the Inbox.');
      else toast(`Found ${r.opportunities} opportunities, ${r.replies} replies.`);
    } catch (e) {
      toast(e.message, true);
    } finally {
      check.disabled = false;
      check.textContent = label;
      reload();
      refreshBadge();
    }
  };
  load();
}

// --- Keyboard cursor, shared by the Radar list and the Inbox ----------------------
// Both remember the cursor by id AND index: the id survives a re-sort, the index is the
// fallback when the card itself left (dismissed / posted / expired) — its successor
// takes it. -1 = nothing remembered (or nothing to land on).
function cursorIndex(cards, id, index) {
  if (id == null || !cards.length) return -1;
  let i = cards.findIndex((c) => c.id === id);
  if (i < 0 && typeof index === 'number') i = Math.min(cards.length - 1, Math.max(0, index));
  return i;
}
// Nothing you're using holds focus, so a quiet cursor restore may take it. Never while a
// field, button or select has it: a rebuild that lands mid-sentence (a scan finishing, a
// Re-check resolving, tab-back detection) used to pull the keyboard onto the remembered
// card, and the rest of the sentence ran as verbs — r a 40s rewrite, m mark posted, x
// dismiss, c copy&open. #main itself (tabindex=-1, the scroll container) counts as free.
function focusIsFree() {
  const ae = document.activeElement;
  return !ae || ae === document.body || ae === $('#main');
}
// "Free" is not enough on its own: a rebuild that DESTROYS the field you are typing in
// (Re-check / Dismiss / Check angles resolving, a scan landing while you edit a card)
// drops focus to <body> first, so by the time the cursor is restored focus looks free and
// the rest of your sentence still ran as verbs. Every teardown calls this beforehand; the
// next quiet restore then leaves focus alone (the Inbox puts the caret back itself).
let fieldLostToRebuild = false;
function noteTeardown() {
  if (mainFieldFocused()) fieldLostToRebuild = true;
}
// Put the cursor on cards[i]: the ring always; scroll + focus on a deliberate move (j/k);
// on a quiet restore after a rebuild, focus only if it's free and no field was just lost.
function cursorTo(cards, i, quiet) {
  cards.forEach((c, j) => c.node.classList.toggle('kbactive', j === i));
  if (!quiet) cards[i].node.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  if (!quiet || (focusIsFree() && !fieldLostToRebuild)) cards[i].node.focus({ preventScroll: true });
  fieldLostToRebuild = false; // consumed by the first restore (or superseded by a deliberate move)
}

// Keyboard triage for the Inbox — same verbs as Radar (j/k move, c copy, m mark
// posted, e edit, r rewrite) plus x to dismiss. Scoped to the queue view and torn
// down on nav (render() clears state.queueKey), mirroring the radar handler.
// extras.pills = the account facet buttons in display order (1-9), extras.angle = the
// Check-angles button (a). Both are the toolbar's own nodes, so a shortcut does exactly
// what the click does — including nothing, when the button is disabled.
function attachQueueKeyboard(cards, extras = {}) {
  if (state.queueKey) {
    document.removeEventListener('keydown', state.queueKey);
    state.queueKey = null;
  }
  let active = -1;
  const focusAt = (i, quiet) => {
    if (i < 0 || i >= cards.length) return;
    active = i;
    state.queueActiveId = cards[i].id;
    state.queueActiveIndex = i;
    cursorTo(cards, i, quiet);
  };
  // The Inbox rebuilds itself on every SSE event; before this the cursor reset to
  // "nothing selected" each time, so j/x/j/x triage lost its place every few seconds.
  // Quiet: the scroll restore owns the viewport, and focus stays wherever it is
  // (renderList then puts the caret back in the field a held rebuild took it from).
  const back = cursorIndex(cards, state.queueActiveId, state.queueActiveIndex);
  if (back >= 0) focusAt(back, true);
  const onKey = (e) => {
    if (state.view !== 'queue') return;
    if (!$('#modal').classList.contains('hidden')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'textarea' || tag === 'input' || tag === 'select' || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === 'j' || k === 'arrowdown') {
      focusAt(Math.min(cards.length - 1, active + 1));
      e.preventDefault();
    } else if (k === 'k' || k === 'arrowup') {
      focusAt(Math.max(0, (active < 0 ? 1 : active) - 1));
      e.preventDefault();
    } else if (/^[1-9]$/.test(k)) {
      const b = (extras.pills || [])[Number(k) - 1];
      if (b) {
        b.click();
        e.preventDefault();
      }
    } else if (k === 'a') {
      if (extras.angle && !extras.angle.disabled) extras.angle.click();
    } else if (active >= 0 && document.contains(cards[active].node) && !cards[active].node.dataset.leaving) {
      // A card that has left the document (mid-rebuild, dismissed) takes no verbs: x or m
      // here would act on a row the list no longer shows.
      const a = cards[active].actions;
      if (k === 'c') a.copyOpen();
      else if (k === 'o') a.open && a.open();
      else if (k === 'v') a.view && a.view();
      else if (k === 'm') a.mark();
      else if (k === 'e') {
        a.edit();
        e.preventDefault();
      } else if (k === 'r') a.rewrite && a.rewrite();
      else if (k === 'x') a.dismiss();
    }
  };
  document.addEventListener('keydown', onKey);
  state.queueKey = onKey;
}
// A card is about to leave (dismiss / mark posted). If the cursor was on it, drop the id
// so the re-attach falls back to the index — which the NEXT card now occupies — instead of
// hunting for a card that's gone and landing nowhere. The node also gets marked: the
// rebuild it triggers is async (a /queue round-trip, longer while a rewrite is in flight),
// and until it lands the card is still in the document with the cursor on it — so a fast
// second keystroke used to dismiss or mark the SAME row again.
function queueCursorLeaving(id) {
  if (state.queueActiveId === id) state.queueActiveId = '';
  const node = document.querySelector(`.card[data-qid="${CSS.escape(id)}"]`);
  if (node) node.dataset.leaving = '1';
}

function queueCard(it, reload, drop) {
  const acct = it.account; // { id, handle, platform } | null
  // The persisted post snapshot (NEXT-7) gives Inbox items the same why-metrics +
  // freshness Radar shows and real context for Rewrite/Clean-up. Fall back to the
  // freshness columns for legacy rows that predate the snapshot.
  let post = {};
  try {
    post = it.post_json ? JSON.parse(it.post_json) : {};
  } catch {
    post = {};
  }
  if (typeof post.replyWindow !== 'number' && typeof it.reply_window === 'number') post.replyWindow = it.reply_window;
  if (typeof post.ageHours !== 'number' && typeof it.age_hours === 'number') post.ageHours = it.age_hours;

  // Edits survive an SSE-triggered re-render (a background add/dismiss no longer
  // wipes what you typed) by buffering to state.queueEdits, keyed by item id.
  const DRAFT_LABEL = 'Draft — edit, then copy';
  const radarEdit = typeof it.edited === 'string' && it.edited.trim() ? it.edited : null;
  let syncDraftless = () => {}; // assigned once the buttons it toggles exist (below)
  const { body, ed, stateChip, paceHold } = oppCardBody({
    acct,
    kind: it.kind,
    subreddit: it.subreddit,
    title: it.title,
    commentRef: it.comment_ref,
    commentAuthor: it.comment_author,
    reason: it.reason,
    post,
    chain: parseChain(it.chain_json), // the full conversation, when the row has one
    contextText: it.context_text, // holds their reply verbatim — the fallback that actually fires
    dupPct: it.dup_pct,
    dup: post.dup, // rides in post_json; names WHAT matched (own reply / other account / sibling)
    mayBeCrowded: it.mayBeCrowded, // projected from an untrusted scan-time pace — Re-check settles it
    queuedHours: it.queued_hours, // how long it's been sitting HERE — distinct from the post's age
    // Your Radar-tab edit (it.edited, saved alongside the machine draft) seeds the box when
    // nothing has been typed here yet. it.draft_text stays the machine baseline that
    // Mark-posted's edit_ratio measures against, so a Radar edit still counts as yours.
    draftSeed: state.queueEdits[it.id] ?? (radarEdit || it.draft_text || ''),
    editedHint: !!radarEdit,
    onEdit: (v) => {
      state.queueEdits[it.id] = v;
      persistQueueEdits(); // survive reloads, not just SSE re-renders / navigation
      syncDraftless();
    },
    editorLabel: DRAFT_LABEL,
  });

  // Rewrite/Clean-up on Inbox cards, using the persisted context (or a snapshot fallback).
  const ctx = () =>
    it.context_text ||
    (it.comment_ref
      ? `Post in r/${it.subreddit}: ${post.title || it.title || ''}\n${post.text || ''}\n\nReplying to a comment by u/${it.comment_author || '?'}:`
      : `Post in r/${it.subreddit} by u/${post.author || '?'}:\nTitle: ${post.title || it.title || ''}\n${post.text || ''}`);
  // A machine rewrite moves the baseline — locally (it.draft_text is what Mark-posted
  // reports as draftText) AND on the row, so a Mark-posted after a reload / from the
  // scheduler's own detect still compares against the machine text, not the original
  // draft. Otherwise edit_ratio credited Claude's rewrite to you and learned from it.
  let baselineWarned = false;
  const rw = acct
    ? rewriteControls(acct, ctx, ed, it.subreddit, draftRefs({ post, targetRef: it.target_ref, commentRef: it.comment_ref, targetUrl: it.target_url, chain: parseChain(it.chain_json) }), {
        onMachine: (t) => {
          it.draft_text = t;
          // Returned, so rewriteControls awaits it before the op-gate clears: the deferred
          // rebuild re-reads the row, and un-awaited it read the OLD baseline back. A failed
          // PUT (row gone, older server) stays inside the flow — the in-memory baseline
          // covers this session — and says so once, not once per rewrite.
          return api(`/queue/${it.id}/draft`, { method: 'PUT', body: { draft: t } }).catch(() => {
            if (!baselineWarned) toast('Couldn’t save the new draft to the Inbox row — until you reload, Mark posted measures against it from memory.', true);
            baselineWarned = true;
          });
        },
        onSettled: () => syncDraftless(),
      })
    : null;

  const done = el('button', { className: 'btn sm' }, '✓ Mark posted');
  const dismiss = el('button', { className: 'btn sm ghost' }, 'Dismiss');
  const card = el('div', { className: 'card', tabIndex: 0 });
  card.dataset.qid = it.id; // lets the typing-flush find "the card whose field had the caret"

  // Lifecycle chip (unreviewed→copied→posted), persisted per item id so it survives
  // an SSE re-render — parity with Radar's card.
  function setState(s) {
    state.queueLifecycle[it.id] = s;
    card.classList.toggle('is-copied', s === 'copied');
    card.classList.toggle('is-posted', s === 'posted');
    if (s === 'copied') {
      stateChip.className = 'card-state copied';
      stateChip.textContent = 'copied';
      stateChip.style.display = '';
    } else if (s === 'posted') {
      stateChip.className = 'card-state posted';
      stateChip.textContent = 'posted ✓';
      stateChip.style.display = '';
    }
  }

  // Copy the draft AND open the thread in this account's window in one click, then
  // flip the card to 'copied' — the same primary action Radar has. Degrades to a
  // plain copy when there's no thread URL / account.
  const copyOpen = el('button', { className: 'btn sm primary' + (paceHold ? ' dim' : '') }, '📋 Copy & open thread');
  copyOpen.onclick = async () => {
    try {
      await navigator.clipboard.writeText(ed.get());
    } catch {
      /* clipboard may be blocked; still open the thread */
    }
    if (acct && it.target_url) await openInAccount(acct, it.target_url);
    setState('copied');
    // Same tab-back auto-detect Radar/Respond register — this Inbox path was the one that
    // didn't, so posting from a saved draft never got picked up on return. Remember what
    // we're about to post; reconcileAwaitingPosts finds the reply on refocus and fires
    // onPosted. The reconcile itself RECORDS the tracked reply, so onPosted must NOT re-run
    // markPosted (that would double-detect) — it only marks the queue row done and clears it.
    if (acct)
      awaitPost(
        acct,
        { targetRef: it.target_ref, targetUrl: it.target_url, subreddit: it.subreddit, draftText: it.draft_text, postedText: ed.get() },
        async () => {
          setState('posted');
          try {
            await api(`/queue/${it.id}/done`, { method: 'POST' });
          } catch {
            /* already done / gone — the tracked record still landed */
          }
          drop && drop(it.id);
          reload();
          refreshBadge();
        },
      );
    toast(acct && it.target_url ? `Copied — opened in ${acct.handle}'s window. When you’ve posted, tab back — it usually finds your reply automatically.` : 'Copied.');
  };

  async function doMark() {
    if (acct) {
      const tracked = await markPosted(acct, { targetRef: it.target_ref, targetUrl: it.target_url, subreddit: it.subreddit, draftText: it.draft_text, postedText: ed.get() });
      if (tracked === false) return;
    }
    setState('posted');
    await api(`/queue/${it.id}/done`, { method: 'POST' });
    drop && drop(it.id);
    queueCursorLeaving(it.id); // the cursor lands on the next card, not on nothing
    reload();
    refreshBadge();
  }
  done.onclick = doMark;
  async function doDismiss() {
    // Optimistic dismiss with an Undo snackbar (no confirm dialog for a reversible action).
    let undone = false;
    await api(`/queue/${it.id}/dismiss`, { method: 'POST' });
    drop && drop(it.id);
    queueCursorLeaving(it.id);
    reload();
    refreshBadge();
    toast('Dismissed.', false, {
      label: 'Undo',
      fn: async () => {
        if (undone) return;
        undone = true;
        try {
          await api(`/queue/${it.id}/undismiss`, { method: 'POST' });
          reload();
          refreshBadge();
        } catch (e) {
          toast(e.message, true);
        }
      },
    });
  }
  dismiss.onclick = doDismiss;

  // Re-check (Part B): read the thread NOW and either remove this item if it has filled up
  // since it was found (projection said stale, this confirms with the real count) or refresh
  // the card to the true numbers. One Reddit read, on demand. Edits survive the re-render
  // (state.queueEdits), and beginOp/endOp defers the SSE re-render until the read finishes.
  const canRecheck = acct && (it.target_ref || (post && post.ref));
  const recheck = canRecheck
    ? el('button', { className: 'btn sm ghost', title: 'Read the thread right now and update the real comment count. If it has filled up since this was found — meaning your point has likely already been made — it’s removed from the Inbox.' }, '↻ Re-check')
    : '';
  if (recheck)
    recheck.onclick = async () => {
      recheck.disabled = true;
      const orig = recheck.textContent;
      recheck.textContent = 'Re-checking…';
      beginOp();
      try {
        const r = await api(`/accounts/${acct.id}/queue/${it.id}/recheck`, { method: 'POST' });
        if (r.removed) {
          toast(`Re-checked: ${r.numComments} comments now — the thread has moved on, removed from the Inbox.`);
          drop && drop(it.id);
        } else if (r.unknown) {
          toast('Could not identify the thread to re-check.', true);
        } else {
          toast(`Re-checked: still open — ${r.numComments} comments now${r.saturated ? ' (getting crowded)' : ''}.`);
        }
      } catch (e) {
        toast(e.message, true);
      } finally {
        recheck.disabled = false;
        recheck.textContent = orig;
        endOp(); // clear the op gate first, so the reload below isn't deferred
        reload();
        refreshBadge();
      }
    };

  const canView = !!(acct && it.post_json && post.ref);
  const copy = copyBtn(() => ed.get(), 'Copy');
  const row = [
    copyOpen,
    it.target_url ? (acct ? openAccountBtn(acct, it.target_url, 'Open') : el('a', { className: 'btn sm ghost', href: it.target_url, target: '_blank', rel: 'noreferrer' }, 'Open')) : '',
    canView ? el('button', { className: 'btn sm', onclick: () => openRedditThread(acct, post) }, 'View comments') : '',
    recheck,
    rw ? rw.directionInput : '',
    rw ? rw.rewriteBtn : '',
    rw ? rw.shorterBtn : '',
    rw ? rw.cleanBtn : '',
    copy,
    done,
    dismiss,
  ];
  card.append(body, el('div', { className: 'actions', style: 'margin-top:10px;flex-wrap:wrap' }, ...row));
  // A row saved from "N more posts scanned" (or a pick you blanked) has no draft yet: there
  // is nothing to copy or mark, so those buttons go, and Rewrite — a regenerate on an empty
  // box — becomes the primary action, labelled for what it does. Re-derived on every edit
  // and after every Claude call, so the buttons follow the text rather than the row.
  const hasDraft = () => !!ed.get().trim();
  const NO_DRAFT = 'No draft yet — press r to draft one.';
  syncDraftless = () => {
    const none = !hasDraft();
    copyOpen.classList.toggle('hidden', none);
    copy.classList.toggle('hidden', none);
    done.classList.toggle('hidden', none);
    ed.setLabel(none ? 'No draft yet — ✍ Draft a reply writes one, or type your own' : DRAFT_LABEL);
    if (rw) {
      rw.rewriteBtn.classList.toggle('primary', none);
      rw.rewriteBtn.classList.toggle('ghost', !none);
      if (!rw.rewriteBtn.disabled) rw.rewriteBtn.textContent = none ? '✍ Draft a reply' : '↻ Rewrite'; // never over a pending "drafting…"
    }
  };
  syncDraftless();
  if (state.queueLifecycle[it.id]) setState(state.queueLifecycle[it.id]); // restore across re-renders
  return {
    node: card,
    id: it.id,
    actions: {
      copyOpen: () => (hasDraft() ? copyOpen.click() : toast(NO_DRAFT, true)),
      mark: () => (hasDraft() ? doMark() : toast(NO_DRAFT, true)),
      edit: () => ed.ta.focus(),
      rewrite: rw ? rw.rewrite : null,
      dismiss: doDismiss,
      open: () => acct && it.target_url && openInAccount(acct, it.target_url), // look, don't copy
      view: () => canView && openRedditThread(acct, post),
    },
  };
}

// --- Settings ----------------------------------------------------------------
async function renderSettings(main) {
  main.append(viewHead('Settings', 'Model, background automation, and notifications.'));
  let s;
  try {
    s = await api('/settings');
  } catch (e) {
    main.append(el('div', { className: 'empty' }, 'Could not load settings: ' + e.message));
    return;
  }
  const MODELS = [
    ['claude-fable-5', 'Fable 5 — most capable'],
    ['claude-opus-5', 'Opus 5 — best quality drafts'],
    ['claude-sonnet-5', 'Sonnet 5 — balanced, everyday'],
    ['claude-haiku-4-5', 'Haiku 4.5 — fastest, saves quota'],
    ['', 'Claude Code default'],
  ];
  // If the configured model (e.g. from CLAUDE_MODEL, or an older pinned value like
  // claude-opus-4-8) isn't a listed option, show it explicitly — otherwise the select
  // falls back to the first option and a plain Save silently overwrites the real setting.
  if (!MODELS.some(([v]) => v === s.model)) MODELS.unshift([s.model, `${s.model} (configured)`]);
  const modelSel = el('select', {}, ...MODELS.map(([v, l]) => { const o = el('option', { value: v }, l); if (s.model === v) o.selected = true; return o; }));
  const RANK_MODELS = [['', 'Same as drafting model'], ['claude-haiku-4-5', 'Haiku 4.5 — cheap selection'], ['claude-sonnet-5', 'Sonnet 5 — balanced']];
  if (!RANK_MODELS.some(([v]) => v === s.rankingModel)) RANK_MODELS.unshift([s.rankingModel, `${s.rankingModel} (configured)`]);
  const rankSel = el('select', {}, ...RANK_MODELS.map(([v, l]) => { const o = el('option', { value: v }, l); if (s.rankingModel === v) o.selected = true; return o; }));
  const autoScan = el('input', { type: 'checkbox' }); autoScan.checked = !!s.autoScan;
  const scanMin = el('input', { type: 'number', value: String(s.autoScanMinutes), min: '5', style: 'width:90px' });
  // How many picks the ranking prompt returns per scan. 4-12: below 4 it's not a scan,
  // above 12 the picks stop being picks — and the rest of what was scanned is one click
  // away on Radar anyway.
  const topK = el('input', { type: 'number', value: String(s.topK ?? 6), min: '4', max: '12', style: 'width:90px' });
  const activityAware = el('input', { type: 'checkbox' }); activityAware.checked = !!s.activityAwareScan;
  const autoMonitor = el('input', { type: 'checkbox' }); autoMonitor.checked = !!s.autoMonitor;
  const monMin = el('input', { type: 'number', value: String(s.autoMonitorMinutes), min: '5', style: 'width:90px' });
  const autoDetect = el('input', { type: 'checkbox' }); autoDetect.checked = !!s.autoDetectPosted;
  const resumeSessions = el('input', { type: 'checkbox' }); resumeSessions.checked = !!s.resumeSessions;
  const notif = el('input', { type: 'checkbox' }); notif.checked = !!s.notifications;
  const paused = el('input', { type: 'checkbox' }); paused.checked = !!s.paused;
  const save = el('button', { className: 'btn primary' }, 'Save settings');
  const notifPerm = el('button', { className: 'btn sm ghost' }, 'Enable browser notifications');

  const field = (label, control, help) => el('div', { className: 'field' }, el('label', {}, label), help ? el('div', { className: 'help' }, help) : '', control);
  const check = (label, box) => el('label', { style: 'display:flex;align-items:center;gap:8px;cursor:pointer;margin:8px 0' }, box, label);

  main.append(
    el(
      'div',
      { className: 'card', style: 'max-width:580px' },
      field('Model for drafting', modelSel, 'Runs on your Claude Code subscription. Haiku 4.5 stretches your quota; Opus 5 is best quality; Fable 5 is the most capable for the hardest drafts.'),
      field('Model for radar selection', rankSel, 'Picking which posts are worth a reply is easier than writing — a cheaper model here saves quota while the drafting model writes the final replies.'),
      el('hr', {}),
      check('Auto-scan subreddits in the background', autoScan),
      field('Scan every (minutes)', scanMin, 'Needs a connected Reddit window kept open. One Claude call per account per scan.'),
      field('Picks per scan', topK, 'How many opportunities each scan asks Claude to pick (4–12). Everything else it read is still listed under the picks on Radar.'),
      check('Only scan during this account’s observed active hours', activityAware),
      check('Auto-monitor replies to your Reddit posts', autoMonitor),
      field('Check replies every (minutes)', monMin),
      check('Auto-detect what you’ve posted (match your replies/posts and track them — no manual "Mark posted")', autoDetect),
      el('hr', {}),
      check('Re-open logged-in browser sessions after a restart', resumeSessions),
      check('Desktop notifications for new queue items', notif),
      check('⏸ Pause all automation', paused),
      el('div', { className: 'actions', style: 'margin-top:14px' }, save, notifPerm),
    ),
  );
  main.append(lifecycleCard());

  // Blank falls back to the default; anything typed is floored at the min=5 the
  // UI advertises (the HTML min attribute alone isn't enforced on read).
  const readMin = (inp, def, floor) => {
    const raw = inp.value.trim();
    if (raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(floor, n) : def;
  };
  save.onclick = async () => {
    save.disabled = true;
    try {
      const body = {
        model: modelSel.value,
        rankingModel: rankSel.value,
        autoScan: autoScan.checked,
        autoScanMinutes: readMin(scanMin, 20, 5),
        topK: Math.min(12, Math.floor(readMin(topK, 6, 4))), // the input's min/max aren't enforced on read
        activityAwareScan: activityAware.checked,
        autoMonitor: autoMonitor.checked,
        autoMonitorMinutes: readMin(monMin, 15, 5),
        autoDetectPosted: autoDetect.checked,
        resumeSessions: resumeSessions.checked,
        notifications: notif.checked,
        paused: paused.checked,
      };
      state.settings = await api('/settings', { method: 'PUT', body });
      toast('Settings saved.');
    } catch (e) {
      toast(e.message, true);
    } finally {
      save.disabled = false;
    }
  };
  notifPerm.onclick = async () => {
    if (!('Notification' in window)) return toast('This browser has no Notification API.', true);
    const p = await Notification.requestPermission();
    toast('Notifications: ' + p);
  };
}

// --- Notification badge / poller ---------------------------------------------
let lastReplies = -1;
// countNew as one comparable string — the Inbox remembers the count it last rendered
// and an SSE count equal to it is skipped (see subscribeEvents). `newest` (the latest
// 'new' row's created_at) is part of it: an add and an expiry in the same sweep net to
// the same three counts, and the new row never showed. Older servers omit it → ''.
function countKey(c) {
  return `${c.total || 0}|${c.opportunities || 0}|${c.replies || 0}|${c.newest || ''}`;
}
// The same key from the list the Inbox rendered. It must be the UNFILTERED /queue list:
// the event's counts are server-wide, and /queue returns exactly the status='new' rows
// MAX(created_at) ran over, so the string max of the rows' created_at is the same value.
function queueListKey(items) {
  let newest = null;
  for (const it of items) if (it && it.created_at && (newest == null || it.created_at > newest)) newest = it.created_at;
  return countKey({ total: items.length, opportunities: items.filter((i) => i.kind === 'opportunity').length, replies: items.filter((i) => i.kind === 'reply').length, newest });
}
function applyBadge(c) {
  const badge = $('#queueBadge');
  if (badge) {
    if (c.total > 0) {
      badge.textContent = String(c.total);
      badge.classList.remove('hidden');
    } else badge.classList.add('hidden');
  }
  document.title = c.total > 0 ? `(${c.total}) OpenPresence` : 'OpenPresence';
  const on = state.settings && state.settings.notifications;
  const canNotify = on && 'Notification' in window && Notification.permission === 'granted';
  // Tiered (B6): only replies-TO-you are timely enough for a desktop ping;
  // new opportunities stay a calm badge count you check when you want.
  if (canNotify && lastReplies >= 0 && (c.replies || 0) > lastReplies) {
    const n = c.replies - lastReplies;
    new Notification('OpenPresence — someone replied to you', { body: `${n} new repl${n === 1 ? 'y' : 'ies'} waiting for a follow-up` });
  }
  lastReplies = c.replies || 0;
}
async function refreshBadge() {
  try {
    const c = await api('/queue/count');
    applyBadge(c);
    // Nothing emits when rows merely EXPIRE (only a scan that queued something does), so
    // an Inbox left open kept its expired rows and stale pills until you touched it. This
    // poll is the cadence it has: a count the Inbox hasn't rendered means a rebuild,
    // through the same typing/op gates as an event. No key yet = its first load is still
    // in flight and will key itself; rebuilding on top of it just tears that down.
    if (state.view === 'queue' && state.queueCountKey != null && countKey(c) !== state.queueCountKey) requestQueueRefresh();
  } catch {
    /* ignore */
  }
}

// --- Posts (recreate top-performing posts as new originals) ------------------
async function renderPosts(main) {
  const acct = state.accounts.find((a) => a.id === state.selectedAccount) || state.accounts[0];
  if (!acct) {
    main.append(viewHead('New posts', 'Reword proven top posts from your subreddits into fresh reposts.'), el('div', { className: 'empty' }, 'Add a Reddit account first.'));
    return;
  }
  state.selectedAccount = acct.id;
  renderRail();

  const subsWatched = (((acct.config && acct.config.subreddits) || '') + '').trim();
  const postSubsSaved = (((acct.config && acct.config.postSubreddits) || '') + '').trim();
  const win = el(
    'select',
    { className: 'sort-sel' },
    el('option', { value: 'week' }, 'Top: this week'),
    el('option', { value: 'month' }, 'Top: this month'),
    el('option', { value: 'year' }, 'Top: this year'),
    el('option', { value: 'all' }, 'Top: all time'),
  );
  win.value = 'year';
  const sortSel = el(
    'select',
    { className: 'sort-sel' },
    el('option', { value: 'repost' }, 'Sort: best to repost'),
    el('option', { value: 'score' }, 'Sort: most upvotes'),
    el('option', { value: 'age' }, 'Sort: oldest first'),
  );
  const minAge = el('input', { type: 'number', value: '30', min: '0', style: 'width:70px' });
  const findBtn = el('button', { className: 'btn sm' }, '🔎 Find top posts');
  const rewordBtn = el('button', { className: 'btn primary sm' }, '🤖 Reword selected');
  main.append(
    viewHead('Reword top posts', `${acct.handle} · proven posts reworded into fresh reposts you copy & post yourself`, el('div', { className: 'actions' }, el('span', { className: 'chip chip--browser' }, 'copy-only'), findBtn, rewordBtn)),
  );

  // Separate subreddit set for this tab, independent of the Radar tab. Blank falls
  // back to your watched subs. This is the source list top posts are pulled FROM.
  const subsInput = el('input', { value: postSubsSaved, placeholder: subsWatched ? `blank = watched (${subsWatched})` : 'e.g. AskReddit, running, personalfinance' });
  const saveSubsBtn = el('button', { className: 'btn xs' }, 'Save');
  saveSubsBtn.onclick = async () => {
    const merged = { ...(acct.config || {}), postSubreddits: subsInput.value.trim() };
    try {
      await api(`/accounts/${acct.id}/config`, { method: 'PUT', body: { config: merged } });
      acct.config = merged;
      toast('Saved this tab’s subreddits ✓');
      findTop();
    } catch (e) {
      toast(e.message, true);
    }
  };
  // Opt-in cross-subreddit reposting: blank = post each back to its own subreddit.
  const crossSub = el('input', { placeholder: 'blank = same subreddit', style: 'width:170px' });

  main.append(
    el(
      'div',
      { className: 'card', style: 'display:flex;flex-direction:column;gap:12px' },
      el(
        'div',
        { className: 'field', style: 'margin:0' },
        el('label', {}, 'Subreddits to pull top posts from (independent of the Radar tab)'),
        el('div', { style: 'display:flex;gap:8px;align-items:center' }, el('div', { style: 'flex:1;min-width:0' }, subsInput), saveSubsBtn),
      ),
      el(
        'div',
        { style: 'display:flex;flex-wrap:wrap;gap:8px 18px;align-items:center' },
        el('label', { className: 'guard-line', style: 'display:flex;align-items:center;gap:8px' }, 'Window', win),
        sortSel,
        el('label', { className: 'guard-line', style: 'display:flex;align-items:center;gap:8px' }, 'Only posts older than', minAge, 'days'),
        el('label', { className: 'guard-line', style: 'display:flex;align-items:center;gap:8px' }, 'Repost to', crossSub),
      ),
      el('div', { className: 'field', style: 'margin:0' }, el('label', {}, 'Guidance (optional)'), el('input', { id: '__rewordGuidance', placeholder: 'e.g. "keep it short" or "add a personal angle"' })),
    ),
  );
  const guidance = () => (document.getElementById('__rewordGuidance') || {}).value || '';

  // Eligibility line for this account: many subs gate posts on karma / account age.
  const m = acct.meta;
  if (m && m.karma != null) {
    const bits = [`${m.karma} karma`];
    if (m.age_days != null) bits.push(`${m.age_days}d old`);
    main.append(el('div', { className: 'guard-line', style: 'margin:2px' }, bits.join(' · ')));
  }

  const topBox = el('div', {});
  const draftBox = el('div', {});
  // Drafts render ABOVE the (potentially long) found-posts list, so you don't have
  // to scroll past every candidate to see the reworded output. Empty draftBox takes
  // no space, so the picker sits at the top until you reword.
  main.append(draftBox, topBox);

  let topPosts = [];
  const selected = new Set(); // holds source refs (stable across re-sorts)

  const typeBadge = (t) => (t && t !== 'text' ? el('span', { className: 'pill pill--muted' }, t) : '');

  function renderRows() {
    const order = topPosts.slice();
    if (sortSel.value === 'score') order.sort((a, b) => (b.score || 0) - (a.score || 0));
    else if (sortSel.value === 'age') order.sort((a, b) => (b.ageHours || 0) - (a.ageHours || 0));
    // 'repost' keeps the server's repostability + per-sub-diversity order.
    const rows = order.map((p) => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = selected.has(p.ref);
      cb.onchange = () => (cb.checked ? selected.add(p.ref) : selected.delete(p.ref));
      const ageD = Math.round((p.ageHours || 0) / 24);
      const badges = [
        el('span', { className: 'pill' }, '▲ ' + (p.score ?? 0)),
        el('span', { className: 'pill' }, 'r/' + p.subreddit),
        el('span', { className: 'pill pill--muted' }, (p.replies ?? 0) + ' 💬'),
        el('span', { className: 'pill pill--muted' }, ageD + 'd old'),
        typeBadge(p.type),
        p.question ? el('span', { className: 'pill pill--fresh' }, 'evergreen') : '',
        p.timeSensitive ? el('span', { className: 'pill pill--warn' }, '⏰ time-sensitive') : '',
        typeof p.upvoteRatio === 'number' && p.upvoteRatio < 0.7 ? el('span', { className: 'pill pill--warn' }, 'controversial') : '',
        (p.score || 0) >= 5000 ? el('span', { className: 'pill pill--warn' }, '⭐ famous — may be recognized') : '',
        p.reworked ? el('span', { className: 'pill pill--muted' }, '🔁 already reworked') : '',
        (p.dupPct || 0) >= 50 ? el('span', { className: 'pill pill--warn' }, `~${p.dupPct}% like a post you made`) : '',
      ].filter(Boolean);
      return el(
        'label',
        { className: 'kb-row', style: 'align-items:flex-start' },
        cb,
        el('div', { style: 'flex:1;display:flex;flex-direction:column;gap:4px' }, el('div', { className: 'top', style: 'flex-wrap:wrap;gap:4px' }, ...badges), el('span', { className: 'worked-txt', style: 'white-space:normal' }, p.title)),
        p.url ? el('button', { className: 'btn xs ghost', onclick: (ev) => (ev.preventDefault(), openInAccount(acct, p.url)) }, 'Open') : '',
      );
    });
    topBox.replaceChildren(
      el(
        'div',
        { className: 'card' },
        el('div', { className: 'guard-line', style: 'margin-bottom:8px' }, `${topPosts.length} proven posts · evergreen/older picks preselected · ⏰ time-sensitive & 🔁 already-reworked left unchecked`),
        ...rows,
      ),
    );
  }
  sortSel.onchange = () => topPosts.length && renderRows();

  async function findTop() {
    topBox.replaceChildren(el('div', { className: 'loading-row' }, el('span', { className: 'spinner' }), el('span', {}, 'Reading top posts…')));
    try {
      const subsParam = subsInput.value.trim() ? `&subs=${encodeURIComponent(subsInput.value.trim())}` : '';
      const data = await api(`/accounts/${acct.id}/top-posts?t=${win.value}&minAgeDays=${Math.max(0, Number(minAge.value) || 0)}${subsParam}`);
      topPosts = data.posts || [];
      if (!topPosts.length) {
        topBox.replaceChildren(el('div', { className: 'empty' }, 'No top posts found. Widen the time window, lower the minimum age, or check the subreddits above.'));
        return;
      }
      // Smart preselect (task 6): the safe-to-repost ones — skip time-sensitive,
      // already-reworked, and near-duplicates-of-your-own — capped at 6.
      selected.clear();
      let n = 0;
      for (const p of topPosts) {
        if (n >= 6) break;
        if (p.timeSensitive || p.reworked || (p.dupPct || 0) >= 50) continue;
        selected.add(p.ref);
        n++;
      }
      renderRows();
    } catch (e) {
      topBox.replaceChildren(el('div', { className: 'empty' }, 'Could not load top posts: ' + e.message));
    }
  }

  async function reword() {
    if (topPosts.length && selected.size === 0) return toast('Pick at least one post to reword.', true);
    draftBox.replaceChildren(el('div', { className: 'loading-row' }, el('span', { className: 'spinner' }), el('span', {}, 'Rewording proven posts into fresh reposts with Claude…')));
    draftBox.scrollIntoView({ behavior: 'smooth', block: 'start' }); // jump up to the drafts (above the long list)
    const target = crossSub.value.trim().replace(/^\/?r\//i, '').replace(/[^A-Za-z0-9_]/g, '');
    const sources = topPosts
      .filter((p) => selected.has(p.ref))
      .slice(0, 6)
      .map((p) => ({ ref: p.ref, title: p.title, text: p.text, subreddit: p.subreddit, type: p.type, score: p.score, targetSub: target || undefined }));
    try {
      const res = await api(`/accounts/${acct.id}/draft-post`, { method: 'POST', body: { sources, guidance: guidance() } });
      renderReworded(res);
    } catch (e) {
      draftBox.replaceChildren(el('div', { className: 'empty' }, 'Reword failed: ' + e.message));
    }
  }

  function renderReworded(res) {
    draftBox.replaceChildren(el('div', { className: 'sum', style: 'margin:12px 0' }, '🧠 ' + (res.summary || '')));
    (res.posts || []).forEach((post, i) => {
      const titles = post.titles && post.titles.length ? post.titles : [post.sourceTitle || ''];
      const titleTa = el('input', { value: titles[0] || '', style: 'font-weight:600' });
      const titleLint = lintLine(titleTa.value);
      const titleLintHost = el('div', {});
      titleLintHost.append(titleLint);
      const refreshTitleLint = () => titleLintHost.replaceChildren(lintLine(titleTa.value));
      titleTa.oninput = refreshTitleLint;

      // Title variants as selectable chips (task 14).
      const chipRow = el('div', { className: 'top', style: 'flex-wrap:wrap;gap:6px;margin-bottom:6px' });
      const chips = titles.map((t, ti) =>
        el('button', {
          className: 'btn xs' + (ti === 0 ? ' primary' : ' ghost'),
          type: 'button',
          title: t,
          onclick: () => {
            titleTa.value = t;
            refreshTitleLint();
            chipRow.querySelectorAll('button').forEach((b) => b.classList.remove('primary'));
            chipRow.querySelectorAll('button')[ti].classList.add('primary');
          },
        }, (t.length > 42 ? t.slice(0, 40) + '…' : t) || `option ${ti + 1}`),
      );
      if (titles.length > 1) chipRow.append(el('span', { className: 'guard-line' }, 'title options →'), ...chips);

      const bodyEd = draftEditor(post.text || '', 'Reworded body — edit freely, then copy');

      // Similarity-to-source warning (task 2) — a lexical floor, not semantic.
      const bodySim = Math.round((post.bodySim || 0) * 100);
      const simBadges = [];
      if (post.text && bodySim >= 50) simBadges.push(el('span', { className: 'pill pill--warn' }, `body ~${bodySim}% like source — reword more`));
      if (post.sourceType && post.sourceType !== 'text') simBadges.push(el('span', { className: 'pill pill--muted' }, `source was a ${post.sourceType} post — this is an original text post`));

      // Target subreddit for the submit link (task 13 — editable, defaults to source/target).
      const targetSub = (post.targetSub || post.sourceSub || '').replace(/[^A-Za-z0-9_]/g, '');
      const targetInput = el('input', { value: targetSub, placeholder: 'subreddit', style: 'width:150px' });

      const copyBoth = el('button', { className: 'btn sm primary' }, '📋 Copy title + body');
      copyBoth.onclick = async () => {
        try {
          await navigator.clipboard.writeText((titleTa.value + '\n\n' + bodyEd.get()).trim());
          const o = copyBoth.textContent;
          copyBoth.textContent = 'Copied ✓';
          setTimeout(() => (copyBoth.textContent = o), 1500);
        } catch {
          toast('Copy failed — select the text manually.', true);
        }
      };

      // Open submit page prefilled with the title, and copy the body in the SAME
      // click (Reddit reliably prefills only the title). Uses each card's own sub.
      const submitBtn = el('button', { className: 'btn sm ghost' }, '📝 Copy body + open submit');
      submitBtn.onclick = async () => {
        const sub = targetInput.value.trim().replace(/^\/?r\//i, '').replace(/[^A-Za-z0-9_]/g, '');
        if (!sub) return toast('Set a target subreddit first.', true);
        try {
          await navigator.clipboard.writeText(bodyEd.get());
        } catch {}
        openInAccount(acct, `https://www.reddit.com/r/${sub}/submit?title=${encodeURIComponent(titleTa.value)}`);
      };

      // Per-card refine loop (task 8), reusing the reply refine endpoint.
      const refine = async (instruction, avoidTells) => {
        const sub = targetInput.value.trim().replace(/[^A-Za-z0-9_]/g, '');
        try {
          const r = await api(`/accounts/${acct.id}/refine-post`, { method: 'POST', body: { draft: bodyEd.get(), instruction, subreddit: sub, sourceTitle: post.sourceTitle, avoidTells } });
          bodyEd.set(r.draft);
        } catch (e) {
          toast(e.message, true);
        }
      };
      const moreDiff = el('button', { className: 'btn xs ghost' }, 'More different');
      moreDiff.onclick = () => refine('Rewrite from a completely different angle and structure so it does not resemble the source post.');
      const lessAI = el('button', { className: 'btn xs ghost' }, 'Less AI');
      lessAI.onclick = () => refine('Rewrite to sound like a real person and remove any AI tells.', bodyEd.tells());
      const shorter = el('button', { className: 'btn xs ghost' }, 'Shorter');
      shorter.onclick = () => refine('Make it noticeably shorter and punchier without losing the hook.');
      // Free-text direction: type how you want it changed, then Rewrite (or Enter).
      const dirInput = el('input', { className: 'mini-input', placeholder: 'how to rewrite (optional)…', title: 'Optional: tell Claude how to change it, then Rewrite' });
      const rewriteWith = el('button', { className: 'btn xs ghost' }, '↻ Rewrite');
      rewriteWith.onclick = () => refine(dirInput.value.trim() || 'Rewrite it in a noticeably different way while keeping the core idea.');
      dirInput.onkeydown = (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          rewriteWith.click();
        }
      };

      // Mark posted (task 5/23): paste the URL of the repost you posted → records
      // it against the source + feeds the learning loop as an original post.
      const markWrap = el('div', { style: 'display:none;gap:8px;margin-top:8px', className: 'row' });
      const urlInput = el('input', { placeholder: 'paste the URL of the post you submitted', style: 'flex:1' });
      const confirmMark = el('button', { className: 'btn xs primary' }, 'Save');
      const markBtn = el('button', { className: 'btn sm ghost' }, '✅ Mark posted');
      markBtn.onclick = () => {
        markWrap.style.display = markWrap.style.display === 'none' ? 'flex' : 'none';
      };
      confirmMark.onclick = async () => {
        if (!post.sourceRef) return toast('This source has no reference to record against.', true);
        try {
          await api(`/accounts/${acct.id}/repost-posted`, { method: 'POST', body: { sourceRef: post.sourceRef, url: urlInput.value.trim(), title: titleTa.value, text: bodyEd.get(), subreddit: targetInput.value.trim() } });
          markWrap.replaceWith(el('div', { className: 'lint ok', style: 'margin-top:8px' }, '✓ recorded — it’ll show up in your tracked posts'));
        } catch (e) {
          toast(e.message, true);
        }
      };
      markWrap.append(urlInput, confirmMark);

      draftBox.append(
        el(
          'div',
          { className: 'card' },
          el('div', { className: 'top', style: 'margin-bottom:6px;flex-wrap:wrap;gap:6px' }, el('span', { className: 'pill' }, 'repost #' + (i + 1)), accountChip(acct), ...simBadges),
          chipRow,
          el('div', { className: 'field', style: 'margin-bottom:2px' }, el('label', {}, 'Title'), titleTa),
          titleLintHost,
          bodyEd.node,
          el('div', { className: 'top', style: 'margin-top:8px;gap:6px;flex-wrap:wrap' }, el('span', { className: 'guard-line' }, 'refine:'), moreDiff, lessAI, shorter, dirInput, rewriteWith),
          el('div', { className: 'actions', style: 'margin-top:8px;flex-wrap:wrap;gap:8px;align-items:center' }, copyBoth, copyBtn(() => titleTa.value, 'Copy title'), copyBtn(() => bodyEd.get(), 'Copy body'), el('span', { className: 'guard-line' }, 'to r/'), targetInput, submitBtn, markBtn),
          markWrap,
        ),
      );
    });
    draftBox.append(el('div', { className: 'guard-line', style: 'margin:8px 2px' }, 'copy a repost and submit it to Reddit yourself — nothing posts from the tool. Reposting rules vary by subreddit; that call is yours.'));
  }

  findBtn.onclick = findTop;
  rewordBtn.onclick = reword;
  // Auto-find on open only if the account is connected + has a source list.
  if (acct.connected && (postSubsSaved || subsWatched)) findTop();
  else topBox.replaceChildren(el('div', { className: 'empty' }, acct.connected ? 'Add subreddits above (or on the Radar tab), then Find top posts.' : 'Connect this account to Reddit (Radar → Connect) to read top posts.'));
}

// --- Knowledge base ----------------------------------------------------------
function kbScopeName(accountId) {
  if (!accountId) return 'global';
  const a = state.accounts.find((x) => x.id === accountId);
  return a ? a.platform + ':' + a.handle : 'account';
}

async function renderKnowledge(main) {
  const add = el('button', { className: 'btn primary sm' }, '+ Add document');
  main.append(viewHead('Knowledge base', 'Facts, positioning, and notes Claude uses to ground drafts — for replies and new posts.', add));
  const list = el('div', {});
  main.append(list);

  async function load() {
    list.replaceChildren(el('div', { className: 'empty' }, 'Loading…'));
    try {
      const docs = await api('/knowledge');
      if (!docs.length) {
        list.replaceChildren(el('div', { className: 'empty' }, 'No documents yet. Add product facts, brand-voice notes, FAQs, or anything Claude should know when drafting.'));
        return;
      }
      list.replaceChildren();
      for (const d of docs) list.append(kbCard(d, load));
    } catch (e) {
      list.replaceChildren(el('div', { className: 'empty' }, 'Error: ' + e.message));
    }
  }
  add.onclick = () => openKbModal(null, load);
  load();
}

function kbCard(d, reload) {
  const toggle = el('input', { type: 'checkbox' });
  toggle.checked = !!d.enabled;
  toggle.onchange = async () => {
    try {
      await api(`/knowledge/${d.id}`, { method: 'PUT', body: { enabled: toggle.checked } });
      d.enabled = toggle.checked ? 1 : 0;
      toast(toggle.checked ? 'Enabled ✓' : 'Disabled.');
    } catch (e) {
      toast(e.message, true);
      toggle.checked = !toggle.checked;
    }
  };
  const edit = el('button', { className: 'btn sm ghost' }, 'Edit');
  edit.onclick = () => openKbModal(d, reload);
  const del = el('button', { className: 'btn sm danger' }, 'Remove');
  del.onclick = async () => {
    if (!confirm('Remove this document?')) return;
    await api(`/knowledge/${d.id}`, { method: 'DELETE' });
    reload();
  };
  return el(
    'div',
    { className: 'card row' },
    el(
      'div',
      { className: 'meta', style: 'min-width:0;flex:1' },
      el(
        'div',
        { className: 'top' },
        el('span', { className: 'name' }, d.title || '(untitled)'),
        el('span', { className: 'pill' }, kbScopeName(d.account_id)),
        d.enabled ? '' : el('span', { className: 'pill pill--muted' }, 'disabled'),
      ),
      el('div', { className: 'txt', style: 'margin-top:6px;white-space:pre-wrap' }, truncate(d.content, 240)),
    ),
    el('div', { className: 'actions' }, el('label', { className: 'guard-line', style: 'display:flex;align-items:center;gap:6px;cursor:pointer' }, toggle, 'on'), edit, del),
  );
}

function openKbModal(doc, reload) {
  const title = el('input', { value: doc ? doc.title : '', placeholder: 'Short title, e.g. "Product facts" or "Brand voice"' });
  const content = el('textarea', { value: doc ? doc.content : '', style: 'min-height:200px' });
  const scopeSel = el('select', {}, el('option', { value: '' }, 'All accounts (global)'), ...state.accounts.map((a) => el('option', { value: a.id }, a.platform + ':' + a.handle)));
  scopeSel.value = doc && doc.account_id ? doc.account_id : '';
  const save = el('button', { className: 'btn primary' }, doc ? 'Save' : 'Add document');
  save.onclick = async () => {
    if (!content.value.trim()) return toast('Add some content.', true);
    save.disabled = true;
    try {
      const body = { title: title.value, content: content.value, accountId: scopeSel.value || null };
      if (doc) await api(`/knowledge/${doc.id}`, { method: 'PUT', body });
      else await api('/knowledge', { method: 'POST', body });
      closeModal();
      toast('Saved.');
      reload();
    } catch (e) {
      toast(e.message, true);
      save.disabled = false;
    }
  };
  openModal(
    el(
      'div',
      {},
      el('h2', {}, doc ? 'Edit document' : 'Add knowledge document'),
      el('div', { className: 'field', style: 'margin-top:12px' }, el('label', {}, 'Title'), title),
      el('div', { className: 'field' }, el('label', {}, 'Scope'), el('div', { className: 'help' }, 'Global docs ground every account; a specific account limits it to that one.'), scopeSel),
      el('div', { className: 'field' }, el('label', {}, 'Content'), el('div', { className: 'help' }, 'Plain text. Claude uses this for facts and positioning but writes in its own words.'), content),
      el('div', { className: 'modal-foot' }, el('span', { className: 'guard-line' }, 'enabled docs are injected into drafting prompts, ranked by relevance, up to a size budget'), el('div', { className: 'actions' }, el('button', { className: 'btn ghost', onclick: closeModal }, 'Cancel'), save)),
    ),
  );
}

// --- System: shutdown / restart ----------------------------------------------
async function doRestart() {
  if (!confirm('Restart the OpenPresence server? The app will be briefly unavailable while it comes back.')) return;
  try {
    await api('/system/restart', { method: 'POST' });
  } catch {
    /* the connection may drop as the server restarts — that's expected */
  }
  toast('Restarting… reconnecting when it comes back.');
  let tries = 0;
  const iv = setInterval(async () => {
    tries++;
    try {
      await api('/health');
      clearInterval(iv);
      toast('Back up ✓ — reloading.');
      setTimeout(() => location.reload(), 600);
    } catch {
      if (tries > 40) {
        clearInterval(iv);
        toast('Still down — restart it from your terminal if it doesn’t return.', true);
      }
    }
  }, 1500);
}

async function doShutdown() {
  if (!confirm('Shut down the OpenPresence server?')) return;
  // The server tells us how it was launched, so we can name the RIGHT restart command
  // instead of always guessing "npm run dev".
  let mode = '';
  try {
    const r = await api('/system/shutdown', { method: 'POST' });
    mode = (r && r.mode) || '';
  } catch {
    /* connection drops as the server exits — fall back to the generic message */
  }
  const howToStart =
    mode === 'pm2'
      ? 'Start it again with “npm run bg”.'
      : mode === 'dev'
        ? 'Start it again with “npm run dev”.'
        : mode === 'npm'
          ? 'Start it again with “npm start”.'
          : mode === 'direct'
            ? 'Start it again from your terminal.'
            : '';
  openModal(
    el(
      'div',
      {},
      el('h2', {}, 'Shutdown complete'),
      el('p', {}, ('OpenPresence has stopped. ' + howToStart).trim()),
      el('div', { className: 'modal-foot' }, el('span', {}), el('div', { className: 'actions' }, el('button', { className: 'btn primary', onclick: () => location.reload() }, 'Reload'))),
    ),
  );
}

// Run-in-background (pm2) + run-at-startup controls. Reads the live launch mode from
// the server (never guessed) and reuses doRestart's health-poll-then-reload for the
// hand-off.
function lifecycleCard() {
  const card = el('div', { className: 'card', style: 'max-width:580px' });
  async function load() {
    card.replaceChildren(el('div', { className: 'loading-row' }, el('span', { className: 'spinner' }), el('span', {}, 'Checking how it’s running…')));
    let s;
    try {
      s = await api('/system/lifecycle');
    } catch (e) {
      card.replaceChildren(el('div', { className: 'empty' }, 'Run status unavailable: ' + e.message));
      return;
    }
    const rows = [el('h2', { style: 'margin:0 0 8px;font-size:16px' }, 'Running & startup')];
    const running = s.underPm2 ? 'In the background, supervised by pm2 ✓' : s.watchMode ? 'In your terminal (npm run dev — foreground)' : s.mode === 'npm' ? 'In your terminal (npm start — foreground)' : 'In your terminal (foreground)';
    rows.push(el('div', { className: 'field', style: 'margin:0' }, el('label', {}, 'Currently'), el('div', {}, running)));

    // pm2 powers both controls below. The installer sets it up, but offer a one-click
    // install so an older install (or a failed install step) isn't a dead end.
    if (!s.pm2Available) {
      const inst = el('button', { className: 'btn sm', style: 'margin-top:10px' }, '⤓ Install pm2');
      inst.onclick = async () => {
        inst.disabled = true;
        inst.textContent = 'Installing pm2… (up to a minute)';
        try {
          await api('/system/install-pm2', { method: 'POST' });
          toast('pm2 installed ✓');
          load();
        } catch (e) {
          toast(e.message, true);
          inst.disabled = false;
          inst.textContent = '⤓ Install pm2';
        }
      };
      rows.push(inst, el('div', { className: 'guard-line' }, 'pm2 (the background runner) isn’t installed yet — the options below need it.'));
    }

    if (!s.underPm2) {
      const bgBtn = el('button', { className: 'btn sm', style: 'margin-top:10px' }, '⇢ Move to running in background');
      let reason = '';
      if (s.watchMode) reason = 'Not available under "npm run dev" — restart with "npm start" first.';
      else if (!s.pm2Available) reason = 'Install pm2 above first.';
      if (reason) {
        bgBtn.disabled = true;
        rows.push(bgBtn, el('div', { className: 'guard-line' }, reason));
      } else {
        bgBtn.onclick = () => moveToBackground(bgBtn);
        rows.push(bgBtn, el('div', { className: 'guard-line' }, 'Keeps running after you close the terminal and auto-restarts on a crash (pm2). The app briefly restarts, then this page reloads.'));
      }
    } else {
      rows.push(el('div', { className: 'guard-line', style: 'margin-top:6px' }, 'Use the ⟳ Restart / ⏻ Shutdown buttons (bottom of the sidebar) to control the background service.'));
    }

    if (s.startup && s.startup.supported) {
      const tog = el('input', { type: 'checkbox' });
      tog.checked = !!s.startup.enabled;
      tog.disabled = !s.pm2Available;
      tog.onchange = async () => {
        tog.disabled = true;
        try {
          await api('/system/startup', { method: 'POST', body: { enable: tog.checked } });
          toast(tog.checked ? 'Will start automatically when you log in ✓' : 'Startup disabled.');
        } catch (e) {
          toast(e.message, true);
          tog.checked = !tog.checked;
        } finally {
          tog.disabled = !s.pm2Available;
        }
      };
      rows.push(el('hr', {}));
      rows.push(el('label', { style: 'display:flex;align-items:center;gap:8px;cursor:pointer;margin:8px 0' }, tog, `Start automatically when I log in (${s.startup.method})`));
      rows.push(el('div', { className: 'guard-line' }, 'Starts at logon on your own desktop — not a background service (a Reddit browser window needs a desktop).' + (s.pm2Available ? '' : ' Install pm2 above first.')));
    }
    card.replaceChildren(...rows);
  }
  load();
  return card;
}

async function moveToBackground(btn) {
  if (!confirm('Move OpenPresence to running in the background (pm2)? It briefly restarts, then keeps running after you close this terminal.')) return;
  btn.disabled = true;
  btn.textContent = 'Moving to background…';
  try {
    await api('/system/background', { method: 'POST' });
  } catch (e) {
    toast(e.message, true);
    btn.disabled = false;
    btn.textContent = '⇢ Move to running in background';
    return;
  }
  toast('Moving to background… reconnecting when it’s back.');
  let tries = 0;
  const iv = setInterval(async () => {
    tries++;
    try {
      await api('/health');
      clearInterval(iv);
      toast('Now running in the background ✓ — reloading.');
      setTimeout(() => location.reload(), 700);
    } catch {
      if (tries > 40) {
        clearInterval(iv);
        toast('Still reconnecting — if it doesn’t return, run "npm run bg" in your terminal.', true);
      }
    }
  }, 1500);
}

// --- shell -------------------------------------------------------------------
async function render() {
  const main = $('#main');
  // The Inbox's key handler closes over the cards this is about to tear down, so drop it
  // BEFORE the teardown — whatever the next view is. It used to survive an Inbox rebuild,
  // and for the /queue round-trip every keystroke ran x/m against a card that was gone.
  // renderQueue's load attaches an inert one, then the real one once the rows are in.
  if (state.queueKey) {
    document.removeEventListener('keydown', state.queueKey);
    state.queueKey = null;
  }
  // Staying on the Inbox (a facet click, a deferred rebuild): keep the caret for renderList.
  if (state.view === 'queue' && !state.queueRefocus) state.queueRefocus = caretOf(typingField());
  noteTeardown(); // this replaceChildren is about to destroy whatever field has focus
  main.replaceChildren();
  if (state.view !== 'radar') state.radarRepaint = null; // it closes over the old list
  if (state.view !== 'radar' && state.radarKey) {
    document.removeEventListener('keydown', state.radarKey);
    state.radarKey = null;
  }
  [...$('#nav').children].forEach((b) => {
    if (b.tagName !== 'BUTTON') return;
    const on = b.dataset.view === state.view;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  });
  try {
    if (state.view === 'radar') await renderRadarView(main);
    else if (state.view === 'queue') await renderQueue(main);
    else if (state.view === 'tracked') await renderTracked(main);
    else if (state.view === 'posts') await renderPosts(main);
    else if (state.view === 'respond') await renderRespond(main);
    else if (state.view === 'knowledge') await renderKnowledge(main);
    else if (state.view === 'accounts') await renderAccounts(main);
    else if (state.view === 'settings') await renderSettings(main);
    else if (state.view === 'activity') await renderActivity(main);
  } catch (e) {
    main.append(el('div', { className: 'empty' }, 'Error: ' + e.message));
  }
}

$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.view = b.dataset.view;
  state.queueScroll = null; // a manual nav starts the target view fresh (no stale restore)
  render();
});

async function boot() {
  initTheme();
  const restart = $('#btnRestart');
  const shutdown = $('#btnShutdown');
  if (restart) restart.onclick = doRestart;
  if (shutdown) shutdown.onclick = doShutdown;
  try {
    // loadLintRules never rejects (it keeps the inline fallback), and the count is
    // optional — neither may stop the page from booting.
    const [health, platforms, s, count] = await Promise.all([api('/health'), api('/platforms'), api('/settings'), api('/queue/count').catch(() => null), loadLintRules()]);
    state.platforms = platforms;
    state.settings = s;
    $('#claudeMode').textContent = health.mockClaude ? 'claude: MOCK' : 'claude: via Claude Code';
    await loadAccounts();
    // Land where the work is: an Inbox with items waiting beats an empty Radar you'd
    // have to scan first. An empty Inbox keeps the Radar default (and its onboarding).
    if (count && count.total > 0) {
      state.view = 'queue';
      applyBadge(count);
    }
  } catch (e) {
    toast('Backend not reachable: ' + e.message, true);
  }
  render();
  refreshBadge();
  subscribeEvents();
  // Tab back after posting on Reddit → reconcile what you copied (#7). Both events fire
  // on return; the reconciling guard makes the second a no-op. Only reads when something
  // is actually awaiting, so idle focus changes cost nothing.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconcileAwaitingPosts();
  });
  window.addEventListener('focus', reconcileAwaitingPosts);
  // Poll as a fallback if the SSE stream is unavailable, but far less often.
  setInterval(refreshBadge, 120000);
}

// Live updates via SSE: update the badge instantly and refresh the active view
// when new items land, instead of waiting for the poll. EventSource auto-reconnects.
function subscribeEvents() {
  if (!('EventSource' in window)) return;
  try {
    const es = new EventSource('/api/events');
    es.addEventListener('queue', (ev) => {
      try {
        const c = JSON.parse(ev.data);
        applyBadge(c);
        // Same count as the Inbox last rendered → nothing to rebuild. The count event
        // also fires for status flips this page already reflects (its own dismiss, a
        // done), and a no-op rebuild still tore down whatever you had focused.
        if (state.view === 'queue' && countKey(c) !== state.queueCountKey) requestQueueRefresh();
      } catch {}
    });
    // Sessions resume in the background well after the page loads (a headed Chrome per
    // account, staggered), so the snapshot we fetched at boot goes stale within
    // seconds. Refresh when the server says an account settled, instead of leaving
    // "not connected" on screen until the user reloads.
    es.addEventListener('accounts', (ev) => {
      // Payload: { account, reason: 'pacing' } after Mark posted / tab-back detection /
      // the scheduler's detect; { resuming: N } or a bare { account } when a session is
      // (re)connecting or settled. Only `reason` decides anything here.
      let d = {};
      try {
        d = JSON.parse(ev.data) || {};
      } catch {
        /* no body: treat it as a session change, the older meaning */
      }
      loadAccounts()
        .then(() => {
          // The Inbox reads pacing (the "posted Nm ago — wait" pill) and connection state
          // off this snapshot too; its own refresh path honours the in-flight-op and
          // typing gates, so route through it rather than a bare render().
          if (state.view === 'queue') { requestQueueRefresh(); return; }
          if (state.ops > 0) return; // never tear down an in-flight Rewrite/Clean-up
          // Accounts is ABOUT this snapshot (connection state, replies posted today) — but a
          // render() destroys any field you're in, so never while one has the keyboard.
          if (state.view === 'accounts') { if (!mainFieldFocused()) render(); return; }
          // reason:'pacing' = you just posted, so only the "posted Nm ago — wait" pill and
          // the Copy&open dimming moved. A render() tore the whole Radar list down for that
          // — scroll to the top, a half-typed subreddit edit snapped back, caret gone — but
          // returning early left the pill stale until the next scan, which is the one moment
          // it matters. Repaint just the list instead, and only when no field has focus.
          if (d.reason === 'pacing') {
            if (state.view === 'radar' && state.radarRepaint && !mainFieldFocused()) state.radarRepaint();
            return;
          }
          if (state.view === 'radar') render();
        })
        .catch(() => {});
    });
    es.addEventListener('scan', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (d.phase === 'done' && state.view === 'queue') requestQueueRefresh();
      } catch {}
    });
  } catch {
    /* SSE unavailable — the poll covers it */
  }
}
boot();
