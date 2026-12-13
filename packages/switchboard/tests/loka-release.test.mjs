// A seat's LOKA-DONE marker is its end, not a message like any other.
//
// Issue #91: a seat that sent the marker still held its role, so the close
// refused ("holds a seat role"); releasing the role from outside did not end
// the seat's claim, because its next claim recreated the row, and a role-store
// notice recorded after the marker counted as "working again". Here the marker
// releases every role the session holds, closes the session to further claims,
// and role events are not mail.
//
// Run: node --test tests/loka-release.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { appendMessage, recipientKey } from '../lib/agent-mailbox.mjs';
import { claimRole, closeSeat, roleClaimsForSession, roleHolder, rolesForSession, seatClosed } from '../lib/seat-roles.mjs';
import { recordPresence } from '../lib/presence.mjs';
import { openStore } from '../lib/store.mjs';
import { makeFakeProc } from './helpers/fake-proc.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
const FINISHED = fileURLToPath(new URL('../bin/seat-finished.mjs', import.meta.url));
const SID = 'ses_loka1234567890abcdef';
const OTHER = 'ses_other9999999999999999';

let tmp, dbPath, seq = 0;

const withDb = (fn) => {
  const db = openStore(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
const childEnv = (extra = {}) => isolatedEnv({ AGENT_SWITCHBOARD_DB: dbPath, ...extra });
const send = (args, extra = {}) =>
  spawnSync(process.execPath, [SEND, ...args], { encoding: 'utf8', cwd: tmp, env: childEnv(extra), timeout: 30_000 });
const key = (sessionId = SID, cwd = '/repo/one') => recipientKey({ cwd, sessionId });
const marker = (text = `LOKA-DONE ${SID}`, from = key()) =>
  appendMessage({ to: key(), from, priority: 'queue', text });
// The store row an older switchboard wrote for a marker, inserted without the
// sender's hook, as a seat's marker already on disk looks to this code.
const storedMarker = (over = {}) => {
  const row = {
    id: `m-${Math.random()}`, ts: new Date(Date.now() - 30_000).toISOString(), from: key(),
    to: 'role:lead', priority: 'now', text: `LOKA-DONE ${SID}`, ...over,
  };
  withDb((db) => db.run(
    'INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)',
    'role-lead', 'message', row.id, row.ts, JSON.stringify(row),
  ));
  return row;
};
const transcript = (body = '') => {
  const file = path.join(tmp, `transcript-${(seq += 1)}.jsonl`);
  fs.writeFileSync(file, body);
  return file;
};
const finished = (sinceMs = 0, file = transcript()) =>
  spawnSync(process.execPath, [FINISHED, 'check', SID, String(sinceMs), file], { encoding: 'utf8', env: childEnv(), timeout: 30_000 });

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loka-release-'));
});
after(() => {
  delete process.env.AGENT_SWITCHBOARD_DB;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  seq += 1;
  dbPath = path.join(tmp, `state-${seq}.db`);
  // The parent's appendMessage and the child's sender must share one store.
  process.env.AGENT_SWITCHBOARD_DB = dbPath;
});

// A seat holding two roles claimed in two places: one row per role, each with
// its own cwd, which is what "on every location row" means in seat_roles.
const holdTwoRoles = (sessionId = SID) => withDb((db) => {
  claimRole(db, { role: 'lane-one', sessionId, cwd: '/repo/one' });
  claimRole(db, { role: 'lane-two', sessionId, cwd: '/repo/two' });
});

test('the marker releases every role the session holds, in every location', () => {
  holdTwoRoles();
  // Sent through the sender, from the session's own id: the row the seat
  // writes for its close-out. --queue needs no window.
  const r = send(['--to', 'role:steering', '--queue', '--text', `LOKA-DONE ${SID}`], { CLAUDE_CODE_SESSION_ID: SID });
  assert.equal(r.status, 3, `${r.stdout}${r.stderr}`); // queued for the role, and the marker stands
  const after = withDb((db) => ({ held: rolesForSession(db, SID), closed: seatClosed(db, SID) }));
  assert.deepEqual(after.held, [], 'the marker ended the claims it held');
  assert.ok(after.closed, 'the closure is recorded');
  assert.ok(after.closed.marker_id, 'naming the row that proved it');
});

test('after its marker the session cannot claim a role again', () => {
  holdTwoRoles();
  marker();
  const r = send(['--claim-role', 'lane-three', '--as', SID]);
  assert.equal(r.status, 11, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /LOKA-DONE/);
  assert.deepEqual(withDb((db) => rolesForSession(db, SID)), [], 'nothing was claimed');
  // Nor can it take one back through a takeover.
  const t = send(['--claim-role', 'lane-one', '--take-over', '--as', SID]);
  assert.equal(t.status, 11, `${t.stdout}${t.stderr}`);
});

