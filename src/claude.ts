import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import { config } from './config.js';
import * as settings from './settings.js';
import { similarity, normalize } from './guards.js';
import { deTell } from './linter.js';
import * as usage from './usage.js';
import type { CallUsage } from './usage.js';

// Draft replies by shelling out to the Claude Code CLI in headless mode. This
// uses whatever account Claude Code is logged into — i.e. your Max subscription
// — rather than a metered API key. Output is validated with zod before it is
// ever shown as a candidate reply.

// ONE draft, not a tone trio. We used to ask for friendly/concise/formal, but every
// path except the Respond tab immediately threw two of them away — 3x the output
// tokens for text nobody ever saw — and nothing learned from which one you kept.
const DraftSchema = z.object({
  summary: z.string(),
  draft: z.string().min(1),
});
export type DraftResult = z.infer<typeof DraftSchema>;

// Shared anti-AI-tell CORE — applies to BOTH replies and posts.
const AUTHENTIC_CORE = [
  'Write like a real person on Reddit, not a marketer or an AI.',
  // "firsthand experience" used to be an unconditional suggestion, which is an invitation
  // to invent one. It is now gated on the facts block being the source.
  'Lead with something concrete — a specific detail, number, or (only if the facts below supply one) firsthand experience — NEVER a generic opener like "Great question", "Great point", "Absolutely", or "I completely agree".',
  // Fabrication is the one tell a reader can actually check: an invented "I've run both
  // for years" gets called out by the next commenter and follows the account around.
  // The denylist below can't express it, so name the sanctioned sources and give the
  // model somewhere else to go when none applies.
  'Never invent a personal experience, credential, purchase, location, or number. Firsthand detail may come ONLY from the facts block, the knowledge base, or what [YOU] said in this thread. If none applies, lead with the answer itself, a concrete mechanism, or a specific recommendation — not a made-up story.',
  "Match the subreddit's tone and length; short and direct usually beats long and polished.",
  'AVOID the tells that read as AI: em-dash overuse, the "it\'s not just X, it\'s Y" construction, rule-of-three lists, bolding key terms, a bullet for every sentence, transition scaffolding ("In conclusion", "Moreover"), and words like delve, tapestry, meticulous, nuanced. Deliberately alternate very short and longer sentences — that burstiness is what AI detectors score.',
].join(' ');

// Reply-specific authenticity (echo-avoidance). These rules make sense for a REPLY
// but wreck a POST's opening hook, so the reword path uses AUTHENTIC_CORE alone.
const AUTHENTIC = [
  AUTHENTIC_CORE,
  // The positive half. The rest of this prompt is a denylist, and a model given only
  // things to avoid hedges its way around them. This is what a comment that earns
  // votes DOES — and it is reply-shaped ("answer first", "no closing question"), which
  // is why it lives here and not in the CORE the post paths share.
  "Answer the actual question in the first sentence. Pick ONE recommendation and say why; do not survey the options or hedge both ways. One point, made well — skip the second and third. No closer: no well-wishes, no 'hope this helps', and never end with a question meant to prompt engagement. A one-liner is fine for a simple question. Joke only if the thread's existing comments do.",
  "Paraphrase the poster's situation in your own words; do not echo their phrasing back.",
  'If the reply touches something the account is affiliated with, disclose it plainly in the FIRST sentence.',
].join(' ');

const SYSTEM = [
  'You help a human draft a Reddit comment from one specific person.',
  'You are one step in a human-in-the-loop tool: the person always reviews, edits, and approves before anything is posted. You never post.',
  'Return ONLY a JSON object, no prose, no markdown fences, matching exactly:',
  '{"summary": string, "draft": string}',
  'Provide exactly ONE draft: a complete, ready-to-send reply. Favor short and direct over long and polished.',
  'Keep replies natural and specific to the thread. No hashtags unless the thread uses them. No "as an AI" language.',
  AUTHENTIC,
].join(' ');

// --- Learn account ----------------------------------------------------------
const LearnSchema = z.object({ facts: z.string(), voice: z.string() });
export type LearnedProfile = z.infer<typeof LearnSchema>;

/** Read an account's OWN past posts/comments and describe (a) what it has stated about
 *  itself and (b) how it actually writes. The result is a DRAFT for a human to approve
 *  — see profile.ts. Called once per learn, not per draft, so its ~40s amortises. */
export async function learnAccount(samples: { kind: 'post' | 'comment'; subreddit: string; title?: string; text: string }[], usageTag?: string): Promise<LearnedProfile> {
  if (config.claude.mock) {
    return {
      facts: '[MOCK] 34F, lives near Lyon, France. ~3 months into Hyrox training. Works in software.',
      voice: '[MOCK] Lowercase, casual, self-deprecating. Short sentences, lots of "honestly" and "lol". Hedges constantly. No emoji.',
    };
  }
  const corpus = samples
    .map((s, i) => `--- ${i + 1}. ${s.kind} in r/${s.subreddit}${s.title ? `\nTitle: ${s.title}` : ''}\n${(s.text ?? '').replace(/\s+/g, ' ').slice(0, 900)}`)
    .join('\n');
  const prompt = [
    'You are profiling ONE Reddit account from its own past posts and comments, so a drafting tool can write replies that sound like the same person.',
    'Return ONLY a JSON object, no prose, no markdown fences, matching exactly: {"facts": string, "voice": string}',
    '',
    '"facts" — durable things THIS PERSON EXPLICITLY STATED about themselves: age, gender, where they live, job, experience level, gear they own, family/pets, health, firm positions they hold. Rules:',
    '- ONLY what they actually said. Never infer, guess, or embellish. If they never said their age, it is not in the list. A fact you invent here will be repeated as truth in every future reply, so when in doubt LEAVE IT OUT.',
    '- Durable only: "I live in Lyon" yes; "I had a bad run today" no.',
    '- Note contradictions or changes over time rather than picking one (e.g. "said Berlin in 2023, Lyon in 2025").',
    '- Plain short lines. Empty string if they revealed nothing.',
    '',
    '"voice" — how they WRITE, concretely enough to imitate. Cover: tone and register; formality; sentence length and rhythm; vocabulary and pet words/phrases; capitalisation and punctuation habits; slang, abbreviations, emoji; how much they hedge, joke, or swear; how they open and close; typical length. Describe what is THERE, including sloppiness — do not flatter them or describe how they "should" write.',
    '',
    `The account's own posts and comments:\n${corpus}`,
    'Respond with the JSON object only.',
  ].join('\n');
  const raw = await runClaude(prompt, { usageTag });
  const json = extractJsonObject(raw);
  if (!json) throw new Error('Claude Code did not return JSON. Raw: ' + raw.slice(0, 300));
  const parsed = LearnSchema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new Error('Learned profile did not match the expected shape: ' + parsed.error.message);
  return parsed.data;
}

