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
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MIN_PROMPT_CHARS,
  PROMPT_START_WINDOW_MS,
  clientArgvsOf,
  isOpencodeArgv,
  promptKey,
  promptOf,
  resolveWindowSession,
  sessionsOpenedWith,
  sessionNamedBy,
} from '../lib/opencode-client-session.mjs';

const CLI = fileURLToPath(new URL('../lib/opencode-client-session.mjs', import.meta.url));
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
// No pid on the process: its start time is unknown, so the window's birth is the lower bound.
const win = (argv, extra = {}) => ({ id: 7, pid: 0, foreground: [{ cmdline: argv }], createdAtNs: WINDOW_NS, ...extra });
// A /proc with `btime` and one stat line per pid, so a client's start time is known.
let nProc = 0;
const fakeProc = (starts) => {
  nProc += 1;
  const procDir = path.join(dir, `proc-${nProc}`);
  const btime = Math.floor(NOW / 1000) - 100_000;
  fs.mkdirSync(procDir, { recursive: true });
  fs.writeFileSync(path.join(procDir, 'stat'), `cpu  1 2 3\nbtime ${btime}\nprocesses 99\n`);
  for (const [pid, startMs] of Object.entries(starts)) {
    fs.mkdirSync(path.join(procDir, pid), { recursive: true });
    const ticks = Math.round((startMs / 1000 - btime) * 100);
    // pid (comm) state ppid, then 17 more fields, then field 22: starttime.
    fs.writeFileSync(path.join(procDir, pid, 'stat'), `${pid} (opencode) S 1 ${'0 '.repeat(17)}${ticks} 0 0\n`);
  }
  return procDir;
};
const winAt = (argv, pid, extra = {}) => ({ id: 7, pid: 0, foreground: [{ pid, cmdline: argv }], createdAtNs: WINDOW_NS, ...extra });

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

