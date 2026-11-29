import { db } from './db.js';

// The account's learned self-profile: what it has said about itself, and how it
// actually writes. Read from its own public history (see server's /learn route).
//
// Two rules this module exists to enforce:
//  1. NOTHING reaches a prompt until a human approves it. A profile shapes every
//     draft, so a bad read would silently colour all of them — and you'd have no way
//     to see why. Learning produces a 'draft'; approving is a separate, explicit act.
//  2. It is EVIDENCE, not aspiration. The persona setting says how the account wants
//     to sound; this says how it did sound. They answer different questions — see
//     the precedence note in claude.ts's grounding blocks.

export interface AccountProfile {
  account_id: string;
  facts: string;
  voice: string;
  status: 'draft' | 'approved';
  learned_at: string | null;
  sample_n: number;
}

/** The profile as stored, whatever its status — for the review UI. */
export function get(accountId: string): AccountProfile | null {
  return (db.prepare('SELECT * FROM account_profile WHERE account_id = ?').get(accountId) as unknown as AccountProfile) ?? null;
}

/** ONLY an approved profile, and only the parts that have content — this is the one
 *  the drafting paths call. Unapproved work-in-progress must never leak into a prompt.
 *
 *  The keys are selfFacts/selfVoice, NOT facts/voice, to match DraftContext — every
 *  caller spreads this into a context object, and TypeScript does not excess-property
 *  check spreads, so a mismatched name here compiles clean and silently disables the
 *  whole feature. It shipped that way once. Renaming a key is a prompt-level change:
 *  verify with DEBUG_PROMPT, not with a test of this function's return value. */
export function approved(accountId: string): { selfFacts?: string; selfVoice?: string } {
  const p = get(accountId);
  if (!p || p.status !== 'approved') return {};
  return { selfFacts: p.facts.trim() || undefined, selfVoice: p.voice.trim() || undefined };
}

/** Store a freshly-learned profile for review. Always lands as a 'draft', even over an
 *  approved one: a re-learn is new inference and has to be re-approved. */
export function saveDraft(accountId: string, p: { facts: string; voice: string; sampleN: number }): void {
  db.prepare(
    `INSERT INTO account_profile (account_id, facts, voice, status, learned_at, sample_n)
     VALUES (?, ?, ?, 'draft', ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET facts = excluded.facts, voice = excluded.voice, status = 'draft', learned_at = excluded.learned_at, sample_n = excluded.sample_n`,
  ).run(accountId, p.facts, p.voice, new Date().toISOString(), p.sampleN);
}

/** Save the human's edits, and set whether it's live. Edits are the whole point — the
 *  model's read is a starting draft, not the truth.
 *
 *  learned_at/sample_n describe THE READ, so this never touches them: the ON CONFLICT
 *  leaves the real ones intact across an edit, and a hand-written profile (no read ever
 *  happened) inserts NULL rather than claiming a history read it didn't do. */
export function save(accountId: string, p: { facts: string; voice: string; approved: boolean }): void {
  db.prepare(
    `INSERT INTO account_profile (account_id, facts, voice, status, learned_at, sample_n)
     VALUES (?, ?, ?, ?, NULL, 0)
     ON CONFLICT(account_id) DO UPDATE SET facts = excluded.facts, voice = excluded.voice, status = excluded.status`,
  ).run(accountId, p.facts.trim(), p.voice.trim(), p.approved ? 'approved' : 'draft');
}