export interface DraftContext {
  rules?: string; // community rules to respect
  selfFacts?: string; // APPROVED learned facts — what they've said about themselves
  selfVoice?: string; // APPROVED learned voice — how they actually write
  examples?: string[]; // past replies that performed well (few-shot)
  knowledge?: string; // knowledge-base material to ground the reply
  voiceProfile?: string; // observed house style of this subreddit
  editPairs?: { draft: string; final: string }[]; // how the user rewrote past drafts
  avoidTells?: string[]; // specific AI tells to eliminate (one-click clean-up)
  chain?: ChainItem[]; // the post + every comment above the target, oldest first
  threadSelf?: string[]; // this account's OTHER comments in the same thread (off the ancestor path)
  topComments?: { author: string; text: string; score?: number }[]; // the thread's CURRENT top comments — what has already been said
  selfName?: string; // this account's username, for marking its own items [YOU]
  post?: boolean; // a standalone POST being refined, not a reply — the subreddit's comment-length budget must not shrink it
  usageTag?: string; // the account id, so this call's tokens/cost land on its usage meter
}

/** One node of the conversation above (and including) the thing being replied to. */
export interface ChainItem {
  kind: 'post' | 'comment';
  author: string;
  text: string;
  title?: string; // posts only
  subreddit?: string; // the root post's sub
  mine: boolean; // written by THIS account
  target?: boolean; // the item the draft is replying to
  gapBefore?: boolean; // ancestors above this one couldn't be fetched — don't imply it replies to the post
}

// Render the conversation for the prompt. Pure + exported so it's unit-testable.
//
// Why this exists: every drafting path used to hand-build its own context string, and
// none of them said who wrote what. The reported case: the user asked a question as an
// AMATEUR, someone replied, and the draft answered as a subject-matter expert — because
// the user's own post never reached the prompt.
//
// The rule we render is broader than that example. It is not "keep the facts straight"
// and it is not only about expertise — it is SOUND LIKE THE SAME PERSON: their tone,
// vocabulary, rhythm, formality, punctuation habits and hedging, as well as every
// self-fact they revealed. Their actual words in the thread are better evidence of who
// they are than the abstract persona setting, so the [YOU] items outrank it on conflict.
// The chain fixes "what was said"; [YOU] fixes "who said it".
//
// Budget is deliberately ASYMMETRIC: the account's own words are the signal we most
// need and are never dropped to make room; a stranger's middle comments are the first
// thing elided. ~40s of CLI overhead dwarfs a few thousand extra chars, so we spend
// characters freely — but not unboundedly, on a 200-deep argument.
// [YOU] and the reply marker are OUR control tokens. Thread text is written by
// strangers, so it must never be able to forge one — a comment containing "[YOU]"
// would otherwise read to Claude as something this account said.
const deforge = (s: string): string =>
  (s ?? '')
    .replace(/\[\s*YOU\s*\]/gi, '(you)')
    .replace(/>>>\s*REPLY TO THIS\s*<<</gi, 'reply to this');
const cut = (s: string, n: number): string => {
  const t = deforge(s).trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
};
export function renderChain(items: ChainItem[], selfName?: string): string {
  if (!items.length) return '';
  const mineExists = items.some((i) => i.mine);
  const lines: string[] = [`Thread you are replying to, oldest first.${mineExists ? ` "[YOU]" marks what THIS ACCOUNT${selfName ? ` (u/${selfName})` : ''} wrote.` : ''}`];

  // Keep: the root post, the target, and every own-item. Elide a stranger's middles,
  // keeping the 4 nearest the target (they're the live conversation).
  const keep = new Set<number>();
  items.forEach((it, i) => {
    if (it.kind === 'post' || it.target || it.mine) keep.add(i);
  });
  const strangers = items.map((it, i) => ({ it, i })).filter(({ it, i }) => !keep.has(i) && !it.mine);
  strangers.slice(-4).forEach(({ i }) => keep.add(i));

  let ownBudget = 4000;
  let elided = 0;
  let n = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    if (!keep.has(i)) {
      elided++;
      continue;
    }
    if (elided) {
      lines.push(`… (${elided} intermediate ${elided === 1 ? 'comment' : 'comments'} omitted) …`);
      elided = 0;
    }
    // Ancestors above this one were out of reach — say so, or the next line would read
    // as a direct reply to the post when it isn't.
    if (it.gapBefore) lines.push('… (earlier replies in this thread could not be fetched) …');
    const you = it.mine ? ' [YOU]' : '';
    if (it.kind === 'post') {
      lines.push(`[POST${it.subreddit ? ` · r/${deforge(it.subreddit)}` : ''} · by u/${deforge(it.author)}]${you}${it.target ? '  >>> REPLY TO THIS <<<' : ''}`);
      if (it.title) lines.push(`Title: ${cut(it.title, 300)}`);
      if (it.text) lines.push(cut(it.text, 2000));
    } else {
      n++;
      if (it.target) lines.push('>>> REPLY TO THIS <<<');
      lines.push(`[${n} · comment by u/${deforge(it.author)}]${you}`);
      // Own words verbatim-ish (they define the voice to continue); the target in full;
      // strangers' middles get less.
      let budget = 600;
      if (it.target) budget = 1500;
      else if (it.mine) {
        budget = Math.min(1200, Math.max(200, ownBudget));
        ownBudget -= budget;
      }
      lines.push(cut(it.text, budget));
    }
  }
  if (elided) lines.push(`… (${elided} intermediate ${elided === 1 ? 'comment' : 'comments'} omitted) …`);

  if (mineExists) {
    lines.push(
      '',
      'Items marked [YOU] were written by this account. Your draft is that SAME person still talking. STAY IN CHARACTER — the test is that someone reading this thread top to bottom cannot tell where they stopped writing and you started. Those [YOU] items are the best evidence you have of who this person is; where they conflict with the persona description above, THEY WIN — that is how this person actually writes.',
      '- SOUND like them. Study the [YOU] items and match how they write, not just what they know: tone and register, vocabulary and word choice, sentence length and rhythm, how formal or loose they are, punctuation and capitalisation habits, whether they use slang, abbreviations or emoji, how much they hedge or swear, how they open and close. Do not show up more polished, more articulate, better organised, or more confident than they were — becoming the "improved" version of them IS breaking character.',
      '- Everything [YOU] revealed about yourself stays true: experience level, gender, age, where you live, job, what you own, your circumstances, the stance you took. If [YOU] asked as a beginner, stay a beginner — do NOT answer as an expert who happened to ask a naive question. If [YOU] said you are a woman, you still are. If [YOU] said you are in France, you are still in France.',
      '- Never contradict, upgrade, walk back, or quietly drop something [YOU] established. Do not re-answer what [YOU] already answered, and do not re-ask what [YOU] already asked.',
      '- Do not re-introduce context [YOU] already gave; write as the same person picking the conversation back up.',
    );
  }
  return lines.join('\n');
}

// Shared instruction for injecting knowledge-base material into any prompt.
function knowledgeBlock(knowledge?: string): string {
  return knowledge && knowledge.trim()
    ? `Reference material from the account owner's knowledge base. Use these facts, details, and positioning where they're relevant and accurate to the topic — but write in your own words, never paste it verbatim, and don't refer to "my knowledge base":\n${knowledge.trim()}`
    : '';
}

/** The account's OTHER comments in this same thread (off the ancestor path the chain walks),
 *  as a "stay consistent, don't contradict these" block. Shared by EVERY reply-drafting prompt
 *  (buildPrompt AND refineDraft) so the two can't drift — the Rewrite path silently dropping
 *  this while buildPrompt renders it is exactly the "renderer perfect, other path forgot it"
 *  trap this repo keeps hitting. */
