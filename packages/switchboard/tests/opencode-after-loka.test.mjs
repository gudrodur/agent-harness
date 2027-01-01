// `--close <id> --after-loka` for a window that runs an OpenCode client, from both
// launchers: the window is closed on proof that its session finished (archived,
// idle, no role, no lease, no mail or turn after the archive), and every missing
// condition is its own refusal that closes nothing.
//
// Fakes, as in claude-tab.test.mjs: a PATH stub for `kitty` (records close-window,
// serves the listing in $state/ls.json, counts reads), an opencode store in a temp
// SQLite file, and the switchboard store in another. No real window is touched.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/opencode-after-loka.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isolatedEnv } from './helpers/isolate-env.mjs';

const run = promisify(execFile);
const CLAUDE_TAB = fileURLToPath(new URL('../bin/claude-tab.sh', import.meta.url));
const OPENCODE_TAB = fileURLToPath(new URL('../bin/opencode-tab.sh', import.meta.url));
const WID = 993101; // the caller's own window
const TARGET = 993102; // the window under test
const SECOND = 993103; // another seat's window
const SID = 'ses_archivedAAAA1111'; // the session in the target window
const NEWSID = 'ses_freshBBBB2222';
const DIR = '/work/shared';
const MIN = 60_000;
const NOW = Date.now();
const T = {
  created: NOW - 180 * MIN,
  busy: NOW - 50 * MIN,
  idle: NOW - 49 * MIN,
  archived: NOW - 20 * MIN,
};

let binDir, stateDir, ocDb, other, second;
const dbFile = () => path.join(stateDir, 'switchboard.db');
const exists = (f) => fs.access(path.join(stateDir, f)).then(() => true, () => false);

