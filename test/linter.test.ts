import './env.setup.js'; // MUST be first — sets DB_PATH/MOCK before modules evaluate
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lint, deTell, TELL_RULES } from '../src/linter.js';

// A hit is "<label>" or "<label> ×N"; callers match on the label prefix.
const has = (hits: string[], label: string) => hits.some((h) => h === label || h.startsWith(label + ' ×'));

test('linter: canned closers are flagged, a reply that just stops is not', () => {
  for (const s of [
    'Swap the thermal paste first. Good luck with it.',
    'Try the 2.1 firmware and let me know how it goes.',
    "Two weeks of consistency and you've got this.",
    'The cheap one is fine for your use. Hope that helps.',
  ]) {
    assert.ok(has(lint(s), 'canned closer'), `should flag closer in: ${s}`);
  }
  assert.ok(!has(lint('Swap the thermal paste first, the fan is fine.'), 'canned closer'));
  // Two closers in one reply → the count suffix, same as every other word rule.
  assert.ok(lint('Good luck with it. Let me know how it goes.').includes('canned closer ×2'));
});

test('linter: stock openers are flagged; mid-sentence "honestly" is how people talk', () => {
  for (const s of [
    "As someone who has run this for two years, skip it.",
    "Honestly, the base model is enough.",
    "It depends. Honestly, the base model is enough.",
    "Here's the thing: nobody reads the manual.",
    'Pro tip: clear the cache first.',
    'protip: clear the cache first.',
    'Not gonna lie, the 2019 version was better.',
    'Full disclosure, I work in the industry.',
  ]) {
    assert.ok(has(lint(s), 'stock opener'), `should flag opener in: ${s}`);
  }
  assert.ok(!has(lint('I honestly think the base model is enough.'), 'stock opener'), 'mid-sentence honestly');
  assert.ok(!has(lint('the tip of the pro board is bent'), 'stock opener'));
  // "great question" stays where it was — generic filler — rather than being double-counted.
  const gq = lint('Great question. The base model is enough.');
  assert.ok(has(gq, 'generic filler'));
  assert.ok(!has(gq, 'stock opener'));
});

test('linter: "it\'s not X, it\'s Y" catches the sentence-break and not-because shapes too', () => {
  const label = '"it\'s not X, it\'s Y"';
  for (const s of [
    "It's not just faster, it's cheaper.", // the 2024 shape still matches
    "This isn't about speed. It's about trust.", // period instead of comma
    "It's not about the money — it's about the principle.",
    "I switched not because it was cheap but because it worked.",
    'Not because the old one broke, but because the new one is quieter.',
  ]) {
    assert.ok(has(lint(s), label), `should flag: ${s}`);
  }
  for (const s of [
    "It's not about the money.", // no reveal
    "It's not about the money. I think you should keep it.", // next clause isn't "it's Y"
    'I was late, not because of traffic.', // no "but because"
    "That's not the only reason people leave.",
  ]) {
    assert.ok(!has(lint(s), label), `should NOT flag: ${s}`);
  }
});

test('linter: engagement bait only when the target is a question and the reply ends on one', () => {
  const q = "Depends on the budget. What's your budget?";
  assert.ok(lint(q, { targetIsQuestion: true }).includes('engagement bait'));
  assert.ok(lint('Depends on the budget. What is it?"', { targetIsQuestion: true }).includes('engagement bait'), 'trailing quote after ?');
  assert.ok(!lint(q).includes('engagement bait'), 'no opts → text-only linter');
  assert.ok(!lint(q, { targetIsQuestion: false }).includes('engagement bait'), 'discussion post: a closing question is normal');
  assert.ok(!lint('What is it? Under 500 the base model.', { targetIsQuestion: true }).includes('engagement bait'), 'question mid-reply, statement at the end');
});

test('linter: sandwich = three or more paragraphs of one or two sentences each', () => {
  const sandwich = 'Yeah this is common.\n\nSwap the paste and reseat the cooler. Check the fan curve too.\n\nShould sort it.';
  assert.ok(lint(sandwich).includes('sandwich'));
  const twoParas = 'Yeah this is common.\n\nSwap the paste and reseat the cooler.';
  assert.ok(!lint(twoParas).includes('sandwich'), 'two paragraphs');
  const meaty = 'Yeah this is common.\n\nSwap the paste. Reseat the cooler. Check the fan curve. Then run a stress test.\n\nShould sort it.';
  assert.ok(!lint(meaty).includes('sandwich'), 'one paragraph carries real body');
  assert.ok(!lint('One. Two. Three. Four. Five. Six.').includes('sandwich'), 'single paragraph however many sentences');
});