test("only this session's own whole-text marker ends its claims", () => {
  holdTwoRoles();
  // Free text, a marker for another session, and a marker whose sender key is
  // somebody else's all leave the held roles alone.
  marker(`loka done ${SID}`);
  marker(`LOKA-DONE ${SID} and more`);
  appendMessage({ to: key(OTHER), from: key(OTHER), priority: 'queue', text: `LOKA-DONE ${OTHER}` });
  marker(`LOKA-DONE ${SID}`, key(OTHER));
  const state = withDb((db) => ({ held: rolesForSession(db, SID), closed: seatClosed(db, SID) }));
  assert.deepEqual(state.held, ['lane-one', 'lane-two']);
  assert.equal(state.closed, null);
});

test('a role-store notice newer than the marker is not mail: the seat is still finished', () => {
  // The state a seat is in when it closes out: a role claimed before the
  // marker, and a marker recorded without the sender hook (a store written by
  // an older switchboard). The verdict ends the claim itself.
  withDb((db) => claimRole(db, { role: 'lane-one', sessionId: SID, cwd: '/repo/one', now: Date.now() - 60_000 }));
  storedMarker();
  // The role store's own notice to the session, after the marker: delivered
  // mail, but bookkeeping, so it does not make the seat "working again".
  appendMessage({ to: key(), from: 'role:lead', priority: 'now', roleEvent: true, text: 'role lane-one was taken over by window 7 (session x)' });
  const body = `${JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - 45_000).toISOString(), message: { content: 'close out' } })}\n`;
  const r = finished(Date.now() - 120_000, transcript(body));
  assert.equal(r.status, 0, r.stderr);
  const verdict = JSON.parse(r.stdout);
  assert.equal(verdict.finished, true, JSON.stringify(verdict));
  // The check ends the claims it found, so the role row is gone too.
  const state = withDb((db) => ({ held: rolesForSession(db, SID), closed: seatClosed(db, SID) }));
  assert.deepEqual(state.held, []);
  assert.ok(state.closed);
});

test('ordinary mail after the marker still refuses', () => {
  storedMarker();
  appendMessage({ to: key(), from: key(OTHER), priority: 'now', text: 'one more thing' });
  const verdict = JSON.parse(finished().stdout);
  assert.equal(verdict.finished, false);
  assert.equal(verdict.reason, 'later-mail');
});

test('a role row claimed after the marker is activity, not a claim the marker ended', () => {
  storedMarker();
  // Written by hand, as an older writer could: claimRole now refuses.
  withDb((db) => db.run(
    'INSERT INTO seat_roles (role, session_id, cwd, window_id, claimed_at) VALUES (?, ?, ?, ?, ?)',
    'lane-late', SID, '/repo/one', null, Date.now(),
  ));
  assert.equal(withDb((db) => roleClaimsForSession(db, SID)).length, 1);
  const verdict = JSON.parse(finished().stdout);
  assert.equal(verdict.finished, false);
  assert.equal(verdict.reason, 'holds-role');
});

// ---- a resumed seat reopens on proof (command line) ----
//
// The sender is a separate process, so the beacons and the fake /proc the proof
// reads are set up here and the sender is pointed at the same /proc. The
// in-process cases are in tests/seat-resume.test.mjs.

const MIN = 60_000;
const fakeProc = (t) => {
  const proc = makeFakeProc({ bootId: 'boot-1' });
  process.env.AGENT_MAILBOX_PROC_DIR = proc.dir;
  t.after(() => {
    delete process.env.AGENT_MAILBOX_PROC_DIR;
    proc.destroy();
  });
  return proc;
};
// A session's beacon: a host process started at startMs, found by `proof`.
const beaconWithHost = (proc, sessionId, pid, startMs, proof = 'argv') => {
  const id = proc.add(pid, { comm: 'claude', start: proc.ticksAt(startMs), argv: ['claude'] });
  recordPresence({ sessionId, cwd: '/repo/one', mailbox: true, host: { pid: id.pid, start: id.start }, hostProof: proof });
};
// The seat finished a minute ago, and its old process started an hour before that.
const finishedAt = (proc) => {
  const closedAt = Math.floor((Date.now() - 5 * MIN) / 10) * 10;
  withDb((db) => closeSeat(db, { sessionId: SID, markerId: 'm-1', now: closedAt }));
  beaconWithHost(proc, SID, 100, closedAt - 60 * MIN);
  return closedAt;
};
const claimArgs = (role = 'lane-one') => ['--claim-role', role, '--as', SID];
const procEnv = (proc) => ({ AGENT_MAILBOX_PROC_DIR: proc.dir });

test('a resumed session claims its role back and the sender says it reopened', (t) => {
  const proc = fakeProc(t);
  const closedAt = finishedAt(proc);
  beaconWithHost(proc, SID, 200, closedAt + MIN);
  const r = send(claimArgs(), procEnv(proc));
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, new RegExp(`agent-send: ${SID} reopened after its LOKA-DONE at ${new Date(closedAt).toISOString()} \\(resumed process pid 200\\)`));
  assert.ok(r.stderr.indexOf('reopened') < r.stderr.indexOf('now holds role lane-one'), 'the reopen line comes first');
  assert.deepEqual(withDb((db) => rolesForSession(db, SID)), ['lane-one']);
});

