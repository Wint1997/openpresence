# Contributor notes

- **Copy-only.** OpenPresence reads and drafts; it never posts. Do not add a send path.
- **Use a scratch database when running code.** `src/db.ts` opens the database and runs
  migrations at import time, so always set `DB_PATH` to a throwaway file (and
  `MOCK_CLAUDE=1` to avoid real Claude calls):

  ```bash
  PORT=4210 DB_PATH=./scratch.db MOCK_CLAUDE=1 node --import tsx src/server.ts
  ```

- **Never drop or rename DB columns/tables.** Retire a column in place: stop reading it
  and leave it in the schema, so older code can still open the same database.
- **Verify** with `npm run typecheck` and `npm test`. When changing what the model is
  told, assert on the assembled prompt string (`buildPrompt` is exported for this);
  `DEBUG_PROMPT=1` prints the exact prompt.
- **Never commit user data:** `*.db*`, `.env`, `.profiles/` (browser sessions), logs.
