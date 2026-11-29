// AI-tell linter (server side). The deterministic tells that make Reddit replies read
// as canned (and get them downvoted), PLUS the distributional and STRUCTURAL tells that
// a fixed word list misses: rule-of-three rhythm, low sentence-length
// variance, the three-short-paragraphs sandwich, a TL;DR on a five-line comment, a
// question tacked onto an answer, an essay dropped into a one-liner sub. Returns
// short labels; empty array = no obvious tells (NOT "reads human").
//
// The word rules are a table of JSON-serializable RegExp PARTS rather than RegExp
// literals because the zero-build browser UI can't import this module: it used to keep
// a hand-synced mirror of the list in app.js, and the mirror drifted every time a rule
// changed here. The server serves TELL_RULES over the API and lint() compiles its own
// matchers FROM that same table, so there is exactly one list and the two can't disagree.
// Every rule needs the `g` flag — lint() counts matches with String#match.

export const TELL_RULES: { source: string; flags: string; label: string }[] = [
  { source: '—', flags: 'g', label: 'em dash' },
  {
    // The contrast-reveal, in all three shapes the models now write it: the classic
    // "it's not X, it's Y", the sentence-break variant "this isn't about X. It's Y"
    // (the period was the 2024 regex's escape hatch), and "not because X but because Y".
    source:
      "\\b(?:it|this|that)(?:'?s not| is not| isn'?t) (?:just|only|about)\\b[^.?!]*[.,;:!?]?\\s*(?:it|this|that)(?:'?s| is)\\b|\\bnot because\\b[^.?!]*\\bbut because\\b",
    flags: 'gi',
    label: '"it\'s not X, it\'s Y"',
  },
  {
    source: '\\b(delve|tapestry|meticulous|nuanced?|underscore|testament|realm|landscape|beacon|multifaceted|paradigm)\\b',
    flags: 'gi',
    label: 'AI vocab',
  },
  {
    source: '\\b(in conclusion|moreover|furthermore|firstly|secondly|at the end of the day|that said)\\b',
    flags: 'gi',
    label: 'transition scaffolding',
  },
  { source: '\\*\\*[^*]+\\*\\*', flags: 'g', label: 'bold' },
  { source: '^\\s*[-*] .+(\\n\\s*[-*] .+){2,}', flags: 'gm', label: 'bullet list' },
  {
    source:
      '\\b(great question|great point|absolutely!?|i completely agree|happy to help|thanks for sharing|hope this helps|feel free to|best of luck|solid choice|game-?changer)\\b',
    flags: 'gi',
    label: 'generic filler',
  },
  {
    // The sign-off nobody types on Reddit: a real reply just stops. These are the
    // customer-support closers the models reach for to round off a paragraph.
    source: "\\b(good luck with (?:it|that)|let me know how (?:it|that) goes|you'?ve got this|hope (?:that|it) helps)\\b",
    flags: 'gi',
    label: 'canned closer',
  },
  {
    // Manufactured credibility / forced casualness at the top of a reply. "honestly,"
    // only counts at a sentence start — mid-sentence it's how people actually talk.
    source: "(?:^|[.!?]\\s+)honestly,|\\b(as someone who|here'?s the thing|pro[ -]?tips?|not gonna lie|full disclosure)\\b",
    flags: 'gim',
    label: 'stock opener',
  },
];

const WORD_TELLS = TELL_RULES.map((r) => ({ re: new RegExp(r.source, r.flags), label: r.label }));

function sentences(text: string): string[] {
  return text
    .split(/[.!?]+(?:\s|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function paragraphs(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Deterministically remove the MECHANICAL AI tells — pure text transforms that don't change
 *  the argument, applied to every draft the server returns so they're never there in the first
 *  place. The em dash (a literal U+2014) is the one that kept surviving "Clean up": asking the
 *  model to delete a character is only ~90% reliable, and the learned-voice block even tells it
 *  to KEEP em dashes when the account uses them — so a regex is the right tool. The SEMANTIC
 *  tells (stance, filler, AI vocab, rule-of-three, even rhythm) still need a model pass. */
export function deTell(text: string): string {
  return String(text || '')
    .replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2') // number ranges: 8–10 -> 8-10 (tight hyphen)
    .replace(/\s*[–—]\s*/g, ' - ') // em/en dash -> spaced hyphen (how casual typers write it)
    .replace(/\*\*([^*]+)\*\*/g, '$1') // **bold** -> plain (bolding key terms is a tell)
    .replace(/[“”]/g, '"') // curly double quotes -> straight
    .replace(/[‘’]/g, "'") // curly single quotes / apostrophes -> straight
    .replace(/…/g, '...') // ellipsis character -> ...
    .replace(/ {2,}/g, ' '); // collapse any double spaces the substitutions introduced
}

/** Context the shape checks need and the text alone can't supply. Both are optional:
 *  without them lint() is exactly the text-only linter, so every existing caller is unchanged. */
export type LintOpts = {
  /** The post being answered is itself a question. Answering a question with a question
   *  ("what's your budget?") is the engagement-bait shape; on a discussion post a closing
   *  question is a normal thing to do, so this only fires when the caller says so. */
  targetIsQuestion?: boolean;
  /** Median comment length (chars) in the target subreddit, when the caller has one.
   *  Length relative to the LOCAL norm is the single most visible tell — the same 900
   *  characters are a normal r/AskHistorians reply and a wall of text in r/buildapc. */
  medianChars?: number;
};

export function lint(text: string, opts: LintOpts = {}): string[] {
  const t = String(text || '');
  const hits: string[] = [];
  for (const w of WORD_TELLS) {
    const n = (t.match(w.re) || []).length;
    if (n) hits.push(w.label + (n > 1 ? ` ×${n}` : ''));
  }
  // Rule-of-three comma series ("fast, cheap, and reliable").
  if (/\b[\w'-]+, [\w'-]+,? and [\w'-]+\b/.test(t)) hits.push('rule-of-three');
  // Robotically even sentence lengths (a hallmark of generated prose).
  const sents = sentences(t);
  if (sents.length >= 4) {
    const lens = sents.map((s) => s.split(/\s+/).length);
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
    const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length);
    if (mean > 6 && sd / mean < 0.35) hits.push('even sentence lengths');
  }
  // Shape tells: what makes a comment read as machine-written is no longer the vocabulary,
  // it's the silhouette — the model's habit of ending on a question, the tidy
  // intro/body/outro sandwich, summarising a comment that fits on one screen, and
  // writing at its own length instead of the sub's.
  if (opts.targetIsQuestion && /\?["'”’)\]]*\s*$/.test(t)) hits.push('engagement bait');
  const paras = paragraphs(t);
  if (paras.length >= 3 && paras.every((p) => sentences(p).length <= 2)) hits.push('sandwich');
  const words = t.trim().split(/\s+/).filter(Boolean).length;
  if (/\btl;?\s?dr\b/i.test(t) && words < 120) hits.push('TL;DR on a short comment');
  const median = opts.medianChars;
  if (typeof median === 'number' && Number.isFinite(median) && median > 0 && t.length > 1.5 * median) {
    hits.push('too long for this sub');
  }
  return hits;
}