test('a host that started before the marker is refused (exit 11) and the message names the missing proof', (t) => {
  const proc = fakeProc(t);
  const closedAt = finishedAt(proc);
  beaconWithHost(proc, SID, 200, closedAt - MIN);
  const r = send(claimArgs(), procEnv(proc));
  assert.equal(r.status, 11, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /LOKA-DONE/);
  assert.match(r.stderr, /no process of this session that started after the marker is live, so a resume is not proven/);
  assert.deepEqual(withDb((db) => rolesForSession(db, SID)), []);
});

const liveHolder = (proc, role = 'lane-one') => {
  withDb((db) => claimRole(db, { role, sessionId: OTHER, cwd: '/repo/two' }));
  beaconWithHost(proc, OTHER, 300, Date.now() - 30 * MIN);
};

test('--take-over never displaces a live holder, so a close with no proof cannot be forced either (exit 11)', (t) => {
  const proc = fakeProc(t);
  finishedAt(proc);
  liveHolder(proc);
  const r = send([...claimArgs(), '--take-over'], procEnv(proc));
  assert.equal(r.status, 11, `${r.stdout}${r.stderr}`);
  // The live-holder refusal is the first line of defence now, so it answers here
  // rather than the resume-proof message: a take-over displaces a dead seat only,
  // and the holder keeps the role either way.
  assert.match(r.stderr, /a take-over displaces a dead seat, never a live one/);
  assert.equal(withDb((db) => roleHolder(db, 'lane-one')).session_id, OTHER);
});

test('--take-over with proof reopens the seat and takes a dead holder\'s role', (t) => {
  const proc = fakeProc(t);
  const closedAt = finishedAt(proc);
  beaconWithHost(proc, SID, 200, closedAt + MIN);
  // The holder is gone: its role row is there, no beacon names it.
  withDb((db) => claimRole(db, { role: 'lane-one', sessionId: OTHER, cwd: '/repo/two' }));
  const r = send([...claimArgs(), '--take-over', '--expect-holder', OTHER], procEnv(proc));
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /reopened after its LOKA-DONE/);
  assert.match(r.stderr, /took over from ses_other/);
  assert.equal(withDb((db) => roleHolder(db, 'lane-one')).session_id, SID);
});

test('after a reopen a live holder is never displaced, with or without --take-over', (t) => {
  const proc = fakeProc(t);
  const closedAt = finishedAt(proc);
  beaconWithHost(proc, SID, 200, closedAt + MIN);
  assert.equal(send(claimArgs(), procEnv(proc)).status, 0);
  beaconWithHost(proc, OTHER, 300, closedAt + 2 * MIN);
  const refused = spawnSync(process.execPath, [SEND, '--claim-role', 'lane-one', '--as', OTHER], {
    encoding: 'utf8', cwd: tmp, env: childEnv(procEnv(proc)), timeout: 30_000,
  });
  assert.equal(refused.status, 11, `${refused.stdout}${refused.stderr}`);
  assert.match(refused.stderr, /held by live window/);
  const taken = spawnSync(process.execPath, [SEND, '--claim-role', 'lane-one', '--take-over', '--as', OTHER], {
    encoding: 'utf8', cwd: tmp, env: childEnv(procEnv(proc)), timeout: 30_000,
  });
  assert.equal(taken.status, 11, `${taken.stdout}${taken.stderr}`);
  assert.match(taken.stderr, /a take-over displaces a dead seat, never a live one/);
  assert.equal(withDb((db) => roleHolder(db, 'lane-one')).session_id, SID);
});

test('a busy store ends --claim-role with one line, not a stack trace', () => {
  const blocker = openStore(dbPath);
  try {
    blocker.run('BEGIN IMMEDIATE'); // another process holds the write lock
    const r = send(claimArgs(), { AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS: '50' });
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^agent-send: --claim-role: the store is busy, nothing was claimed; try again\n$/);
  } finally {
    try { blocker.run('ROLLBACK'); } catch { /* already ended */ }
    blocker.close();
  }
});

test('the marker row and the close are one transaction: a failed close leaves no marker row behind', () => {
  // A close that fails after the marker insert (a busy store past its timeout is the
  // real case) makes the store layer re-run the whole write; an insert that already
  // autocommitted would then be written twice.
  holdTwoRoles();
  withDb((db) => db.run(
    "CREATE TRIGGER no_close BEFORE INSERT ON seat_closed BEGIN SELECT RAISE(ABORT, 'close failed'); END",
  ));
  assert.throws(() => marker(), /close failed/);
  const rows = withDb((db) => db.all("SELECT msg_id FROM mailbox_rows WHERE row_json LIKE '%LOKA-DONE%'"));
  assert.deepEqual(rows, [], 'the marker insert was rolled back with the close');
  assert.deepEqual(withDb((db) => rolesForSession(db, SID)).sort(), ['lane-one', 'lane-two'], 'and the roles are still held');
});
