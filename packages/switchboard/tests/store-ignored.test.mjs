// The switchboard's default home is this package directory, so its runtime store is written here.
// A store file that git counts as an untracked edit makes the fleet's assertSwitchboardClean()
// refuse to load the Bash guard dispatcher for EVERY session (2026-12-11: one 0-byte state.db from
// a `sqlite3 <path> .schema` read took the guard stack down for seven minutes), so the store's files
// must be ignored. The rules are read from this package's .gitignore into a throwaway repo: the
// assertion is about the file a reviewer sees, not about this checkout being a repository.
//
// Run: node --test tests/store-ignored.test.mjs

import './helpers/isolate-setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('../', import.meta.url));
const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

test('the runtime store files are ignored and a source file is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-ignore-'));
  const sub = path.join(dir, 'packages', 'switchboard');
  try {
    git(dir, 'init', '-q', '-b', 'main');
    fs.mkdirSync(path.join(sub, 'lib'), { recursive: true });
    fs.copyFileSync(path.join(pkg, '.gitignore'), path.join(sub, '.gitignore'));
    for (const f of ['state.db', 'state.db-wal', 'state.db-shm']) {
      fs.writeFileSync(path.join(sub, f), '');
      const r = git(dir, 'check-ignore', '-q', `packages/switchboard/${f}`);
      assert.equal(r.status, 0,
        `${f} is not ignored by packages/switchboard/.gitignore, so writing the store makes the tree ` +
        'look edited and the Bash guard dispatcher refuses to load for every session');
    }
    fs.writeFileSync(path.join(sub, 'lib', 'agent-mailbox.mjs'), '');
    assert.equal(git(dir, 'check-ignore', '-q', 'packages/switchboard/lib/agent-mailbox.mjs').status, 1,
      'a source file must never be ignored: the guard exists to refuse uncommitted code');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
