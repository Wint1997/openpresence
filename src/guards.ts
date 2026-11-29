import Bottleneck from 'bottleneck';
import { config } from './config.js';

// --- Rate governor -----------------------------------------------------------
// One global limiter for Claude drafting so we stay a courteous subscription
// citizen. Bottleneck queues excess calls rather than dropping them.
export const draftLimiter = new Bottleneck({
  maxConcurrent: 1,
  minTime: config.guards.draftMinIntervalMs,
});

// A SECOND lane for the calls a human is sitting on (Rewrite / Shorter / Clean-up /
// Draft / Check angles). They used to queue FIFO behind background drafting on the one
// slot above — up to the 300s radar timeout, with the button showing "…" and no reason —
// and Bottleneck priorities cannot preempt an in-flight job, so a separate limiter is the
// only thing that actually removes the wait. Tradeoff, on purpose: at most TWO Claude
// calls in flight (one background, one human) instead of one — a somewhat faster
// subscription burn only while both lanes are busy.
export const humanLimiter = new Bottleneck({
  maxConcurrent: 1,
  minTime: config.guards.draftMinIntervalMs,
});

/** Queue depth per lane (plus the totals, kept for older pages). The UI's "queued behind N
 *  drafts" must read the HUMAN lane: a Rewrite never waits on background scans, so the
 *  summed figure claimed a wait that did not exist for the whole ~40s of the call. */
export function claudeQueueCounts(): { queued: number; running: number; human: { queued: number; running: number }; background: { queued: number; running: number } } {
  const lane = (l: Bottleneck) => {
    const c = l.counts();
    return { queued: c.QUEUED + c.RECEIVED, running: c.RUNNING + c.EXECUTING };
  };
  const background = lane(draftLimiter);
  const human = lane(humanLimiter);
  return { queued: background.queued + human.queued, running: background.running + human.running, human, background };
}

// --- Content-diversity guard -------------------------------------------------
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Dice coefficient over character bigrams — cheap, dependency-free. */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const bigrams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) ?? 0) + 1);
    }
    return m;
  };
  const ma = bigrams(a);
  const mb = bigrams(b);
  let overlap = 0;
  let total = 0;
  for (const n of ma.values()) total += n;
  for (const n of mb.values()) total += n;
  for (const [g, na] of ma) {
    const nb = mb.get(g);
    if (nb) overlap += Math.min(na, nb);
  }
  return (2 * overlap) / total;
}

/** Highest similarity of `text` against any of `others` (normalized), else 0.
 *  Used by the radar to flag near-duplicate drafts across an account's picks. */
export function maxSimilarity(text: string, others: string[]): number {
  const a = normalize(text);
  if (!a) return 0;
  let m = 0;
  for (const o of others) {
    const s = similarity(a, normalize(o));
    if (s > m) m = s;
  }
  return m;
}

/** Best match PER KIND, so a caller can say WHAT matched — not just how much (e.g. your
 *  own earlier reply vs. a sibling draft from the same scan). Normalizes each side once
 *  (maxSimilarity re-normalizes every candidate on every call). */
export function bestByKind<K extends string, M>(text: string, entries: { text: string; kind: K; meta?: M }[]): Partial<Record<K, { sim: number; meta?: M }>> {
  const out: Partial<Record<K, { sim: number; meta?: M }>> = {};
  const a = normalize(text);
  if (!a) return out;
  for (const e of entries) {
    const s = similarity(a, normalize(e.text));
    const cur = out[e.kind];
    if (!cur || s > cur.sim) out[e.kind] = { sim: s, meta: e.meta };
  }
  return out;
}

/** Pick the best-matching one of your recent submissions for a reworded repost, for
 *  auto-detecting that you posted it: same subreddit, posted AFTER the reword
 *  (`draftedMs`), a near-identical title, and never the source post itself. Returns
 *  the highest-similarity match at/above `minSim`, or null. Pure — the recency +
 *  identity guards keep it from false-matching an old / unrelated submission. */
export function bestRepostMatch<T extends { ref: string; title: string; subreddit: string; createdUtc: number }>(
  rp: { sourceRef: string; targetSub: string; title: string; draftedMs: number },
  subs: T[],
  minSim = 0.8,
): T | null {
  const nt = normalize(rp.title);
  let best: T | null = null;
  let bestSim = 0;
  for (const s of subs) {
    if (s.ref === rp.sourceRef) continue;
    if (s.subreddit.toLowerCase() !== rp.targetSub.toLowerCase()) continue;
    if (s.createdUtc * 1000 <= rp.draftedMs) continue;
    const sim = similarity(nt, normalize(s.title));
    if (sim >= minSim && sim > bestSim) {
      best = s;
      bestSim = sim;
    }
  }
  return best;
}
