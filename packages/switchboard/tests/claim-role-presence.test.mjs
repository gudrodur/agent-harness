// A --claim-role keeps the claimed session's presence row where the session
// says it lives. The claim refreshes a row that exists (so the role does not
// read as holderless) but never moves it: the caller of `--claim-role --as
// <session>` is not always that session (a relay runs agent-send for a seat on
// another machine, from its own folder), so the caller's cwd and window are not
// the session's. Only a session that claims for itself and has no row yet gets
// a new row, at the caller's own cwd and window.
//
// Store mode: AGENT_SWITCHBOARD_DB points at a temp db and every child runs
// through isolatedEnv(), so nothing touches the live store.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/claim-role-presence.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { recordPresence, readAllPresence } from '../lib/presence.mjs';
import { liveRoleHolder } from '../lib/agent-mailbox.mjs';
import { openStore } from '../lib/store.mjs';
import { roleHolder } from '../lib/seat-roles.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));

let tmp, dbPath, callerDir, kittyStub;
const claim = (role, { as = null, session = null, window = null } = {}) =>
  spawnSync('node', [SEND, '--claim-role', role, ...(as ? ['--as', as] : [])], {
    encoding: 'utf-8',
    cwd: callerDir,
    timeout: 30_000,
    env: isolatedEnv({
      AGENT_SWITCHBOARD_DB: dbPath,
      AGENT_MAILBOX_KITTY: kittyStub,
      ...(session ? { CLAUDE_CODE_SESSION_ID: session } : {}),
      ...(window != null ? { KITTY_WINDOW_ID: String(window) } : {}),
    }),
  });
const rowsOf = (sessionId) => readAllPresence().filter((b) => b.sessionId === sessionId);
const holderOf = (role) => {
  const db = openStore(dbPath);
  try { return roleHolder(db, role); } finally { db.close(); }
};
const liveHolderOf = (role) => {
  const db = openStore(dbPath);
  try { return liveRoleHolder(db, role, { sessionId: 'an-observer' }); } finally { db.close(); }
};

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claimpresence-'));
  dbPath = path.join(tmp, 'state.db');
  callerDir = fs.realpathSync(fs.mkdirSync(path.join(tmp, 'caller-folder'), { recursive: true }) ?? path.join(tmp, 'caller-folder'));
  process.env.AGENT_SWITCHBOARD_DB = dbPath;
  const ls = path.join(tmp, 'ls.json');
  fs.writeFileSync(ls, JSON.stringify([{ tabs: [{ title: 'tab', windows: [{ id: 109, title: 'seat', pid: 1, cwd: '/seat/home' }] }] }]));
  kittyStub = path.join(tmp, 'kitty');
  fs.writeFileSync(kittyStub, `#!/usr/bin/env bash\n[ "$1" = "@" ] && [ "$2" = "ls" ] && cat ${JSON.stringify(ls)}\nexit 0\n`, { mode: 0o755 });
  process.env.AGENT_MAILBOX_KITTY = kittyStub;
});
after(() => {
  delete process.env.AGENT_SWITCHBOARD_DB;
  delete process.env.AGENT_MAILBOX_KITTY;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a claim --as a session with a row from another folder leaves its cwd, homeCwd, window and branch alone', () => {
  const sid = 'seat-with-row';
  recordPresence({ sessionId: sid, cwd: '/seat/home/repo', homeCwd: '/seat/home', branch: 'work', windowId: 55, mailbox: null, now: Date.now() - 5 * 60_000 });
  const before = rowsOf(sid);
  assert.equal(before.length, 1);

  // The caller is another process: its own folder and its own window id.
  const r = claim('role-keeps-row', { as: sid, window: 999 });
  assert.equal(r.status, 0, r.stderr);

  const after = rowsOf(sid);
  assert.equal(after.length, 1, `a second row appeared: ${JSON.stringify(after)}`);
  assert.equal(after[0].cwd, '/seat/home/repo');
  assert.equal(after[0].homeCwd, '/seat/home');
  assert.equal(after[0].windowId, 55);
  assert.equal(after[0].branch, 'work');
  assert.ok(after[0].lastTick > before[0].lastTick, 'the row was not refreshed');
  assert.equal(after[0].mailbox, true);
  // The purpose of the beacon: the claimed role is live-held at once.
  assert.equal(liveHolderOf('role-keeps-row')?.session_id, sid);
});

test('a claim by a session for itself keeps the cwd its row already has, and refreshes the row', () => {
  const sid = 'seat-self-claim';
  recordPresence({ sessionId: sid, cwd: '/seat/hook-folder', homeCwd: '/seat/home', windowId: 55, now: Date.now() - 5 * 60_000 });
  const r = claim('role-self-row', { session: sid, window: 56 });
  assert.equal(r.status, 0, r.stderr);
  const after = rowsOf(sid);
  assert.equal(after.length, 1, JSON.stringify(after));
  assert.equal(after[0].cwd, '/seat/hook-folder');
  assert.equal(after[0].homeCwd, '/seat/home');
  // The session measured its own window: that one is its own.
  assert.equal(after[0].windowId, 56);
  assert.equal(liveHolderOf('role-self-row')?.session_id, sid);
});

test('a claim by a session for itself with no row records one at the caller folder and window', () => {
  const sid = 'seat-self-new';
  assert.equal(rowsOf(sid).length, 0);
  const r = claim('role-self-new', { session: sid, window: 57 });
  assert.equal(r.status, 0, r.stderr);
  const after = rowsOf(sid);
  assert.equal(after.length, 1, JSON.stringify(after));
  assert.equal(after[0].cwd, callerDir);
  assert.equal(after[0].windowId, 57);
  assert.equal(liveHolderOf('role-self-new')?.session_id, sid);
});

test('a claim --as a session with no row writes none: the caller cannot know where it lives', () => {
  const sid = 'seat-no-row';
  assert.equal(rowsOf(sid).length, 0);
  const r = claim('role-no-row', { as: sid, window: 999 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(holderOf('role-no-row')?.session_id, sid, 'the role was not claimed');
  assert.deepEqual(rowsOf(sid), [], 'a row at the caller folder would move the seat out of its home');
  assert.match(r.stderr, /no presence row/);
});

test('a claim --as the caller own session id counts as a claim for itself', () => {
  const sid = 'seat-as-self';
  const r = claim('role-as-self', { as: sid, session: sid, window: 58 });
  assert.equal(r.status, 0, r.stderr);
  const after = rowsOf(sid);
  assert.equal(after.length, 1, JSON.stringify(after));
  assert.equal(after[0].cwd, callerDir);
  assert.equal(after[0].windowId, 58);
});
