# OpenPresence

**OpenPresence is a local web app that watches the Reddit communities you care about, ranks posts by real-time momentum, and has Claude draft grounded replies for you to review.**
It is built for people who participate in online communities as part of their work (founders, developer advocates, community and support teams) and want help spotting where to contribute, without handing their voice to a bot.
It never posts anything: every draft is reviewed, edited, and copied by a human, who posts it themselves.

[![CI](https://github.com/Wint1997/openpresence/actions/workflows/ci.yml/badge.svg)](https://github.com/Wint1997/openpresence/actions/workflows/ci.yml)
![Node 24](https://img.shields.io/badge/node-24-339933)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

---

## Features

- **Radar (live scan).** Reads your watched subreddits and scores every post on momentum: upvote velocity, comment velocity, age, and how crowded the thread already is. Claude then picks the best opportunities (a post, or a specific top comment to answer) and drafts a reply for each.
- **Inbox (durable queue).** Optional background scans and monitoring collect opportunities and replies to you. Ages and reply windows are recomputed every time you look, so a stale thread never shows as "fresh". Keyboard triage: `j`/`k` move, `c` copy and open, `m` mark posted, `e` edit, `r` rewrite.
- **Rewrite controls.** Inline Rewrite (with a free-text direction), Shorter, and Clean up, which strips common AI writing tells flagged by a built-in linter.
- **Grounded drafting.** Every prompt includes the full conversation chain above the comment you are answering, the subreddit's own rules (fetched read-only, used to fit the draft, never to block), your knowledge-base notes, and examples of how you have edited past drafts.
- **Knowledge base.** Add documents and notes (product facts, positioning, FAQs) that are relevance-ranked and injected into drafts, so Claude writes from your facts instead of guessing.
- **Learn account.** Reads your own public post history and proposes a summary of facts you have stated and how you write. Nothing is used until you review, edit, and approve it.
- **Respond.** Paste any post or comment link and draft a reply to it on demand.
- **Tracking and feedback loop.** "Mark posted" auto-detects the reply you just posted, then tracks its upvotes and replies. How you rewrote each draft becomes the strongest signal for future drafts. Upvote scores are shown to you but deliberately not used to rank or condition drafts, because at small counts they mostly reflect timing.
- **New posts.** Suggests fresh, original posts inspired by a community's evergreen top posts, with several title options and a similarity check against the source.
- **Activity log and usage meter.** See what the background scheduler did, what errored, and how many Claude calls and tokens each day used.

## Architecture

| Layer | Choice |
| --- | --- |
| Runtime | Node 24, TypeScript (strict) run directly with `tsx`, no build step |
| Server | Express: JSON API, scheduler, Server-Sent Events for live UI updates |
| Storage | SQLite via the built-in `node:sqlite` module, local file only |
| UI | Zero-build vanilla JavaScript (`public/app.js`), light and dark themes |
| Reddit access | Playwright drives a normal browser window that you log into once; reads use Reddit's public JSON endpoints from inside that page |
| AI | Claude, called through the Claude Code CLI in headless mode |
| Validation | `zod` schemas on every model response |
| Rate limiting | `bottleneck` for Claude calls, plus a read budget and a 429 circuit breaker for Reddit |

**How Claude is called.** `src/claude.ts` assembles a prompt (persona, conversation chain, subreddit rules, knowledge base, edit history) and runs `claude -p` with JSON output. The response is parsed and validated with `zod`; malformed output is rejected rather than shown. Two queues keep interactive clicks ahead of background work, and each call's token usage is recorded. `MOCK_CLAUDE=1` returns canned drafts so the UI and tests run without any model calls.

**Human-in-the-loop by design.** The pipeline stops at a draft. There is no code path that submits content to Reddit. The human decides whether a thread is worth answering, edits the text, copies it, and posts it from their own browser. Warnings (near-duplicate of something you already wrote, thread already crowded, angle already covered by a top comment) inform the decision but never block it.

```
src/
  server.ts          Express API, scheduler, static UI
  claude.ts          prompt assembly + Claude Code CLI calls (zod-validated)
  reddit-browser.ts  logged-in browser session, read-only Reddit fetches, momentum scoring
  queue.ts           the Inbox: opportunities and replies, live recomputation
  tracking.ts        posted-reply tracking, edit pairs, subreddit rules cache
  knowledge.ts       knowledge base retrieval
  profile.ts         learned account facts and voice (approval-gated)
  linter.ts          AI-writing-tell detector used by Clean up
  guards.ts          rate limiting and near-duplicate similarity
  db.ts              SQLite schema and migrations
public/              vanilla JS UI
scripts/             installer and background (pm2) helper
test/                node:test suites
```

## Setup

Requirements: Node 24 or newer, and the [Claude Code CLI](https://docs.claude.com/en/docs/claude-code) installed and logged in.

```bash
git clone https://github.com/Wint1997/openpresence.git
cd openpresence
npm install
npx playwright install chromium
cp .env.example .env        # optional: adjust port, model, timeouts
npm start
```

Or run the guided installer, which also checks for Node, the browser engine, and Claude Code: `npm run setup` (or `./setup.sh` / `setup.ps1`).

Open http://localhost:4177, add your Reddit account, click **Connect**, and log in once in the browser window that opens. Add subreddits to watch, then run a scan from **Radar**.

To try the UI without using any Claude quota, set `MOCK_CLAUDE=1` in `.env`.

Optional: `npm run bg` runs the app under pm2 so it keeps running after you close the terminal.

## Tests and CI

```bash
npm run typecheck   # tsc --noEmit
npm test            # node:test, in-memory SQLite, mocked Claude
```

The test suite covers momentum scoring, prompt assembly (asserting the final prompt string, not just helper output), queue expiry and recomputation, tracking, the writing linter, and UI rendering helpers. GitHub Actions runs typecheck and tests on every push and pull request (`.github/workflows/ci.yml`).

## Design principles

- **Copy-only, never posts.** The tool reads and drafts. A person reviews every word and posts it themselves. There is no send path, and adding one is out of scope.
- **Grounded drafts.** Drafts are built from the actual thread, the community's own rules, and your own notes and past edits, so they say things you can stand behind instead of generic filler.
- **Honest signals.** Time-sensitive values are recomputed on read, weak signals (such as low upvote counts) are not dressed up as evidence, and learned profile data is used only after you approve it.
- **Data stays local.** The database, your browser session, and your notes live on your machine. The server binds to localhost and rejects cross-site requests. The only outbound calls are Reddit reads and the Claude Code CLI.
- **Respect the platform.** Reads are paced, capped per hour, and back off automatically on rate limits. Use it with your own account and follow Reddit's terms and each community's rules.

## Author

Built by **Wint Thiri Naing**.

## License

[MIT](LICENSE)