function threadSelfBlock(threadSelf?: string[]): string {
  if (!threadSelf || !threadSelf.length) return '';
  return (
    'You have ALREADY posted the following in THIS SAME thread (elsewhere in it, not shown in the conversation above). These are YOUR words — stay consistent with them and never contradict, re-answer, walk back, or forget them:\n' +
    threadSelf.map((t) => '- ' + (t || '').replace(/\s+/g, ' ').trim().slice(0, 500)).join('\n')
  );
}

/** The thread's CURRENT top comments, as "this ground is taken" — the same signal the
 *  Inbox angle-check judges after the fact, fed in BEFORE the draft exists so the model
 *  never spends its one point on the answer three people already gave. Shared by
 *  buildPrompt and buildRefinePrompt for the same reason threadSelfBlock is. Strangers'
 *  text, so it goes through `cut` (deforged). `hasSummary` is false on the refine path,
 *  whose reply shape has no summary field to "say so" in. */
function alreadySaidBlock(topComments?: { author: string; text: string; score?: number }[], opts: { hasSummary?: boolean } = {}): string {
  if (!topComments || !topComments.length) return '';
  const lines = topComments.slice(0, 10).map((c) => `- u/${deforge(c.author || '?')}${typeof c.score === 'number' ? ` (${c.score} pts)` : ''}: ${cut(c.text, 600)}`);
  return (
    'Already said in this thread (current top comments):\n' +
    lines.join('\n') +
    '\nDo not repeat these points. If the obvious answer is taken, add the specific thing that is missing or take a different angle' +
    (opts.hasSummary === false ? '.' : '; if nothing is left to add, say so in summary so the human can skip it.')
  );
}

// The subreddit voice line the server computes carries "~N chars" — that sub's median
// comment length. It used to sit inside the house-style block as one stat among three,
// and drafts ran several times past it anyway: a number the model can skim is not a
// budget. Say it as one. Multi-sub Radar profiles are one line per sub, so the budget
// is rendered per sub too.
function lengthBudgetLine(voiceProfile?: string): string {
  if (!voiceProfile) return '';
  const found: string[] = [];
  for (const m of voiceProfile.matchAll(/(?:r\/([A-Za-z0-9_]+):\s*)?~(\d+)\s*chars/g)) found.push(m[1] ? `~${m[2]} characters in r/${m[1]}` : `~${m[2]} characters`);
  if (!found.length) return '';
  return `Length budget: at or under ${found.join('; ')}. That is the typical comment length there — going well past it reads as an essay, not a comment.`;
}

// Shared grounding blocks used by EVERY drafting prompt (reply, refine, radar, reword),
// so a signal the app computes never gets dropped on one path. Radar used to keep its
// own copy of the self-facts/voice blocks and its own examples renderer — the two had
// already drifted in wording, and a field added here would have silently not existed
// there. One renderer, one place to look.
function groundingBlocks(ctx: {
  voiceProfile?: string;
  editPairs?: { draft: string; final: string }[];
  avoidTells?: string[];
  selfFacts?: string;
  selfVoice?: string;
  examples?: string[]; // real posted replies, as writing samples (NOT passed by the reword path — a reply is not a post)
  examplesBySub?: Record<string, string[]>; // Radar: per-subreddit samples, preferred over the flat list when present
  examplesAnySub?: boolean; // the flat list was pulled across subreddits — don't label it as native to one
  hasPersona?: boolean; // a blank persona is normal — don't tell the model to outrank a block that isn't there
  post?: boolean; // drafting a standalone POST: the comment-derived length budget doesn't apply
}): string[] {
  const parts: string[] = [];
  // Learned from the account's OWN history, and reviewed by its owner. These answer a
  // different question than the persona above: the persona is how they want to sound,
  // this is how they DO sound. So they win on voice mechanics and on facts — while the
  // persona still owns stance and positioning, which is what it's actually for.
  //
  // The facts are the SANCTIONED source of firsthand detail (see the anti-fabrication
  // rule in AUTHENTIC_CORE). The old closer, "do not recite these; just don't contradict
  // them", only told the model what not to do with them — and left it free to invent the
  // experiences it did use.
  if (ctx.selfFacts && ctx.selfFacts.trim())
    parts.push(
      `Things this account has ALREADY said about itself publicly. Treat them as true and never contradict them — a reply that changes who this person is gets noticed:\n${ctx.selfFacts.trim()}\nThese are the ONLY firsthand experiences you may draw on. Use one when it genuinely fits the question; otherwise do not mention yourself.`,
    );
  if (ctx.selfVoice && ctx.selfVoice.trim())
    parts.push(
      [
        'How this account ACTUALLY writes, observed from its own past posts. Write like this. Do not clean it up, tidy the punctuation, or make it more articulate — the goal is that it reads as the same person, not a better version of them.',
        ctx.selfVoice.trim(),
        // Rank it against the other voice authorities, or the model gets contradictory
        // orders and picks arbitrarily. The general anti-AI-tells guidance exists to stop
        // a draft sounding like a machine; writing exactly like this specific human is a
        // BETTER way to satisfy that, so it wins on mechanics where the two collide.
        // Em dashes are deliberately NOT on the list: deTell strips them from every draft
        // regardless, so promising the model it could keep them was a lie the pipeline
        // then quietly undid.
        'This description outranks the general writing guidance at the top wherever they genuinely disagree about mechanics — sentence-length variety, punctuation, how to open. Those rules are there to stop a draft sounding like an AI, and sounding exactly like this person achieves that better. Keep following them wherever they do not conflict.' +
          (ctx.hasPersona ? ' It also outranks the persona description above, which is intent; this is evidence.' : ''),
        'If the thread itself contains items marked [YOU], those are this same person writing more recently and in this exact context — where they disagree with this description, prefer them.',
      ].join('\n'),
    );
  if (ctx.voiceProfile && ctx.voiceProfile.trim()) {
    parts.push(`Observed house style of the subreddit(s) involved, NOT of this account — fit each one's register without losing the account's own voice:\n${ctx.voiceProfile.trim()}`);
    const budget = ctx.post ? '' : lengthBudgetLine(ctx.voiceProfile);
    if (budget) parts.push(budget);
  }
  if (ctx.editPairs && ctx.editPairs.length)
    parts.push(
      'The account owner rewrote our past drafts like this (left = what we wrote, right = what they actually posted). Write more like the RIGHT column:\n' +
        ctx.editPairs.map((p, i) => `${i + 1}. OURS: ${p.draft.replace(/\s+/g, ' ').slice(0, 220)}\n   THEIRS: ${p.final.replace(/\s+/g, ' ').slice(0, 220)}`).join('\n'),
    );
  const ex = examplesBlock(ctx.examples, ctx.examplesBySub, ctx.examplesAnySub);
  if (ex) parts.push(ex);
  if (ctx.avoidTells && ctx.avoidTells.length) parts.push(`This draft was flagged for these AI tells — rewrite to eliminate them while keeping the substance: ${ctx.avoidTells.join(', ')}.`);
  return parts;
}

