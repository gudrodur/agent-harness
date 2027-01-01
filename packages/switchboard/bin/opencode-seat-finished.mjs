#!/usr/bin/env node
// The store half of `<launcher> --close <window> --after-loka` for a window that
// runs an OpenCode client; the launchers call it, nobody types it. Prints one JSON
// object on stdout and exits 0 whenever it could answer, so the caller reads the
// verdict, not the exit code; exit 1 means it could not read a store, 2 is usage.
//
//   opencode-seat-finished.mjs check --window <id> --db <opencode.db> [--proc-dir D]
//       the whole `kitty @ ls` JSON on stdin
//       {finished: true, session, archivedAt}   the session in the window is finished
//       {finished: false, reason, session?, why?}   it is not; the reasons and what
//       each means are listed in lib/opencode-seat-finished.mjs.
import fs from 'node:fs';
import { isMainModule } from '../lib/cli-entry.mjs';
import { openCodeFinishedVerdict } from '../lib/opencode-seat-finished.mjs';

const opt = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (isMainModule(import.meta.url)) {
  const [cmd, ...a] = process.argv.slice(2);
  const windowId = Number(opt(a, '--window'));
  const dbPath = opt(a, '--db');
  if (cmd !== 'check' || !Number.isInteger(windowId) || windowId <= 0 || !dbPath) {
    process.stderr.write('usage: opencode-seat-finished.mjs check --window <id> --db <opencode.db> [--proc-dir D]  (kitty @ ls JSON on stdin)\n');
    process.exit(2);
  }
  try {
    const ls = JSON.parse(fs.readFileSync(0, 'utf8'));
    const v = openCodeFinishedVerdict({ ls, windowId, dbPath, procDir: opt(a, '--proc-dir') ?? '/proc' });
    process.stdout.write(`${JSON.stringify(v)}\n`);
    // A store that could not be read is "could not check", not an answer about the seat.
    process.exit(v.reason === 'store-unreadable' ? 1 : 0);
  } catch (e) {
    process.stderr.write(`opencode-seat-finished: ${e.message}\n`);
    process.exit(1);
  }
}