// The launcher that starts the client itself knows the prompt and when it
// started, so it asks for the rows, not a single answer: it may act on 0, 1 or
// many, and it must read the model the session ran as well (agent-harness#110).
test('sessionsOpenedWith: the rows, the model, and "cannot tell" kept apart from "none"', () => {
  const db = store([{ id: 'ses_aaaa0001', brief: BRIEF, at: NOW - 1000 }]);
  const rows = sessionsOpenedWith(BRIEF, { dbPath: db, startMs: NOW });
  assert.deepEqual(rows.map((r) => r.id), ['ses_aaaa0001']);
  assert.equal(rows[0].model, '{}', 'the model the session ran is returned for the caller to prove');
  // Two sessions opened with the same brief come back as two: refusing is the caller's call.
  const twice = store([
    { id: 'ses_aaaa0001', brief: BRIEF, at: NOW - 1000 },
    { id: 'ses_aaaa0002', brief: BRIEF, at: NOW - 500 },
  ]);
  assert.deepEqual(sessionsOpenedWith(BRIEF, { dbPath: twice, startMs: NOW }).map((r) => r.id), ['ses_aaaa0001', 'ses_aaaa0002']);
  // A session outside the range the client's start bounds is not its (here an hour old).
  const far = store([{ id: 'ses_aaaa0003', brief: BRIEF, at: NOW - 3_600_000 }]);
  assert.deepEqual(sessionsOpenedWith(BRIEF, { dbPath: far, startMs: NOW }), []);
  // A known cwd drops another checkout's session with the same brief.
  assert.deepEqual(sessionsOpenedWith(BRIEF, { dbPath: db, startMs: NOW, cwd: '/somewhere/else' }), []);
  // An unreadable store is "cannot tell", never "none".
  assert.equal(sessionsOpenedWith(BRIEF, { dbPath: path.join(dir, 'no-such-store.db'), startMs: NOW }), null);
  // Under the floor a prompt proves nothing, so it is not even looked up.
  assert.deepEqual(sessionsOpenedWith('short brief', { dbPath: db, startMs: NOW }), []);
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

test('a session that began before the client, or long after it, is not what its prompt opened', () => {
  const db = store([
    { id: 'ses_before01', brief: BRIEF, at: NOW - 3_600_000 }, // an earlier run of the same brief
    { id: 'ses_ownrun01', brief: BRIEF, at: NOW - 55_000 },
    { id: 'ses_muchlate', brief: BRIEF, at: NOW - 58_000 + PROMPT_START_WINDOW_MS + 60_000 }, // a later run
  ]);
  const procDir = fakeProc({ 4242: NOW - 58_000 });
  assert.equal(resolveWindowSession(winAt(mini(BRIEF), 4242), { dbPath: db, procDir }).id, 'ses_ownrun01');
  // The client's start time unknown: the window's birth is the lower bound only.
  const noProc = resolveWindowSession(win(mini(BRIEF)), { dbPath: db, procDir: fakeProc({}) });
  assert.equal(noProc.reason, 'opencode-session-ambiguous', 'two later runs and no upper bound: refused, never guessed');
  assert.doesNotMatch(noProc.why, /ses_before01/, 'a session before the window is never a candidate');
});

test('a client started an hour after its window is bounded by its own start, not the window\'s birth', () => {
  const hourLater = NOW - 60_000; // the client began a minute ago
  const windowBirth = (NOW - 3_600_000 - 60_000) * 1e6; // its window an hour and a minute ago
  const db = store([{ id: 'ses_ownrun01', brief: BRIEF, at: hourLater + 2_000 }]);
  const procDir = fakeProc({ 4242: hourLater });
  const r = resolveWindowSession(winAt(mini(BRIEF), 4242, { createdAtNs: windowBirth }), { dbPath: db, procDir });
  assert.deepEqual(r, { client: true, id: 'ses_ownrun01', by: 'prompt' });
});

test('an unknown time is unbounded, not an empty range', () => {
  const db = store([{ id: 'ses_ownrun01', brief: BRIEF, at: NOW - 3_000_000 }]);
  // No window birth (0) and no readable start: nothing to bound by.
  const r = resolveWindowSession({ id: 7, pid: 0, foreground: [{ cmdline: mini(BRIEF) }], createdAtNs: 0 }, { dbPath: db, procDir: fakeProc({}) });
  assert.deepEqual(r, { client: true, id: 'ses_ownrun01', by: 'prompt' });
});

test('a prompt is compared with whitespace collapsed, in JS: a trailing newline or tab is not a different brief', () => {
  // SQLite's trim() strips spaces only, so a stored "...\n" never equalled the argv prompt.
  const stored = `${BRIEF}\n`;
  const db = store([{ id: 'ses_aaaa0001', brief: stored }, { id: 'ses_bbbb0002', brief: 'Read  /notes/brief-bravo-lane.md\tand carry it out in full.\r\n' }]);
  assert.deepEqual(resolveWindowSession(win(mini(BRIEF)), { dbPath: db }), { client: true, id: 'ses_aaaa0001', by: 'prompt' });
  assert.equal(resolveWindowSession(win(mini(`${BRIEF}\n\n`)), { dbPath: db }).id, 'ses_aaaa0001', 'the argv side is normalised too');
  assert.equal(resolveWindowSession(win(mini('Read /notes/brief-bravo-lane.md and carry it out in full.')), { dbPath: db }).id, 'ses_bbbb0002', 'inner runs of whitespace collapse');
  assert.equal(promptKey('  a \n\t b  '), 'a b');
  assert.equal(promptOf(['opencode', 'mini', '--prompt', 'x\ny']), 'x y');
});

test('helper opencode processes in the foreground do not unprove a client that names its session', () => {
  const db = store([{ id: 'ses_aaaa0001', brief: BRIEF }]);
  const named = ['opencode', 'mini', '--session', 'ses_aaaa0001'];
  const procs = (...argvs) => ({ id: 7, pid: 0, createdAtNs: WINDOW_NS, foreground: argvs.map((cmdline) => ({ cmdline })) });
  for (const helper of [['opencode', 'serve', '--port', '4096'], ['opencode', 'session', 'list'], ['/home/x/.opencode/bin/opencode']]) {
    assert.deepEqual(resolveWindowSession(procs(helper, named), { dbPath: db }), { client: true, id: 'ses_aaaa0001', by: 'argv' }, `${helper.join(' ')} first`);
    assert.deepEqual(resolveWindowSession(procs(named, helper), { dbPath: db }), { client: true, id: 'ses_aaaa0001', by: 'argv' }, `${helper.join(' ')} last`);
  }
  // A prompt client with a helper beside it resolves the same way.
  assert.equal(resolveWindowSession(procs(['opencode', 'serve'], mini(BRIEF)), { dbPath: db }).id, 'ses_aaaa0001');
  // Only helpers, nothing names a session: still unproven, and says why.
  assert.equal(resolveWindowSession(procs(['opencode', 'serve'], ['opencode', 'session', 'list']), { dbPath: db }).reason, 'opencode-session-unnamed');
  // A sibling that names something it cannot prove is not a helper: refused.
  assert.equal(resolveWindowSession(procs(named, mini('Read /notes/some-other-brief.md and do it.')), { dbPath: db }).reason, 'opencode-session-unmatched');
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

test('an unreadable store prints one stderr line saying the degraded path is in use, and keeps the answer', () => {
  const bad = path.join(dir, 'warn-not-a-db.db');
  fs.writeFileSync(bad, 'this is not sqlite');
  const ls = JSON.stringify([{ tabs: [{ windows: [{ id: 7, pid: 0, created_at: WINDOW_NS, foreground_processes: [{ pid: 1, cmdline: mini(BRIEF) }] }] }] }]);
  const r = spawnSync(process.execPath, [CLI, '--db', bad, '--window', '7', '--proc-dir', fakeProc({})], { input: ls, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.client, true);
  assert.equal(out.unreadable, true, 'the behaviour itself is unchanged: the caller keeps its older path');
  const lines = r.stderr.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, r.stderr);
  assert.match(lines[0], /^opencode-client-session: .*(cannot be read|could not be queried)/);
  assert.match(lines[0], /older directory-based choice is used/);
  // A readable store says nothing.
  const ok = spawnSync(process.execPath, [CLI, '--db', store([{ id: 'ses_aaaa0001', brief: BRIEF }]), '--window', '7', '--proc-dir', fakeProc({})], { input: ls, encoding: 'utf8' });
  assert.equal(ok.stderr, '');
});