/** Real replies this account posted, as writing samples. ONE renderer, shared by every
 *  path — it used to be inlined in buildPrompt only, so refineDraft (which grounds via
 *  groundingBlocks) received examples and silently dropped them, and analyzeReddit had
 *  its own copy that told the model the opposite thing ("match their voice").
 *
 *  Deliberately NOT "replies that landed well": nothing here is score-ranked any more
 *  (see tracking.recentExamples). They're evidence of register and length, and they lose
 *  to the learned voice profile, which is read from the account's whole history.
 *
 *  The heading claims an origin, so it must have it: `bySub` groups are rendered under
 *  the sub they were posted in (the server passes crossSub:false for exactly this), a
 *  flat list says "in this community" only when it wasn't pulled from anywhere else. */
function examplesBlock(examples?: string[], bySub?: Record<string, string[]>, anySub = false): string {
  const one = (e: string) => e.replace(/\s+/g, ' ').slice(0, 600);
  const groups = Object.entries(bySub ?? {}).filter(([, ex]) => ex && ex.length);
  if (groups.length)
    return (
      'Replies this account actually posted, grouped by subreddit — real samples of its register and length in each. Use them for calibration only: do NOT copy them, do not reuse their angle, and do not let them override the voice guidance above.\n' +
      groups.map(([s, ex]) => `r/${s}:\n${ex.map((e, i) => `  ${i + 1}. ${one(e)}`).join('\n')}`).join('\n')
    );
  if (!examples || !examples.length) return '';
  return (
    `Replies this account actually posted${anySub ? ' (across subreddits)' : ' in this community'} — real samples of its register, length and how it engages. Use them for calibration only: do NOT copy them, do not reuse their angle, and do not let them override the voice guidance above.\n` +
    examples.map((e, i) => `${i + 1}. ${one(e)}`).join('\n')
  );
}

// Exported for tests. MOCK_CLAUDE returns canned text before a prompt is ever built, so
// this is the only seam where a test can assert that what a CALLER supplies actually
// lands in the prompt — the bug class that has shipped here twice.
export function buildPrompt(persona: string, threadText: string, ctx: DraftContext = {}): string {
  const parts = [SYSTEM];
  if (persona.trim()) parts.push(`Account voice / persona:\n${persona.trim()}`);
  if (ctx.rules && ctx.rules.trim()) parts.push(`Community rules — your reply MUST NOT violate these:\n${ctx.rules.trim()}`);
  const kb = knowledgeBlock(ctx.knowledge);
  if (kb) parts.push(kb);
  parts.push(...groundingBlocks({ ...ctx, hasPersona: !!persona.trim() })); // renders ctx.examples too
  // A real chain REPLACES the freeform blob (it says everything the blob did, plus who
  // wrote what). No chain ⇒ byte-identical to before, so callers migrate one at a time.
  const chain = ctx.chain && ctx.chain.length ? renderChain(ctx.chain, ctx.selfName) : '';
  parts.push(chain || `Thread the human is about to reply to (most recent last):\n"""\n${threadText.trim()}\n"""`);
  // What the thread's top comments already cover — the chain shows the path to the
  // target, not the siblings that took the obvious answer.
  const said = alreadySaidBlock(ctx.topComments, { hasSummary: true });
  if (said) parts.push(said);
  // Everything else this account has ALREADY said in the SAME thread, off the ancestor path
  // the chain walks. The chain covers the comment you're replying to; this covers the ones
  // you left elsewhere — a contradiction with a sibling comment reads just as badly. Kept
  // independent of the chain: it still surfaces your prior words even when the chain failed.
  const ts = threadSelfBlock(ctx.threadSelf);
  if (ts) parts.push(ts);
  parts.push('Respond with the JSON object only.');
  return parts.join('\n\n');
}

/** Pull the first balanced top-level JSON object out of arbitrary text. */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// A transient CLI failure (non-zero exit, dropped pipe) — worth one retry.
// Distinct from ENOENT (won't fix) and schema/parse errors (deterministic).
// Exported so a test can drive withModelFallback's policy without spawning the CLI.
export class TransientClaudeError extends Error {}

// The model we fall back to when a pinned model is gone or unavailable. An ALIAS,
// not a versioned id, so it always resolves to the CURRENT Opus and never itself
// goes stale — the whole point is surviving model churn (a saved model getting
// retired out from under the setting must never hard-fail drafting). Fed to the
// CLI's own --fallback-model AND to withModelFallback's app-level retry.
const FALLBACK_MODEL = 'opus';

// Fully kill the CLI *process tree* on timeout. `child.kill()` only signals the
// Windows cmd/npm shim, orphaning the real `claude` process (which keeps burning
// quota); taskkill /T reaps the whole tree.
function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    } else {
      // The child isn't detached, so it's not a process-group leader — killing the
      // group (-pid) would ESRCH. Fall back to the single child pid.
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        process.kill(pid, 'SIGKILL');
      }
    }
  } catch {
    /* already gone */
  }
}

