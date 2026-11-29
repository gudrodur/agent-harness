// Which OpenCode session does a window's client host? Only what its argv and
// the store prove: never the newest session in a shared directory.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/opencode-client-session.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  MIN_PROMPT_CHARS,
  PROMPT_START_WINDOW_MS,
  clientArgvsOf,
  isOpencodeArgv,
  promptOf,
  resolveWindowSession,
  sessionNamedBy,
} from '../lib/opencode-client-session.mjs';

let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-client-session-'));
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const BRIEF = 'Read /notes/brief-alpha-lane.md and carry it out in full.';
const NOW = Date.now();
const WINDOW_NS = (NOW - 60_000) * 1e6; // the window began a minute ago
const mini = (prompt) => ['/home/x/.opencode/bin/opencode', 'mini', '--server', 'http://127.0.0.1:1', '--prompt', prompt];
const win = (argv, extra = {}) => ({ id: 7, pid: 0, foreground: [{ pid: 1, cmdline: argv }], createdAtNs: WINDOW_NS, ...extra });

let nDb = 0;
// sessions: [{id, brief, at (ms), parent}]
const store = (sessions) => {
  nDb += 1;
  const file = path.join(dir, `oc-${nDb}.db`);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, directory TEXT, model TEXT, parent_id TEXT,
    time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT)`);
  db.exec(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
    time_created INTEGER, time_updated INTEGER, data TEXT)`);
  const insS = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?)');
  const insM = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
  for (const s of sessions) {
    const at = s.at ?? NOW - 30_000;
    insS.run(s.id, '/work/shared', '{}', s.parent ?? null, at, at, null, null);
    insM.run(`a-${s.id}`, s.id, 'assistant', 1, at - 10, at - 10, '{}'); // an earlier non-user row never counts
    insM.run(`u1-${s.id}`, s.id, 'user', 2, at, at, JSON.stringify({ text: s.brief }));
    insM.run(`u2-${s.id}`, s.id, 'user', 3, at + 10, at + 10, JSON.stringify({ text: 'a later follow-up' }));
  }
  db.close();
  return file;
};

test('argv: an OpenCode client, its named session and its prompt', () => {
  assert.equal(isOpencodeArgv(['/home/x/.opencode/bin/opencode', 'mini']), true);
  assert.equal(isOpencodeArgv(['node', '/usr/lib/opencode', 'mini']), true);
  assert.equal(isOpencodeArgv(['/usr/bin/bash']), false);
  assert.equal(isOpencodeArgv(['/usr/bin/opencode-tab.sh']), false);
  assert.equal(isOpencodeArgv([]), false);
  assert.equal(sessionNamedBy(['opencode', '--session', 'ses_abcd1234']), 'ses_abcd1234');
  assert.equal(sessionNamedBy(['opencode', '--session=ses_abcd1234']), 'ses_abcd1234');
  assert.equal(sessionNamedBy(['opencode', '-s', 'ses_abcd1234']), 'ses_abcd1234');
  assert.equal(sessionNamedBy(['opencode', '--session', 'not-a-session']), null);
  assert.equal(sessionNamedBy(['opencode', '--session']), null);
  assert.equal(promptOf(['opencode', 'mini', '--prompt', '  hello there  ']), 'hello there');
  assert.equal(promptOf(['opencode', 'mini', '--prompt=from the equals form']), 'from the equals form');
  assert.equal(promptOf(['opencode', 'mini']), null);
});

test('clients: the foreground list and the window pid are one client when they agree', () => {
  const argv = mini(BRIEF);
  const procDir = path.join(dir, 'proc-agree');
  fs.mkdirSync(path.join(procDir, '42'), { recursive: true });
  fs.writeFileSync(path.join(procDir, '42', 'cmdline'), `${argv.join('\0')}\0`);
  const found = clientArgvsOf({ pid: 42, foreground: [{ cmdline: argv }, { cmdline: ['/usr/bin/kitten', 'run-shell'] }] }, { procDir });
  assert.deepEqual(found, [argv]);
  assert.deepEqual(clientArgvsOf({ pid: 42, foreground: [] }, { procDir }), [argv], 'the window pid alone is a client');
  assert.deepEqual(clientArgvsOf({ pid: 43, foreground: [{ cmdline: ['/usr/bin/bash'] }] }, { procDir }), []);
});

test('a window that runs no OpenCode client is no claim of this resolver', () => {
  assert.deepEqual(resolveWindowSession(win(['/usr/bin/bash']), { dbPath: store([{ id: 'ses_aaaa0001', brief: BRIEF }]) }), { client: false });
});