before(async () => {
  binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocloka-bin-'));
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocloka-state-'));
  ocDb = path.join(stateDir, 'opencode.db');
  other = spawn('/usr/bin/sleep', ['600'], { stdio: 'ignore' });
  second = spawn('/usr/bin/sleep', ['600'], { stdio: 'ignore' });
  // Every call is logged. `@ ls` reads are numbered: from read $state/ls-swap-at on
  // the stub serves ls2.json (a window id reused by another process), from read
  // $state/ls-fail-at on it gives no answer.
  await fs.writeFile(
    path.join(binDir, 'kitty'),
    [
      '#!/usr/bin/env bash',
      `state=${JSON.stringify(stateDir)}`,
      'printf \'%s\\n\' "$*" >> "$state/kitty-calls"',
      'case "$1/$2" in',
      '  @/ls) [ -f "$state/nokitty" ] && exit 1',
      '        n=$(cat "$state/ls-count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$state/ls-count"',
      '        if [ -f "$state/ls-fail-at" ] && [ "$n" -ge "$(cat "$state/ls-fail-at")" ]; then exit 1; fi',
      '        if [ -f "$state/ls-fail-only" ] && [ "$n" -eq "$(cat "$state/ls-fail-only")" ]; then exit 1; fi',
      '        if [ -f "$state/ls-swap-at" ] && [ "$n" -ge "$(cat "$state/ls-swap-at")" ] && [ -f "$state/ls2.json" ]; then cat "$state/ls2.json"; exit 0; fi',
      '        if [ -f "$state/ls.json" ]; then cat "$state/ls.json"; else echo "[]"; fi ;;',
      '  @/close-window) printf \'%s\\n\' "$*" > "$state/closed" ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(binDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
});

after(async () => {
  other.kill();
  second.kill();
  for (const d of [binDir, stateDir]) await fs.rm(d, { recursive: true, force: true });
});

const STATE_FILES = ['closed', 'kitty-calls', 'ls.json', 'ls2.json', 'ls-count', 'ls-swap-at', 'ls-fail-at', 'ls-fail-only', 'nokitty', 'switchboard.db', 'switchboard.db-wal', 'switchboard.db-shm', 'opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'opencode-tab-launched.' + os.userInfo().uid];
beforeEach(async () => {
  for (const f of STATE_FILES) await fs.rm(path.join(stateDir, f), { recursive: true, force: true });
  await fs.rm(path.join(stateDir, 'ls-cache'), { recursive: true, force: true });
  await makeOcDb();
  await withStore(() => {}); // an empty switchboard store: no roles, no leases, no mail
});

const tabEnv = (extra = {}) => isolatedEnv({
  PATH: `${binDir}:${process.env.PATH}`,
  XDG_RUNTIME_DIR: stateDir,
  KITTY_WINDOW_ID: String(WID),
  CLAUDE_SESSION_ID: 'test-launcher',
  SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'no-claim-cli.mjs'),
  OPENCODE_TAB_DB: ocDb,
  AGENT_SWITCHBOARD_DB: dbFile(),
  AGENT_MAILBOX_KITTY: path.join(binDir, 'kitty'),
  AGENT_CONFIG_HOME: stateDir,
  AGENT_KITTY_LS_TTL_MS: '0',
  AGENT_KITTY_LS_DIR: path.join(stateDir, 'ls-cache'),
  CLAUDE_SESSIONS_DIR: path.join(stateDir, 'no-claude-sessions'),
  CLAUDE_PROJECTS_DIR: path.join(stateDir, 'no-claude-projects'),
  ...extra,
});
const tab = async (script, args, extra = {}) => {
  try {
    const r = await run('bash', [script, ...args], { env: tabEnv(extra) });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { code: e.code, out: e.stdout, err: e.stderr };
  }
};
const closeFinished = (extra = {}, id = TARGET, script = CLAUDE_TAB) => tab(script, ['--close', String(id), '--after-loka'], extra);

const withStore = async (fn) => {
  const { openStore } = await import('../lib/store.mjs');
  const db = openStore(dbFile());
  try { return await fn(db); } finally { db.close(); }
};

// --- the opencode store ---------------------------------------------------------------
const oc = (fn) => {
  const d = new DatabaseSync(ocDb);
  try { return fn(d); } finally { d.close(); }
};
const makeOcDb = async () => {
  oc((d) => {
    d.exec(`CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, directory TEXT, model TEXT, parent_id TEXT,
      time_created INTEGER, time_updated INTEGER, time_archived INTEGER,
      time_idle INTEGER, time_busy INTEGER, idle_outcome TEXT, title TEXT)`);
    d.exec(`CREATE TABLE session_message (
      id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
      time_created INTEGER, time_updated INTEGER, data TEXT)`);
    d.exec(`CREATE TABLE session_inbox (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT, payload TEXT, delivery TEXT,
      enqueued_seq INTEGER, time_created INTEGER NOT NULL)`);
  });
  await seedSession({ id: SID });
};
let nMsg = 0;
// One finished seat by default: created, worked, went idle, archived.
const seedSession = async ({ id, directory = DIR, created = T.created, busy = T.busy, idle = T.idle, archived = T.archived, parent = null, messages = null } = {}) => {
  oc((d) => {
    d.prepare('INSERT INTO session_v2 (id, directory, model, parent_id, time_created, time_updated, time_archived, time_idle, time_busy, title) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, directory, '{}', parent, created, archived ?? idle ?? created, archived, idle, busy, `title of ${id}`);
    const rows = messages ?? [
      { type: 'user', at: created },
      { type: 'assistant', at: created + 1000 },
      { type: 'idle', at: idle ?? created + 2000 },
    ];
    for (const m of rows) addMessage(id, m.type, m.at, d);
  });
};
const addMessage = (sid, type, at, d = null) => {
  const go = (db) => {
    nMsg += 1;
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)')
      .run(`m${nMsg}`, sid, type, nMsg, at, at, '{}');
  };
  if (d) go(d); else oc(go);
};
const setSession = (id, cols) => oc((d) => {
  for (const [k, v] of Object.entries(cols)) d.prepare(`UPDATE session_v2 SET ${k} = ? WHERE id = ?`).run(v, id);
});

// --- the kitty listing ------------------------------------------------------------------
const client = (sid, { pid = other.pid } = {}) => ({ pid, cmdline: ['/usr/bin/opencode', 'mini', '--server', 'http://127.0.0.1:1', '--session', sid] });
const win = (id, pid, fg = []) => ({ id, pid, created_at: 1e18, foreground_processes: fg });
const writeListing = async (name, wins) => fs.writeFile(path.join(stateDir, name), JSON.stringify([{ tabs: [{ windows: wins }] }]));
// The caller's window and the target; `fg` is the target's foreground list, `more` other windows.
const listing = async ({ fg = [client(SID)], more = [], pid = other.pid, name = 'ls.json' } = {}) =>
  writeListing(name, [win(WID, process.pid), win(TARGET, pid, fg), ...more]);
const lsCalls = async () => (await fs.readFile(path.join(stateDir, 'kitty-calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean);

// A seat with the mail store's rows.
const mail = (over = {}) => withStore((db) => {
  const row = { id: `m-${Math.random()}`, ts: new Date(NOW - 10 * MIN).toISOString(), from: `-x__${SID}`, to: 'role:lead', priority: 'now', text: 'hello', ...over };
  db.run('INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)', over.recipientKey ?? 'role-lead', 'message', row.id, row.ts, JSON.stringify(row));
});

// ============================================================================================
// The state table.
// ============================================================================================

test('an archived, idle session with no role, lease, mail or turn after the archive: the window is closed', async () => {
  await listing();
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${TARGET}`));
  assert.match(r.err, new RegExp(`closed finished window ${TARGET}`));
  assert.match(r.err, new RegExp(SID));
});

// A window list over 64 KiB used to reach the shell cut off (lib/kitty-ls.mjs wrote it and
// exited at once): the close refused with "the OpenCode or switchboard store cannot be read"
// whatever the verdict was. The extra windows carry 6 KB titles, 300 KB in all.
const bigMore = () => Array.from({ length: 50 }, (_, i) => ({ ...win(993200 + i, 1), title: `pad ${i} ${'t'.repeat(6000)}` }));

test('a window list over 200 KB does not change the verdict: the finished window is closed', async () => {
  await listing({ more: bigMore() });
  assert.ok((await fs.stat(path.join(stateDir, 'ls.json'))).size > 200_000);
  for (const script of [CLAUDE_TAB, OPENCODE_TAB]) {
    await fs.rm(path.join(stateDir, 'closed'), { force: true });
    const r = await closeFinished({}, TARGET, script);
    assert.equal(r.code, 0, r.err);
    assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${TARGET}`));
    assert.match(r.err, new RegExp(`closed finished window ${TARGET}`));
  }
});

test('a window list over 200 KB: a live seat is still refused with its own reason (24), not a store error', async () => {
  setSession(SID, { time_archived: null });
  await listing({ more: bigMore() });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /not archived/);
  assert.doesNotMatch(r.err, /cannot be read/);
  assert.equal(await exists('closed'), false);
});

test('both launchers run the route: opencode-tab.sh closes it too', async () => {
  await listing();
  const r = await closeFinished({}, TARGET, OPENCODE_TAB);
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${TARGET}`));
});

test('a window that is already gone: exit 0, nothing closed, as for a Claude seat', async () => {
  await writeListing('ls.json', [win(WID, process.pid)]);
  for (const script of [CLAUDE_TAB, OPENCODE_TAB]) {
    const r = await closeFinished({}, TARGET, script);
    assert.equal(r.code, 0, r.err);
    assert.match(r.err, /already gone/);
  }
  assert.equal(await exists('closed'), false);
});

test('a session that is not archived is a live seat: refused (24), nothing closed', async () => {
  setSession(SID, { time_archived: null });
  await listing();
  for (const script of [CLAUDE_TAB, OPENCODE_TAB]) {
    const r = await closeFinished({}, TARGET, script);
    assert.equal(r.code, 24, r.err);
    assert.match(r.err, /not archived/);
  }
  assert.equal(await exists('closed'), false);
});

test('a session whose turn is running (busy newer than idle) is refused (23), nothing closed', async () => {
  setSession(SID, { time_busy: T.idle + MIN });
  await listing();
  const r = await closeFinished();
  assert.equal(r.code, 23, r.err);
  assert.match(r.err, /turn is running/);
  assert.equal(await exists('closed'), false);
});

test('a session that went busy and never idle is refused (23); one that never ran is not', async () => {
  setSession(SID, { time_idle: null });
  await listing();
  let r = await closeFinished();
  assert.equal(r.code, 23, r.err);
  setSession(SID, { time_busy: null });
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('a session that holds a seat role is refused (24), nothing closed', async () => {
  const { claimRole } = await import('../lib/seat-roles.mjs');
  await withStore((db) => claimRole(db, { role: 'overseer', sessionId: SID, cwd: DIR, windowId: TARGET }));
  await listing();
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /holds a seat role/);
  assert.equal(await exists('closed'), false);
});

test('a session that holds a resource lease, or waits in a queue, is refused (25); an expired one is not', async () => {
  const { acquire, release } = await import('../lib/resource-leases.mjs');
  await listing();
  await withStore((db) => acquire(db, { resource: 'device:phone', sessionId: SID }));
  let r = await closeFinished();
  assert.equal(r.code, 25, r.err);
  assert.match(r.err, /resource lease/);
  await withStore((db) => release(db, { resource: 'device:phone', sessionId: SID }));
  await withStore((db) => acquire(db, { resource: 'device:tablet', sessionId: 'someone-else' }));
  await withStore((db) => acquire(db, { resource: 'device:tablet', sessionId: SID }));
  r = await closeFinished();
  assert.equal(r.code, 25, r.err, 'queued behind another holder');
  assert.equal(await exists('closed'), false);
  await withStore((db) => release(db, { resource: 'device:tablet', sessionId: 'someone-else' }));
  await withStore((db) => db.run('DELETE FROM resource_queue'));
  await withStore((db) => acquire(db, { resource: 'lane:old', sessionId: SID, ttlMs: 1000, now: NOW - 3_600_000 }));
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('mail to or from the session after the archive is refused (24); mail before it, role events and withdrawn rows are not', async () => {
  await listing();
  await mail({ ts: new Date(T.archived - MIN).toISOString() }); // before the archive
  await mail({ ts: new Date(T.archived + MIN).toISOString(), roleEvent: true }); // bookkeeping
  const gone = `m-gone-${Math.random()}`;
  await mail({ id: gone, ts: new Date(T.archived + MIN).toISOString() });
  await withStore((db) => db.run('INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)', 'role-lead', 'withdraw', gone, new Date().toISOString(), '{}'));
  await mail({ ts: new Date(T.archived + MIN).toISOString(), from: `-x__someone-else`, recipientKey: `-x__someone-else` }); // not this session's
  let r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  await fs.rm(path.join(stateDir, 'closed'), { force: true });
  await mail({ ts: new Date(T.archived + MIN).toISOString(), from: 'someone-else', recipientKey: `-x__${SID}` }); // mail to it
  r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /mail to or from it newer than its archive/);
  assert.equal(await exists('closed'), false);
});

test('mail from the session after the archive is refused (24)', async () => {
  await listing();
  await mail({ ts: new Date(T.archived + MIN).toISOString() });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /mail to or from it newer than its archive/);
  assert.equal(await exists('closed'), false);
});

test('a turn after the archive (a prompt, a reply, a steer in the inbox) is refused (24); an idle row after it is not', async () => {
  await listing();
  addMessage(SID, 'idle', T.archived + MIN); // the end of a turn that began before the archive
  let r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  await fs.rm(path.join(stateDir, 'closed'), { force: true });
  addMessage(SID, 'user', T.archived + 2 * MIN);
  r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /turn newer than its archive/);
  oc((d) => d.prepare('DELETE FROM session_message WHERE type = ?').run('user'));
  addMessage(SID, 'user', T.created);
  addMessage(SID, 'assistant', T.archived + 2 * MIN);
  r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  oc((d) => d.prepare('DELETE FROM session_message WHERE time_created > ?').run(T.archived));
  oc((d) => d.prepare('INSERT INTO session_inbox (id, session_id, type, payload, delivery, enqueued_seq, time_created) VALUES (?,?,?,?,?,?,?)').run('i1', SID, 'synthetic', '{}', 'steer', 1, T.archived + MIN));
  r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.equal(await exists('closed'), false);
});

// --- cannot tell -----------------------------------------------------------------------

test('a window whose client names a session the store does not hold: zero sessions, refused (24)', async () => {
  await listing({ fg: [client('ses_doesNotExist0001')] });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /not shown to host exactly one OpenCode session/);
  assert.equal(await exists('closed'), false);
});

test('a window with more than one session (two clients that resolve to different ones): refused (24)', async () => {
  await seedSession({ id: NEWSID, archived: T.archived });
  await listing({ fg: [client(SID), { pid: second.pid, cmdline: ['/usr/bin/opencode', 'mini', '--session', NEWSID] }] });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /not shown to host exactly one OpenCode session/);
  assert.equal(await exists('closed'), false);
});

test('a client with no --session and an ambiguous --prompt: refused (24)', async () => {
  const brief = 'Read the brief for the shared lane and carry it out in full.';
  const texts = async (id) => oc((d) => d.prepare('UPDATE session_message SET data = ? WHERE session_id = ? AND type = ?').run(JSON.stringify({ text: brief }), id, 'user'));
  await seedSession({ id: NEWSID, created: T.created + 1000, archived: T.archived });
  await texts(SID);
  await texts(NEWSID);
  await listing({ fg: [{ pid: other.pid, cmdline: ['/usr/bin/opencode', 'mini', '--prompt', brief] }] });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /not shown to host exactly one OpenCode session/);
  assert.equal(await exists('closed'), false);
});

test('an opencode store that cannot be read: refused (1), nothing closed', async () => {
  await listing();
  await fs.writeFile(ocDb, 'this is not a sqlite database');
  let r = await closeFinished();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /cannot be read/);
  await fs.rm(ocDb, { force: true });
  r = await closeFinished();
  assert.equal(r.code, 1, r.err);
  assert.equal(await exists('closed'), false);
});

test('a switchboard store that cannot be read or does not exist: refused (1), nothing closed', async () => {
  await listing();
  await fs.rm(dbFile(), { force: true });
  await fs.rm(dbFile() + '-wal', { force: true });
  await fs.rm(dbFile() + '-shm', { force: true });
  let r = await closeFinished();
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /switchboard store/);
  await fs.writeFile(dbFile(), 'this is not a sqlite database');
  r = await closeFinished();
  assert.equal(r.code, 1, r.err);
  assert.equal(await exists('closed'), false);
});

test('kitty that does not answer: refused (2), nothing closed, from both launchers', async () => {
  await listing();
  await fs.writeFile(path.join(stateDir, 'nokitty'), '');
  for (const script of [CLAUDE_TAB, OPENCODE_TAB]) {
    const r = await closeFinished({}, TARGET, script);
    assert.equal(r.code, 2, r.err);
  }
  assert.equal(await exists('closed'), false);
});

test('the caller\'s own window is refused (22)', async () => {
  await listing();
  const r = await closeFinished({}, WID);
  assert.equal(r.code, 22, r.err);
  assert.equal(await exists('closed'), false);
});

test('a window that runs no Claude Code and no OpenCode session: refused (24)', async () => {
  await listing({ fg: [{ pid: other.pid, cmdline: ['/usr/bin/bash'] }] });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /no Claude Code session/);
  assert.match(r.err, /no OpenCode session/);
  assert.equal(await exists('closed'), false);
});

// --- the session now in the window ----------------------------------------------------------

test('an archived session whose window now runs a client on a NEW session: the new one is judged, and it is live (24)', async () => {
  await seedSession({ id: NEWSID, created: NOW - 5 * MIN, busy: NOW - 2 * MIN, idle: NOW - MIN, archived: null });
  await listing({ fg: [client(NEWSID)] });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, new RegExp(NEWSID));
  assert.match(r.err, /not archived/);
  assert.equal(await exists('closed'), false);
});

test('an archived session whose client started a new one inside the window (a live session in its directory that no window claims): refused (24)', async () => {
  await seedSession({ id: NEWSID, created: T.archived + MIN, busy: NOW - 2 * MIN, idle: NOW - MIN, archived: null });
  await listing(); // the client still names the session it started on
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /could now show/);
  assert.match(r.err, new RegExp(NEWSID));
  assert.equal(await exists('closed'), false);
});

test('that newer session is another window\'s: claimed by its client, it no longer blocks the close; an archived or other-directory one never did', async () => {
  await seedSession({ id: NEWSID, created: T.archived + MIN, busy: NOW - 2 * MIN, idle: NOW - MIN, archived: null });
  await listing({ more: [win(SECOND, second.pid, [client(NEWSID, { pid: second.pid })])] });
  let r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  await fs.rm(path.join(stateDir, 'closed'), { force: true });
  await listing();
  setSession(NEWSID, { time_archived: NOW - MIN });
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  await fs.rm(path.join(stateDir, 'closed'), { force: true });
  setSession(NEWSID, { time_archived: null, directory: '/elsewhere' });
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('a sub-session (parent set) of the same directory is no new window session', async () => {
  await seedSession({ id: NEWSID, created: T.archived + MIN, busy: null, idle: null, archived: null, parent: SID });
  await listing();
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

// --- the window id is reused between the check and the close -----------------------------------------

// The read-order of one close: the last `@ ls` before `close-window` is the re-read that
// immediately precedes it. A first, unswapped run tells which read that is.
const rereadIndex = () => rereadIndexWith(() => listing());
const rereadIndexWith = async (setup) => {
  await setup();
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  const calls = await lsCalls();
  const closeAt = calls.findIndex((c) => c.startsWith('@ close-window'));
  const reads = calls.slice(0, closeAt).filter((c) => c.startsWith('@ ls')).length;
  await fs.rm(path.join(stateDir, 'closed'), { force: true });
  await fs.rm(path.join(stateDir, 'kitty-calls'), { force: true });
  await fs.rm(path.join(stateDir, 'ls-count'), { force: true });
  await fs.rm(path.join(stateDir, 'ls-cache'), { recursive: true, force: true });
  return reads;
};

test('the window id reused by another process between the check and the close: refused (24), nothing closed', async () => {
  const k = await rereadIndex();
  await listing();
  await listing({ pid: second.pid, name: 'ls2.json' }); // the same window id, another process
  await fs.writeFile(path.join(stateDir, 'ls-swap-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /changed between the check and the close/);
  assert.equal(await exists('closed'), false);
});

test('the window\'s session changed between the check and the close (a new client in the same process): refused, nothing closed', async () => {
  const k = await rereadIndex();
  await seedSession({ id: NEWSID, created: NOW - 5 * MIN, busy: NOW - 2 * MIN, idle: NOW - MIN, archived: null, directory: '/elsewhere' });
  await listing();
  await listing({ fg: [client(NEWSID)], name: 'ls2.json' });
  await fs.writeFile(path.join(stateDir, 'ls-swap-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.equal(await exists('closed'), false);
});

test('the same process id under another creation time (the id reused by a process that got the same pid): refused (24)', async () => {
  const k = await rereadIndex();
  await listing();
  await writeListing('ls2.json', [win(WID, process.pid), { ...win(TARGET, other.pid, [client(SID)]), created_at: 2e18 }]);
  await fs.writeFile(path.join(stateDir, 'ls-swap-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /changed between the check and the close/);
  assert.equal(await exists('closed'), false);
});

test('the window now hosts ANOTHER archived, idle session (same process): refused (24), nothing closed', async () => {
  const k = await rereadIndex();
  await seedSession({ id: NEWSID, directory: '/elsewhere' });
  await listing();
  await listing({ fg: [client(NEWSID)], name: 'ls2.json' });
  await fs.writeFile(path.join(stateDir, 'ls-swap-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /its session is no longer/);
  assert.equal(await exists('closed'), false);
});

test('kitty gives no answer to the whole-listing read that follows the window read, and answers again after: refused (2), nothing closed', async () => {
  await listing();
  await fs.writeFile(path.join(stateDir, 'ls-fail-only'), '3'); // read 1 probes kitty, 2 reads the window, 3 is the whole listing
  const r = await closeFinished();
  assert.equal(r.code, 2, r.err);
  assert.equal(await exists('closed'), false);
});

test('the window\'s claimed newer session stops being claimed before the close (its other window went): the same session is judged again and refused (24)', async () => {
  await seedSession({ id: NEWSID, created: T.archived + MIN, busy: NOW - 2 * MIN, idle: NOW - MIN, archived: null });
  const k = await rereadIndexWith(() => listing({ more: [win(SECOND, second.pid, [client(NEWSID, { pid: second.pid })])] }));
  await listing({ more: [win(SECOND, second.pid, [client(NEWSID, { pid: second.pid })])] });
  await listing({ name: 'ls2.json' }); // the window that claimed the newer session is gone
  await fs.writeFile(path.join(stateDir, 'ls-swap-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /changed between the check and the close/);
  assert.equal(await exists('closed'), false);
});

test('an archived session whose last turn is still unanswered is not idle to close (23), though its store row says finished', async () => {
  oc((d) => d.prepare('DELETE FROM session_message WHERE session_id = ?').run(SID));
  addMessage(SID, 'user', T.created);
  addMessage(SID, 'assistant', T.created + 1000);
  addMessage(SID, 'user', T.idle - 1000);
  await listing();
  const r = await closeFinished();
  assert.equal(r.code, 23, r.err);
  assert.match(r.err, /not idle/);
  assert.equal(await exists('closed'), false);
});

test('kitty stops answering before the close: refused (2), nothing closed', async () => {
  const k = await rereadIndex();
  await listing();
  await fs.writeFile(path.join(stateDir, 'ls-fail-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 2, r.err);
  assert.equal(await exists('closed'), false);
});

test('the window vanishing before the close is not an error: claims released, exit 0, no close-window', async () => {
  const k = await rereadIndex();
  await listing();
  await writeListing('ls2.json', [win(WID, process.pid)]);
  await fs.writeFile(path.join(stateDir, 'ls-swap-at'), String(k));
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  assert.equal(await exists('closed'), false);
});

// --- the switch ----------------------------------------------------------------------------

test('AGENT_CLOSE_OPENCODE_FINISHED=off: the OpenCode route refuses (24), naming the switch; an unknown value refuses too', async () => {
  await listing();
  let r = await closeFinished({ AGENT_CLOSE_OPENCODE_FINISHED: 'off' });
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /AGENT_CLOSE_OPENCODE_FINISHED/);
  r = await closeFinished({ AGENT_CLOSE_OPENCODE_FINISHED: 'maybe' });
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /AGENT_CLOSE_OPENCODE_FINISHED/);
  assert.equal(await exists('closed'), false);
  r = await closeFinished({ AGENT_CLOSE_OPENCODE_FINISHED: 'on' });
  assert.equal(r.code, 0, r.err);
});

test('the switch leaves a window that is already gone alone', async () => {
  await writeListing('ls.json', [win(WID, process.pid)]);
  const r = await closeFinished({ AGENT_CLOSE_OPENCODE_FINISHED: 'off' });
  assert.equal(r.code, 0, r.err);
});

// --- plain --close, --help, arguments --------------------------------------------------------------

test('plain --close of an unrecorded window still refuses from both launchers, and names the route', async () => {
  await listing();
  for (const script of [CLAUDE_TAB, OPENCODE_TAB]) {
    const r = await tab(script, ['--close', String(TARGET)]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, /was not launched by this script/);
    assert.match(r.err, /--after-loka/);
    assert.match(r.err, /archived/);
  }
  assert.equal(await exists('closed'), false);
});

test('--help of both launchers documents --close --after-loka for an OpenCode seat', async () => {
  for (const script of [CLAUDE_TAB, OPENCODE_TAB]) {
    const r = await tab(script, ['--help']);
    assert.match(r.out, /--close <window-id> \[--after-loka\]/);
    assert.match(r.out, /archived/);
    assert.match(r.out, /AGENT_CLOSE_OPENCODE_FINISHED/);
  }
});

test('opencode-tab.sh --close --after-loka takes no further argument, and only that flag', async () => {
  await listing();
  let r = await tab(OPENCODE_TAB, ['--close', String(TARGET), '--after-loka', 'x']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /takes no further argument/);
  r = await tab(OPENCODE_TAB, ['--close', String(TARGET), '--whatever']);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /optionally --after-loka/);
  assert.equal(await exists('closed'), false);
});

test('plain --close of a window this launcher recorded is unchanged', async () => {
  await listing();
  await fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${TARGET} ${other.pid} @opencode-tab opencode: test\n`);
  const r = await tab(OPENCODE_TAB, ['--close', String(TARGET)]);
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${TARGET}`));
});