function attemptClaude(prompt: string, model: string): Promise<{ text: string; usage: CallUsage | null }> {
  // Only safe, controlled flags go in argv — the thread text goes via stdin, so
  // arbitrary user content never touches a shell. On Windows a shell is needed so
  // PATHEXT resolves the npm shim (claude.cmd / claude.ps1); there we pass the
  // command as a single string (every token here is a fixed flag or a validated
  // model, and the bin is quoted) to avoid DEP0190. POSIX uses no shell + argv.
  const args = ['-p', '--output-format', 'json'];
  // `model` is validated to a bounded token by settings before reaching here.
  if (model && settings.isValidModel(model)) {
    args.push('--model', model);
    // First line of defense against model churn: if the pinned model is retired or
    // overloaded, let the CLI itself fall back to the current Opus rather than error.
    // No-op when the pinned model is fine. (runClaude layers an app-level fallback on
    // top, for the case the CLI rejects the model before it consults this.)
    if (model !== FALLBACK_MODEL) args.push('--fallback-model', FALLBACK_MODEL);
  }
  args.push('--exclude-dynamic-system-prompt-sections');
  const win = process.platform === 'win32';
  const quote = (s: string) => (/[\s"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
  return new Promise((resolve, reject) => {
    const child = win
      ? spawn([quote(config.claude.bin), ...args].join(' '), { shell: true, windowsHide: true, cwd: tmpdir() })
      : spawn(config.claude.bin, args, {
          windowsHide: true,
          // Neutral cwd: don't auto-load this project's CLAUDE.md (adds tokens +
          // latency to every draft). Auth comes from ~/.claude regardless of cwd.
          cwd: tmpdir(),
        });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      killTree(child.pid);
      // Do NOT mark timeouts transient: a retry would just time out again.
      reject(new Error('Claude Code timed out. Increase CLAUDE_TIMEOUT_MS if drafts are slow.'));
    }, config.claude.timeoutMs);

    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        reject(new Error(`Could not run "${config.claude.bin}". Is Claude Code installed and on PATH? Set CLAUDE_BIN to its full path otherwise.`));
      } else {
        reject(new TransientClaudeError(e.message));
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && !out.trim()) {
        reject(new TransientClaudeError(`Claude Code exited with code ${code}. ${err.slice(0, 400)}`));
        return;
      }
      // `--output-format json` wraps the reply: { type:"result", result:"...", usage:{…},
      // total_cost_usd:… }. We pull the text AND the per-call usage (tokens + notional
      // cost) so the account meter can sum real usage, not a call tally.
      let resultText = out;
      let usage: CallUsage | null = null;
      try {
        const env = JSON.parse(out) as {
          result?: unknown;
          usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
          total_cost_usd?: number;
        };
        if (typeof env.result === 'string') resultText = env.result;
        if (env.usage || typeof env.total_cost_usd === 'number') {
          const u = env.usage || {};
          usage = {
            inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
            outputTokens: u.output_tokens || 0,
            costUsd: env.total_cost_usd || 0,
          };
        }
      } catch {
        /* not the envelope — treat stdout as the raw result, no usage to record */
      }
      resolve({ text: resultText, usage });
    });

    child.stdin.on('error', () => {
      /* ignore EPIPE if the child exits before we finish writing */
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}

/** Run `attempt(model)` with the transient-retry policy, and — if a specific model was
 *  pinned and it STILL fails retryably — one final attempt on `fallbackModel`. This is
 *  the guarantee that a retired/nonexistent pinned model can never hard-fail drafting:
 *  even if the CLI's own --fallback-model doesn't catch it, we retry on the current Opus.
 *  Non-transient errors (a timeout, or "Claude Code isn't installed") are NOT retried on
 *  the fallback — a different model wouldn't fix them, and we mustn't mask them. Exported
 *  (with an injectable `attempt` + `backoffMs`) so a test drives the policy CLI-free. */
export async function withModelFallback<T>(
  primaryModel: string,
  fallbackModel: string,
  attempt: (model: string) => Promise<T>,
  backoffMs = 800,
): Promise<T> {
  let err: unknown;
  try {
    return await attempt(primaryModel);
  } catch (e) {
    err = e;
  }
  // One short same-model retry — but only for a transient failure (a dropped pipe / blip).
  if (err instanceof TransientClaudeError) {
    await new Promise((r) => setTimeout(r, backoffMs));
    try {
      return await attempt(primaryModel);
    } catch (e) {
      err = e;
    }
  }
  // Last resort: a SINGLE shot on the fallback model. No same-model retry here — the
  // fallback IS the rescue, and a second attempt on it during a genuine outage just
  // doubles the wasted subscription quota. Only when a distinct model was pinned and the
  // failure was retryable (a non-transient error like "not installed" wouldn't be fixed
  // by a different model, so we never mask it).
  if (primaryModel && fallbackModel && primaryModel !== fallbackModel && err instanceof TransientClaudeError) {
    return attempt(fallbackModel);
  }
  throw err;
}

async function runClaude(prompt: string, opts: { model?: string; usageTag?: string } = {}): Promise<string> {
  // MOCK_CLAUDE returns canned text, so the assembled prompt is otherwise invisible.
  // DEBUG_PROMPT=1 prints exactly what the CLI would receive — the only way to confirm
  // the thread context actually reached it.
  if (process.env.DEBUG_PROMPT) console.error('\n===== PROMPT =====\n' + prompt + '\n==================\n');
  const model = opts.model ?? settings.getModel();
  // usageTag = the account this call is for, so the per-account meter can attribute the
  // tokens/cost the CLI reports. Concurrency-safe: each call records its OWN parsed usage
  // rather than reading a shared "last call". A fallback attempt records its own usage too.
  const attempt = async (m: string) => {
    const r = await attemptClaude(prompt, m);
    if (opts.usageTag && r.usage) usage.record(opts.usageTag, r.usage);
    return r.text;
  };
  return withModelFallback(model, FALLBACK_MODEL, attempt);
}

export async function draftReplies(persona: string, threadText: string, ctx: DraftContext = {}): Promise<DraftResult> {
  if (config.claude.mock) {
    return {
      summary: '[MOCK] The thread asks a question the account can answer directly.',
      draft: '[MOCK] Short answer: yes. Details in the docs.',
    };
  }

  const raw = await runClaude(buildPrompt(persona, threadText, ctx), { usageTag: ctx.usageTag });
  const json = extractJsonObject(raw);
  if (!json) {
    throw new Error('Claude Code did not return JSON. Raw output: ' + raw.slice(0, 400));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error('Claude Code returned malformed JSON: ' + json.slice(0, 400));
  }
  const result = DraftSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error('Draft did not match the expected shape: ' + result.error.message);
  }
  return { ...result.data, draft: deTell(result.data.draft) }; // strip mechanical tells at the source
}

// Revise ONE existing draft per a freeform instruction (e.g. "shorter", "less
// formal", or "remove these AI tells: em dash, rule-of-three") — one cheap call
// returning one draft, for the in-UI refine / clean-up loop.
const RefineSchema = z.object({ draft: z.string().min(1) });

// Exported for tests, same reason as buildPrompt: the refine path grounds through the
// shared blocks, and the only proof a block reaches it is the assembled string.
export function buildRefinePrompt(persona: string, context: string, draft: string, instruction: string, ctx: DraftContext = {}): string {
  const parts = ['You revise a single draft Reddit reply per an instruction. Return ONLY a JSON object matching {"draft": string} — no prose, no markdown fences.', AUTHENTIC];
  if (persona.trim()) parts.push(`Account voice / persona:\n${persona.trim()}`);
  if (ctx.rules && ctx.rules.trim()) parts.push(`Community rules — your reply MUST NOT violate these:\n${ctx.rules.trim()}`);
  parts.push(...groundingBlocks({ ...ctx, hasPersona: !!persona.trim() }));
  const kb = knowledgeBlock(ctx.knowledge);
  if (kb) parts.push(kb);
  // Same rule as buildPrompt: a real chain REPLACES the freeform context. A rewrite
  // that can't see the conversation (or that the account wrote the post) drifts out of
  // character exactly like a fresh draft does.
  const chain = ctx.chain && ctx.chain.length ? renderChain(ctx.chain, ctx.selfName) : '';
  parts.push(chain || `Context of what you're replying to:\n${context.trim()}`);
  const said = alreadySaidBlock(ctx.topComments, { hasSummary: false }); // a rewrite must not drift onto a taken point either
  if (said) parts.push(said);
  const ts = threadSelfBlock(ctx.threadSelf); // same guard as buildPrompt — a rewrite must not contradict it either
  if (ts) parts.push(ts);
  parts.push(`Current draft:\n"""\n${draft.trim()}\n"""`);
  parts.push(`Revise it as follows: ${instruction.trim()}. Keep it natural, specific, and in the account's voice. Respond with {"draft": "..."} only.`);
  return parts.join('\n\n');
}

export async function refineDraft(persona: string, context: string, draft: string, instruction: string, ctx: DraftContext = {}): Promise<string> {
  if (config.claude.mock) return `[MOCK refined — ${instruction}] ${draft}`;
  const raw = await runClaude(buildRefinePrompt(persona, context, draft, instruction, ctx), { usageTag: ctx.usageTag });
  const json = extractJsonObject(raw);
  if (!json) throw new Error('Claude Code did not return JSON. Raw: ' + raw.slice(0, 300));
  const parsed = RefineSchema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new Error('Refined draft did not match the expected shape: ' + parsed.error.message);
  return deTell(parsed.data.draft); // so Clean up can't leave an em dash behind
}

