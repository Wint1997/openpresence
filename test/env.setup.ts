// Imported FIRST by the test file so these are set before config/db evaluate:
// an in-memory DB (no disk side effects) and mock Claude (no CLI calls).
process.env.DB_PATH = ':memory:';
process.env.MOCK_CLAUDE = '1';
// Importing src/server.ts must NOT bind the port or start the scheduler under test —
// its entry-point guard only calls start() when this is unset (see the bottom of server.ts).
process.env.OPENPRESENCE_NO_LISTEN = '1';