test('linter: TL;DR on a comment short enough to read in one go', () => {
  const short = 'Bought the cheap one, it lasted six years. tl;dr: buy the cheap one.';
  assert.ok(lint(short).includes('TL;DR on a short comment'));
  assert.ok(lint('TLDR buy the cheap one, mine lasted six years.').includes('TL;DR on a short comment'), 'TLDR variant');
  assert.ok(!lint('Bought the cheap one, it lasted six years.').includes('TL;DR on a short comment'), 'no tl;dr');
  const long = Array.from({ length: 130 }, (_, i) => `word${i}`).join(' ') + ' TL;DR: buy the cheap one.';
  assert.ok(!lint(long).includes('TL;DR on a short comment'), '130+ words earns a summary');
});

test('linter: too long for this sub is relative to the median the caller supplies', () => {
  const text = 'x'.repeat(200);
  assert.ok(lint(text, { medianChars: 100 }).includes('too long for this sub'));
  assert.ok(!lint(text, { medianChars: 200 }).includes('too long for this sub'), '1× the median');
  assert.ok(!lint(text, { medianChars: 134 }).includes('too long for this sub'), 'just under 1.5×');
  assert.ok(lint(text, { medianChars: 133 }).includes('too long for this sub'), 'just over 1.5×');
  assert.ok(!lint(text).includes('too long for this sub'), 'no median → no opinion');
  assert.ok(!lint(text, { medianChars: 0 }).includes('too long for this sub'), 'median 0 = no data, not "everything is too long"');
  assert.ok(!lint(text, { medianChars: NaN }).includes('too long for this sub'));
});

test('linter: the distributional checks survived the table refactor', () => {
  assert.ok(lint('It was fast, cheap, and reliable.').includes('rule-of-three'));
  const even = 'alpha bravo charlie delta echo foxtrot golf hotel. india juliet kilo lima mike november oscar papa. quebec romeo sierra tango uniform victor whiskey xray. yankee zulu one two three four five six.';
  assert.ok(lint(even).includes('even sentence lengths'));
  assert.deepEqual(lint('i replied within an hour and it helped.'), [], 'clean text is still clean');
  assert.ok(has(lint('hope this helps, best of luck'), 'generic filler'), 'the 2024 filler list is intact');
});

test('linter: TELL_RULES is the single source — a JSON round trip rebuilds exactly what lint() reports', () => {
  // Trips EVERY word rule at least once (stock opener twice, to exercise the ×N suffix).
  const fixture = [
    "Honestly, as someone who had to delve into this — it's not just faster, it's cheaper.",
    'Moreover, **rest** matters.',
    '- one',
    '- two',
    '- three',
    'Great question. Good luck with it.',
  ].join('\n');

  // Serializable, and nothing is lost on the wire.
  const wire = JSON.parse(JSON.stringify(TELL_RULES)) as typeof TELL_RULES;
  assert.deepEqual(wire, TELL_RULES);
  assert.ok(TELL_RULES.length >= 9);
  assert.equal(new Set(TELL_RULES.map((r) => r.label)).size, TELL_RULES.length, 'labels are unique');
  for (const r of wire) {
    assert.equal(typeof r.source, 'string');
    assert.equal(typeof r.label, 'string');
    assert.ok(r.flags.includes('g'), `${r.label}: lint() counts with String#match, which needs g`);
    assert.ok(new RegExp(r.source, r.flags).test(fixture), `fixture must trip "${r.label}"`);
  }

  // What the browser will do with the served table, applied to the same fixture...
  const mirror: string[] = [];
  for (const r of wire) {
    const n = (fixture.match(new RegExp(r.source, r.flags)) || []).length;
    if (n) mirror.push(r.label + (n > 1 ? ` ×${n}` : ''));
  }
  // ...is exactly the word-rule prefix of what the server reports. Same table, same order,
  // same counts — a rule added or reworded in one place cannot fail to show up in the other.
  const server = lint(fixture);
  assert.deepEqual(server.slice(0, mirror.length), mirror);
  assert.ok(mirror.includes('stock opener ×2'));
  for (const r of TELL_RULES) assert.ok(has(server, r.label), `lint() reports "${r.label}"`);
});

test('linter: deTell is untouched by the rule table (what it fixes, no rule can flag)', () => {
  const dirty = 'Two weeks — maybe three — and **rest**';
  assert.equal(deTell(dirty), 'Two weeks - maybe three - and rest');
  assert.deepEqual(lint(deTell(dirty)).filter((h) => h.startsWith('em dash') || h === 'bold'), []);
});