// --- Angle check: has the draft's point already been made in the thread NOW? ------
// For saved Inbox opportunities: read each thread's CURRENT top comments and judge whether
// the draft's core POINT has already been made, so the user doesn't post a redundant late
// duplicate that gets ignored or downvoted. BATCHED — one call judges many items — so the
// ~40s overhead is paid once, not per item.
export interface AngleItem {
  subreddit: string;
  title: string;
  draft: string;
  comments: { author: string; text: string }[];
}
export type AngleVerdict = 'taken' | 'partial' | 'open';
export interface AngleResult {
  i: number;
  verdict: AngleVerdict;
  why: string;
}
const AngleSchema = z.object({
  verdicts: z.array(z.object({ i: z.number().int(), verdict: z.enum(['taken', 'partial', 'open']), why: z.string() })).min(1),
});

// Exported so a test can assert each item's draft + comments actually reach the prompt — the
// "a field nothing supplies" bug class that has shipped here twice (see CLAUDE.md).
export function buildAnglePrompt(items: AngleItem[]): string {
  const parts = [
    "You are reviewing saved Reddit reply drafts against each thread's CURRENT top comments, to decide whether the draft's core POINT has already been made — so the user does not post a redundant late duplicate that gets ignored or downvoted.",
    '',
    'For each numbered item, judge the DRAFT REPLY against the comments:',
    '- "taken": someone has already made essentially the draft\'s core point — posting it would add nothing.',
    '- "partial": the point is touched on but not fully made — some room remains, but it is no longer fresh ground.',
    '- "open": the draft\'s point has NOT been made — it still adds something. A thread with no comments yet is "open".',
    'Judge the POINT/angle, not the wording.',
    '',
  ];
  items.forEach((it, idx) => {
    parts.push(`### Item ${idx + 1} — r/${it.subreddit || '?'}: ${(it.title || '').slice(0, 200)}`);
    parts.push(`DRAFT REPLY:\n"""\n${(it.draft || '').trim().slice(0, 1200)}\n"""`);
    const cmts =
      it.comments && it.comments.length
        ? it.comments
            .slice(0, 10)
            .map((c) => `- u/${c.author || '?'}: ${(c.text || '').replace(/\s+/g, ' ').trim().slice(0, 300)}`)
            .join('\n')
        : '(no comments yet)';
    parts.push(`CURRENT TOP COMMENTS:\n${cmts}`);
    parts.push('');
  });
  parts.push('Respond with ONLY this JSON object — one entry per item, keyed by the item numbers above, nothing else:');
  parts.push('{"verdicts":[{"i":1,"verdict":"taken|partial|open","why":"one short clause"}]}');
  return parts.join('\n');
}

/** A batched angle-check reply is trustworthy for a DESTRUCTIVE action (removing an item)
 *  only if its verdicts form a clean 1..n permutation — same count, every index in range,
 *  no duplicates. Batched numbered-list judging is exactly where a model drops or renumbers
 *  an item, and a drifted-but-in-range index would expire the WRONG opportunity. Non-
 *  destructive badges don't need this. */
export function verdictsAligned(verdicts: { i: number }[], n: number): boolean {
  if (verdicts.length !== n) return false;
  const seen = new Set<number>();
  for (const v of verdicts) {
    if (!Number.isInteger(v.i) || v.i < 1 || v.i > n || seen.has(v.i)) return false;
    seen.add(v.i);
  }
  return true;
}

/** Pure parse of the model's angle-check reply, factored out so a test exercises the real
 *  parse with a known response — MOCK_CLAUDE would otherwise hide it. */
export function parseAngleVerdicts(raw: string): AngleResult[] {
  const json = extractJsonObject(raw);
  if (!json) throw new Error('Claude Code did not return JSON. Raw: ' + raw.slice(0, 300));
  const parsed = AngleSchema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new Error('Angle check did not match the expected shape: ' + parsed.error.message);
  return parsed.data.verdicts;
}

export async function checkAngles(items: AngleItem[], opts: { usageTag?: string } = {}): Promise<AngleResult[]> {
  if (!items.length) return [];
  if (config.claude.mock) {
    // Canned: everything "open" (removes nothing), enough to exercise the route wiring
    // without a real ~40s call. The real parse is covered by parseAngleVerdicts' test.
    return items.map((_, idx) => ({ i: idx + 1, verdict: 'open' as AngleVerdict, why: '[mock] open' }));
  }
  // Discrimination task (has the point been made?), like analyzeReddit → the cheaper ranking model.
  const raw = await runClaude(buildAnglePrompt(items), { model: settings.getRankingModel(), usageTag: opts.usageTag });
  return parseAngleVerdicts(raw);
}

// --- Reddit radar: pick the posts/comments worth replying to, and draft each -
const RadarSchema = z.object({
  picks: z.array(
    z.object({
      index: z.number().int(),
      commentRef: z.string().nullable().optional(),
      reason: z.string(),
      draft: z.string().min(1),
    }),
  ),
});
export type RadarAnalysis = z.infer<typeof RadarSchema>;

export interface RadarCandidate {
  index: number;
  subreddit: string;
  title: string;
  excerpt: string;
  score: number;
  comments: number;
  ageHours: number;
  replyWindow?: number; // 0..1 — how open the "your reply gets seen" window is
  question?: boolean;
  rising?: boolean;
  // rank = 1-based position under sort=best (what readers actually see first); replies = the
  // comment's REAL direct-reply count (loaded t1 children only); under = everything beneath
  // it including collapsed "load more" stubs, when that is larger. The "8 direct replies"
  // rule reads `replies` — a deep subtree must not masquerade as a crowded first level.
  topComments?: { ref: string; author: string; text: string; score?: number; ageHours?: number; replies?: number; under?: number; rank?: number }[];
}

export interface RadarOptions {
  rules?: Record<string, string>; // subreddit -> rules text
  examples?: string[]; // past replies, global fallback (few-shot, cross-sub)
  examplesBySub?: Record<string, string[]>; // per-subreddit samples (preferred)
  voiceProfile?: string; // observed per-subreddit house style
  knowledge?: string; // knowledge-base material to ground the drafts
  selfFacts?: string; // APPROVED learned facts — Radar drafts too, so it needs these
  selfVoice?: string; // APPROVED learned voice
  editPairs?: { draft: string; final: string }[]; // how the user rewrote past drafts — Radar drafts too, so it gets the best signal we have
  usageTag?: string; // account id, for the usage meter
  topK?: number;
}

// The comment-target rule used to say "prefer a young comment with few replies over the
// highest-karma one". That is backwards for visibility: Reddit shows the #1-2 comments
// to everyone and collapses the rest behind "load more", so a reply under the top
// comment is the second-best slot in the whole thread, while a reply under a young
// low-ranked comment is invisible no matter how fresh it is. The "8 direct replies" cut
// is where a top comment's own subtree starts collapsing too.
const SYSTEM_RADAR = [
  'You help a human decide which Reddit posts (or specific comments within them) are worth replying to, and draft replies.',
  'You are read-only assistance: the human copies your draft and decides whether to post it themselves. You never post.',
  "Judge honestly: pick threads where a reply from THIS account adds real value AND is likely to be SEEN — young, rising, an answerable question, and NOT already saturated with comments (a top-level reply in a huge thread is invisible). A higher replyWindow means the reply is more likely to be seen. In a crowded thread (comments well above the sub's typical count), target the #1 or #2 comment unless it already has 8 or more direct replies — a reply under the top comment is the second-best slot in the thread. In a young thread reply to the post. A low-ranked comment in a crowded thread is invisible regardless of its age. Restraint is a valid choice: it is correct to return FEWER picks than asked, or none, rather than manufacture filler for a thread where you add nothing. Respect each subreddit's rules. Do NOT claim a post will go viral.",
  'Across the picks, no two drafts may share the same opening move or sentence rhythm.',
  AUTHENTIC,
].join(' ');