test('a client that names its session is that session, when the store holds it', () => {
  const db = store([{ id: 'ses_aaaa0001', brief: BRIEF }, { id: 'ses_child001', brief: 'x', parent: 'ses_aaaa0001' }]);
  assert.deepEqual(resolveWindowSession(win(['opencode', '--session', 'ses_aaaa0001']), { dbPath: db }), { client: true, id: 'ses_aaaa0001', by: 'argv' });
  const gone = resolveWindowSession(win(['opencode', '--session', 'ses_nothere01']), { dbPath: db });
  assert.equal(gone.id, undefined);
  assert.equal(gone.reason, 'opencode-session-missing');
  const child = resolveWindowSession(win(['opencode', '--session', 'ses_child001']), { dbPath: db });
  assert.equal(child.reason, 'opencode-session-missing', 'a subagent session is not what a window hosts');
});

test('a prompt that is exactly one session\'s first user message proves that session', () => {
  const db = store([
    { id: 'ses_aaaa0001', brief: BRIEF },
    { id: 'ses_bbbb0002', brief: 'Read /notes/brief-bravo-lane.md and carry it out in full.' },
  ]);
  assert.deepEqual(resolveWindowSession(win(mini(BRIEF)), { dbPath: db }), { client: true, id: 'ses_aaaa0001', by: 'prompt' });
  // Whitespace around the prompt is not a different prompt.
  assert.equal(resolveWindowSession(win(mini(`\n ${BRIEF} \n`)), { dbPath: db }).id, 'ses_aaaa0001');
  // A later user row is not the first: a follow-up proves nothing.
  assert.equal(resolveWindowSession(win(mini('a later follow-up, long enough to count')), { dbPath: db }).reason, 'opencode-session-unmatched');
});

test('a prompt that opened two sessions, none, or is too short names no session', () => {
  const db = store([
    { id: 'ses_aaaa0001', brief: BRIEF },
    { id: 'ses_aaaa0002', brief: BRIEF },
    { id: 'ses_short001', brief: 'continue' },
  ]);
  const two = resolveWindowSession(win(mini(BRIEF)), { dbPath: db });
  assert.equal(two.reason, 'opencode-session-ambiguous');
  assert.match(two.why, /ses_aaaa0001/);
  assert.match(two.why, /ses_aaaa0002/);
  assert.equal(resolveWindowSession(win(mini('Read /notes/some-other-brief.md and do it.')), { dbPath: db }).reason, 'opencode-session-unmatched');
  assert.ok('continue'.length < MIN_PROMPT_CHARS);
  assert.equal(resolveWindowSession(win(mini('continue')), { dbPath: db }).reason, 'opencode-session-prompt-short');
  assert.equal(resolveWindowSession(win(['opencode']), { dbPath: db }).reason, 'opencode-session-unnamed');
});

test('a session that began before the window, or long after it, is not what its prompt opened', () => {
  const db = store([
    { id: 'ses_before01', brief: BRIEF, at: NOW - 3_600_000 }, // an earlier run of the same brief
    { id: 'ses_ownrun01', brief: BRIEF, at: NOW - 55_000 },
    { id: 'ses_muchlate', brief: BRIEF, at: NOW - 60_000 + PROMPT_START_WINDOW_MS + 60_000 }, // a later run
  ]);
  assert.equal(resolveWindowSession(win(mini(BRIEF)), { dbPath: db }).id, 'ses_ownrun01');
});

test('two clients in one window that name different sessions are ambiguous', () => {
  const db = store([{ id: 'ses_aaaa0001', brief: BRIEF }, { id: 'ses_bbbb0002', brief: 'Another lane brief, long enough to count.' }]);
  const w = { id: 7, pid: 0, createdAtNs: WINDOW_NS, foreground: [{ cmdline: ['opencode', '--session', 'ses_aaaa0001'] }, { cmdline: ['opencode', '--session', 'ses_bbbb0002'] }] };
  assert.equal(resolveWindowSession(w, { dbPath: db }).reason, 'opencode-session-ambiguous');
});

test('a store that cannot be read is "cannot tell", flagged unreadable', () => {
  const r = resolveWindowSession(win(mini(BRIEF)), { dbPath: path.join(dir, 'no-such.db') });
  assert.equal(r.client, true);
  assert.equal(r.unreadable, true);
  assert.equal(r.id, undefined);
  const bad = path.join(dir, 'not-a-db.db');
  fs.writeFileSync(bad, 'this is not sqlite');
  assert.equal(resolveWindowSession(win(mini(BRIEF)), { dbPath: bad }).unreadable, true);
});