// Exported for tests: Radar is the path that drafted with its OWN copy of the grounding
// blocks, so a field the server supplied could reach buildPrompt and silently not exist
// here. Everything grounds through groundingBlocks now, and this is where a test proves
// a supplied signal (editPairs, selfFacts, a comment's rank) actually lands in the string.
export function buildRadarPrompt(persona: string, candidates: RadarCandidate[], opts: RadarOptions = {}): string {
  const topK = opts.topK ?? 6;
  const rulesBlock =
    opts.rules && Object.keys(opts.rules).length
      ? 'Subreddit rules — drafts must respect these:\n' +
        Object.entries(opts.rules)
          .filter(([, v]) => v && v.trim())
          .map(([s, v]) => `r/${s}:\n${v.trim()}`)
          .join('\n')
      : '';
  const list = candidates
    .map((c) => {
      const flags = [c.rising ? 'RISING' : '', c.question ? 'question' : '', typeof c.replyWindow === 'number' ? `reply-window ${c.replyWindow}` : '']
        .filter(Boolean)
        .join(' · ');
      // The listed comments are BOTH the reply targets and the already-said set — one
      // block, so the model can't pick a target while ignoring what it says. Same 1500-char
      // budget as renderChain gives a reply target: a 300-char stub of the top comment is
      // not enough to know what point it made.
      const cmts = (c.topComments ?? []).length
        ? '\nReply targets AND what has already been said — do not restate these (to reply to one, give its commentRef):\n' +
          c.topComments!
            .map((t) => {
              const meta = [
                typeof t.rank === 'number' ? `#${t.rank}` : '',
                typeof t.score === 'number' ? `${t.score} pts` : '',
                typeof t.ageHours === 'number' ? `${t.ageHours}h` : '',
                typeof t.replies === 'number' ? `${t.replies} direct replies` : '',
                typeof t.under === 'number' && t.under > (t.replies ?? 0) ? `${t.under} comments under it` : '',
              ]
                .filter(Boolean)
                .join(', ');
              return `  [${t.ref} by u/${deforge(t.author)}${meta ? ' · ' + meta : ''}] ${cut(t.text.replace(/\s+/g, ' '), 1500)}`;
            })
            .join('\n')
        : '';
      return `#${c.index} · r/${c.subreddit} · ${c.score} pts · ${c.comments} comments · ${c.ageHours}h old${flags ? ' · ' + flags : ''}\nTitle: ${c.title}${c.excerpt ? `\nBody: ${c.excerpt}` : ''}${cmts}`;
    })
    .join('\n\n');
  return [
    SYSTEM_RADAR,
    persona.trim() ? `Account voice / persona:\n${persona.trim()}` : '',
    rulesBlock,
    knowledgeBlock(opts.knowledge),
    // Radar drafts replies, not just picks them — so it grounds exactly like buildPrompt
    // does. Per-sub examples are rendered under the sub they came from; the flat global
    // list is the fallback and is labelled as cross-sub, because it is.
    ...groundingBlocks({ ...opts, examplesAnySub: true, hasPersona: !!persona.trim() }),
    `Candidate posts (pre-ranked by momentum; RISING = accelerating, higher reply-window = more likely to be seen):\n${list}`,
    `Choose up to ${topK} of the best opportunities — fewer (or none) is correct if the rest add no real value. Favor young / rising / answerable / not-saturated threads. For each, reply to the POST (commentRef null) OR to one of its listed comments (set commentRef to that comment's t1_ id). Give a short reason (say WHY it adds value AND why it's likely to be seen) and a ready-to-send draft that follows the persona, rules, and the authenticity guidance. Return ONLY this JSON: {"picks":[{"index":<candidate number>,"commentRef":<t1_ id or null>,"reason":"...","draft":"..."}]}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function analyzeReddit(persona: string, candidates: RadarCandidate[], opts: RadarOptions = {}): Promise<RadarAnalysis> {
  const topK = opts.topK ?? 6;
  if (!candidates.length) return { picks: [] };
  if (config.claude.mock) {
    return {
      picks: candidates.slice(0, Math.min(topK, candidates.length)).map((c) => ({
        index: c.index,
        commentRef: null,
        reason: `[MOCK] Active thread in r/${c.subreddit}; a helpful reply would be seen.`,
        draft: `[MOCK] Draft reply for "${c.title.slice(0, 40)}"…`,
      })),
    };
  }
  // Selection is a discrimination task a cheaper model handles well — reserve the
  // full draft model for on-demand/final drafts. Falls back to the draft model.
  const raw = await runClaude(buildRadarPrompt(persona, candidates, opts), { model: settings.getRankingModel(), usageTag: opts.usageTag });
  const json = extractJsonObject(raw);
  if (!json) throw new Error('Claude Code did not return JSON. Raw: ' + raw.slice(0, 300));
  const parsed = RadarSchema.safeParse(JSON.parse(json));
  if (!parsed.success) throw new Error('Radar analysis did not match the expected shape: ' + parsed.error.message);
  return { picks: parsed.data.picks.map((p) => ({ ...p, draft: deTell(p.draft) })) }; // strip mechanical tells

}

// --- Reword top posts: turn a subreddit's PROVEN top posts into fresh reposts --
const SYSTEM_REWORD = [
  'You help a human REWORD proven, high-performing Reddit posts into FRESH, original posts they can post as their own — the idea being that an old post that did well is likely to do well again.',
  'You are one step in a human-in-the-loop tool: the person reviews, edits, and posts it manually. You never post.',
  'For EACH source post: keep the core idea, question, or hook that made it resonate, but produce a GENUINELY new post — change the HOOK and the structure, not just swap synonyms. It must be genuinely original writing, not a copy or a light paraphrase. Remove or update any dated references (years, "recently", event or version names) so it reads current.',
  'The TITLE does most of the work on Reddit: give 2-3 DIFFERENT title options per source — e.g. a curiosity-gap version, a plain/direct version, and a specific-number-or-detail version — each strong enough to earn the click on its own. Order them best-first.',
  'The first line of the body must hook the reader rather than open with a meta line ("I saw a great post…"). If the new post leans on a specific person’s work or story, the human should credit it.',
  'If a source is a link/image/video/gallery post, you cannot reword the media — write an ORIGINAL self-text post inspired by the topic instead, or leave the body empty if there is nothing worth saying.',
  'Across the batch, no two posts may share the same opening move or sentence rhythm.',
  'Return ONLY a JSON object, no prose, no markdown fences, matching exactly:',
  '{"summary": string, "posts": [{"titles": [string], "text": string}]}',
  'Output ONE entry per source, in the SAME order; "titles" holds 2-3 options; "text" is the body (may be empty for a title-only post). No hashtags unless the source used them. No "as an AI" language.',
  AUTHENTIC_CORE,
].join(' ');

const RewordSchema = z.object({
  summary: z.string(),
  posts: z.array(z.object({ titles: z.array(z.string().min(1)).min(1).max(4), text: z.string() })).min(1),
});

export interface RewordedPost {
  sourceIndex: number; // index into the sources array, for pairing back
  titles: string[]; // 1-3 title options, best first
  text: string;
  titleSim: number; // lexical similarity of the best title to the source title (0..1)
  bodySim: number; // lexical similarity of the body to the source body (0..1)
}
export interface RewordResult {
  summary: string;
  posts: RewordedPost[];
}

export interface RewordSource {
  title: string;
  text?: string;
  subreddit?: string; // source subreddit
  targetSub?: string; // where the user intends to post it (cross-sub reposting)
  score?: number;
  type?: string; // text | link | image | gallery | video
  comments?: string[]; // top comments — WHY the post resonated
}
export interface RewordContext {
  knowledge?: string;
  guidance?: string;
  rules?: string; // source/target subreddit formatting rules (NOT AI policy)
  voiceProfile?: string; // observed house style of the target subreddit
  editPairs?: { draft: string; final: string }[];
  selfFacts?: string; // APPROVED learned facts
  selfVoice?: string; // APPROVED learned voice
  usageTag?: string; // account id, for the usage meter
}

// Lexical similarity of a rewrite to its source (char-bigram Dice on normalized
// text). A lexical floor only — it can't see semantic copying — but it reliably
// catches lazy synonym-swaps.
function simTo(rewrite: string, source: string): number {
  const a = normalize(rewrite || '');
  const b = normalize(source || '');
  if (!a || !b) return 0;
  return Math.round(similarity(a, b) * 100) / 100;
}

// Pair Claude's output back to the sources (same order) and score each rewrite's
// similarity to its source, so the UI can flag lazy paraphrases.
function scoreReworded(parsed: z.infer<typeof RewordSchema>, sources: RewordSource[]): RewordedPost[] {
  return sources.map((s, i) => {
    const p = parsed.posts[i] ?? { titles: [s.title], text: s.text ?? '' };
    const titles = (p.titles.length ? p.titles : [s.title]).map(deTell); // strip mechanical tells from titles + body
    const text = deTell(p.text ?? '');
    const bestTitleSim = Math.min(...titles.map((t) => simTo(t, s.title)));
    return { sourceIndex: i, titles, text, titleSim: bestTitleSim, bodySim: simTo(text, s.text ?? '') };
  });
}

const REWORD_SIM_CEILING = 0.55; // above this a body reads as a paraphrase, not a rewrite

export async function rewordPosts(persona: string, sources: RewordSource[], ctx: RewordContext = {}): Promise<RewordResult> {
  const list = sources.filter((s) => (s.title || '').trim());
  if (config.claude.mock) {
    return {
      summary: `[MOCK] Reworded ${list.length} proven post(s) into fresh reposts.`,
      posts: (list.length ? list : [{ title: 'example', text: '' }]).slice(0, 6).map((s, i) => ({
        sourceIndex: i,
        titles: ['[MOCK A] ' + (s.title || 'example').slice(0, 50), '[MOCK B] a plainer angle', '[MOCK C] the specific-number angle'],
        text: s.text ? '[MOCK] a substantially reworded body of the proven post.' : '',
        titleSim: 0.1,
        bodySim: s.text ? 0.2 : 0,
      })),
    };
  }
  if (!list.length) throw new Error('No top posts to reword — connect the account and Find top posts first.');

  const buildPrompt = (diverge: boolean): string => {
    const parts = [SYSTEM_REWORD];
    if (persona.trim()) parts.push(`Account voice / persona:\n${persona.trim()}`);
    if (ctx.rules && ctx.rules.trim()) parts.push(`Formatting/content rules for the target subreddit — respect these:\n${ctx.rules.trim()}`);
    const kb = knowledgeBlock(ctx.knowledge);
    if (kb) parts.push(kb);
    // An original post is this account speaking unprompted — the place its own voice
    // and facts matter MOST, not least. (This list used to omit both.) post:true — the
    // house-style line is measured from COMMENTS, and a post held to a comment's length
    // budget is a stub.
    parts.push(...groundingBlocks({ voiceProfile: ctx.voiceProfile, editPairs: ctx.editPairs, selfFacts: ctx.selfFacts, selfVoice: ctx.selfVoice, hasPersona: !!persona.trim(), post: true }));
    if (ctx.guidance && ctx.guidance.trim()) parts.push(`Extra guidance from the account owner:\n${ctx.guidance.trim()}`);
    parts.push(
      'Proven top posts to reword (each becomes exactly ONE fresh entry, same order):\n' +
        list
          .map((s, i) => {
            const head = `${i + 1}. [r/${s.subreddit ?? '?'}${s.targetSub && s.targetSub !== s.subreddit ? ` → posting to r/${s.targetSub}` : ''}${s.score != null ? ' · ' + s.score + ' pts' : ''}${s.type && s.type !== 'text' ? ' · ' + s.type + ' post' : ''}]`;
            const body = s.text && s.text.trim() ? `\nBody: ${s.text.replace(/\s+/g, ' ').slice(0, 4000)}` : s.type && s.type !== 'text' ? ` (${s.type} post — no body text; write an original self-text post on the topic)` : ' (no body)';
            const why = s.comments && s.comments.length ? `\nWhy it resonated (top comments): ${s.comments.map((c) => c.replace(/\s+/g, ' ').slice(0, 200)).join(' | ').slice(0, 600)}` : '';
            return `${head}\nTitle: ${s.title}${body}${why}`;
          })
          .join('\n\n'),
    );
    if (diverge) parts.push('IMPORTANT: your last attempt stayed too close to the wording of one or more sources. Rewrite from a DIFFERENT angle entirely — new hook, new structure, new opening — so no rewrite could be mistaken for a paraphrase of its source.');
    parts.push('Respond with the JSON object only.');
    return parts.join('\n\n');
  };

  const runOnce = async (diverge: boolean): Promise<z.infer<typeof RewordSchema>> => {
    const raw = await runClaude(buildPrompt(diverge), { usageTag: ctx.usageTag });
    const json = extractJsonObject(raw);
    if (!json) throw new Error('Claude Code did not return JSON. Raw output: ' + raw.slice(0, 400));
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      throw new Error('Claude Code returned malformed JSON: ' + json.slice(0, 400));
    }
    const result = RewordSchema.safeParse(parsed);
    if (!result.success) throw new Error('Reworded posts did not match the expected shape: ' + result.error.message);
    return result.data;
  };

  const first = await runOnce(false);
  let scored = scoreReworded(first, list);
  // Bounded (single) auto-regenerate if any body came back as a lazy paraphrase.
  // Keep, per source, whichever attempt diverged more so a retry can never regress.
  if (scored.some((p) => list[p.sourceIndex]?.text?.trim() && p.bodySim > REWORD_SIM_CEILING)) {
    try {
      const retry = scoreReworded(await runOnce(true), list);
      scored = scored.map((p) => {
        const r = retry[p.sourceIndex];
        return r && r.bodySim < p.bodySim ? r : p;
      });
    } catch {
      /* keep the first attempt if the retry fails */
    }
  }
  return { summary: first.summary, posts: scored };
}
