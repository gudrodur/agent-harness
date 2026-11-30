// A seat that sent its LOKA-DONE marker is closed, and the closure used to be
// permanent until the 14-day sweep: a session resumed after a reboot keeps its
// id, so its role claim was refused for good. The claim now reopens the seat,
// and only on a proven resume: a beacon of the SAME session whose host process
// is verified, was found by a proof that names the process itself (self, argv or
// launch), and started strictly after the marker. A later tick proves nothing,
// since the process that sent the marker keeps ticking.
//
// In-process, against a fake /proc (tests/helpers/fake-proc.mjs). The command
// line cases are in tests/loka-release.test.mjs.
//
// Run: node --test tests/seat-resume.test.mjs
import './helpers/isolate-setup.mjs';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { makeFakeProc } from './helpers/fake-proc.mjs';

const P = await import('../lib/presence.mjs');
const R = await import('../lib/seat-roles.mjs');
const M = await import('../lib/agent-mailbox.mjs');
const { openStore, pruneRetention, RETENTION_MS } = await import('../lib/store.mjs');
const { finishedVerdict } = await import('../bin/seat-finished.mjs');
const { lokaMarker } = await import('../lib/loka-marker.mjs');

const INJECT = fileURLToPath(new URL('../hooks/claude/mailbox-inject.mjs', import.meta.url));
const S = 'ses_resume_0001';
const O = 'ses_other_0002';
const CWD = '/r/x';
const MIN = 60_000;
const SEC = 1000;

let tmp, proc, dbPath, T0;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seat-resume-'));
  dbPath = path.join(tmp, 'state.db');
  process.env.AGENT_SWITCHBOARD_DB = dbPath;
  proc = makeFakeProc({ bootId: 'boot-1' });
  process.env.AGENT_MAILBOX_PROC_DIR = proc.dir;
  // The marker's own timestamp, on a 10 ms boundary like a start time read from /proc.
  T0 = Math.floor((Date.now() - 10 * MIN) / 10) * 10;
});
afterEach(() => {
  delete process.env.AGENT_SWITCHBOARD_DB;
  delete process.env.AGENT_MAILBOX_PROC_DIR;
  proc.destroy();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const withDb = (fn) => {
  const db = openStore(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
// The beacon a session's hook writes: a host named by pid and start, found by `proof`.
const host = (sessionId, pid, startMs, { proof = 'argv', comm = 'claude', cwd = CWD } = {}) => {
  const id = proc.add(pid, { comm, start: proc.ticksAt(startMs), argv: [comm] });
  P.recordPresence({ sessionId, cwd, mailbox: true, host: { pid: id.pid, start: id.start }, hostProof: proof });
  return id;
};
const hold = (role, sessionId = S, extra = {}) => withDb((db) => R.claimRole(db, { role, sessionId, cwd: CWD, ...extra }));
const closeAt = (ts, sessionId = S, markerId = 'm-1') => withDb((db) => R.closeSeat(db, { sessionId, markerId, now: ts }));
// The columns a store written before the reopen rule lacks read as null here.
const closedRow = (sessionId = S) => withDb((db) => ({ reopened_at: null, reopen_proof: null, ...db.get('SELECT * FROM seat_closed WHERE session_id = ?', sessionId) }));
const heldBy = (sessionId = S) => withDb((db) => R.rolesForSession(db, sessionId));
const refused = (e) => e?.code === R.SEAT_CLOSED;
// A seat that held a role, finished at T0 and has an old process that started an hour before.
const finishedSeat = () => {
  hold('lead');
  host(S, 100, T0 - 60 * MIN);
  closeAt(T0);
};

// ---- the proof -------------------------------------------------------------

test('1. a resumed session (argv proof, host started after the marker) claims its role back', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  const lines = [];
  assert.equal(M.claimRoleFromEnv({ sessionId: S, cwd: CWD, role: 'lead', stderr: { write: (s) => lines.push(s) } }), 'lead');
  assert.deepEqual(heldBy(), ['lead']);
  const row = closedRow();
  assert.ok(row.reopened_at > T0, 'reopened_at is set');
  assert.match(row.reopen_proof, /argv/);
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], /reopened/);
  assert.equal(withDb((db) => R.seatClosed(db, S)), null, 'the seat no longer reads as closed');
});

test('1b. the proofs that name the process itself reopen: self, argv and launch', () => {
  assert.deepEqual([...R.RESUME_PROOFS].sort(), ['argv', 'launch', 'self']);
  for (const [i, proof] of ['self', 'argv', 'launch'].entries()) {
    const sid = `${S}-${proof}`;
    withDb((db) => R.closeSeat(db, { sessionId: sid, now: T0 }));
    host(sid, 300 + i, T0 + 60 * SEC, { proof, cwd: `/r/${proof}` });
    const holder = withDb((db) => R.claimRole(db, { role: `lead-${proof}`, sessionId: sid }));
    assert.equal(holder.reopened.hostProof, proof);
  }
});

test('2. a resumed Claude seat claims AGENT_SEAT_ROLE on its first prompt, after one hook run', async () => {
  finishedSeat();
  const sessions = path.join(tmp, 'sessions');
  fs.mkdirSync(sessions);
  const child = spawn(process.execPath, [INJECT], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: isolatedEnv({
      AGENT_SWITCHBOARD_DB: dbPath, AGENT_MAILBOX_PROC_DIR: proc.dir, CLAUDE_SESSIONS_DIR: sessions,
      AGENT_SWITCHBOARD_HOST_PROBE: 'on', AGENT_SEAT_ROLE: 'lead', HOME: tmp,
    }),
  });
  let stderr = '';
  child.stderr.on('data', (c) => (stderr += c));
  child.stdout.resume();
  // The hook runs under the new Claude process: the fake /proc names the hook's own pid as that
  // process, started after the marker, and its session record names the session. The hook has
  // not read its stdin yet, so the process table is complete before it looks.
  proc.add(child.pid, { comm: 'claude', start: proc.ticksAt(T0 + 60 * SEC), argv: ['claude', '--resume', S] });
  fs.writeFileSync(path.join(sessions, `${child.pid}.json`), JSON.stringify({ sessionId: S }));
  child.stdin.end(JSON.stringify({ session_id: S, cwd: CWD }));
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  assert.deepEqual(heldBy(), ['lead'], `the first prompt claimed the role: ${stderr}`);
  assert.match(stderr, /reopened/);
});

test('3. a beacon whose host started before the marker does not reopen, and the message says so', () => {
  finishedSeat();
  host(S, 200, T0 - 30 * SEC);
  assert.throws(() => hold('lead'), (e) => refused(e) && /resume is not proven/.test(e.message) && /LOKA-DONE/.test(e.message));
  assert.equal(closedRow().reopened_at, null);
});

test('3b. a host that started in the same instant as the marker is not later than it', () => {
  finishedSeat();
  host(S, 200, T0);
  assert.throws(() => hold('lead'), refused);
});

test('4. a tick after the marker from the process that sent it does not reopen', () => {
  finishedSeat();
  // The process that sent the marker (pid 100, started an hour before) keeps ticking.
  P.recordPresence({ sessionId: S, cwd: CWD, mailbox: true, host: { pid: 100, start: proc.ticksAt(T0 - 60 * MIN) }, hostProof: 'self', now: T0 + 5 * MIN });
  assert.throws(() => hold('lead'), refused);
  assert.equal(closedRow().reopened_at, null);
});

test('5. a host that is dead, has its pid reused or is on another boot does not reopen', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  proc.remove(200);
  assert.throws(() => hold('lead'), refused, 'dead');
  proc.reuse(200, proc.ticksAt(T0 + 120 * SEC));
  assert.throws(() => hold('lead'), refused, 'pid reused');
  assert.equal(closedRow().reopened_at, null);
});

test('5b. a host recorded on another boot does not reopen', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  proc.setBoot('boot-2');
  assert.throws(() => hold('lead'), refused);
  assert.equal(closedRow().reopened_at, null);
});

test('6. a created-proof beacon, a host-less tick and a writer-only row do not reopen', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC, { proof: 'created' });
  assert.throws(() => hold('lead'), refused, 'created');
  // No host at all: a tick with nothing bound.
  P.recordPresence({ sessionId: S, cwd: '/r/none', mailbox: true, host: null });
  assert.throws(() => hold('lead'), refused, 'host-less');
  // A writer (a server draining the mailbox) with no host, started after the marker.
  const w = proc.add(400, { comm: 'opencode', start: proc.ticksAt(T0 + 90 * SEC), argv: ['opencode', 'serve'] });
  P.recordPresence({ sessionId: S, cwd: '/r/writer', mailbox: true, host: null, writer: { pid: w.pid, start: w.start } });
  assert.throws(() => hold('lead'), refused, 'writer-only');
  assert.equal(closedRow().reopened_at, null);
});

test("7. another session's fresh beacon does not reopen this one", () => {
  finishedSeat();
  host(O, 200, T0 + 60 * SEC);
  assert.throws(() => hold('lead'), refused);
});

// ---- the roles after a reopen ----------------------------------------------

test('9. after a reopen the role has a live holder: another session is refused it by the live-holder check', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  hold('lead');
  host(O, 201, T0 + 70 * SEC, { cwd: '/r/o' });
  const live = withDb((db) => M.liveRoleHolder(db, 'lead', { sessionId: O }));
  assert.equal(live?.session_id, S);
});

test('10. a free role of a closed seat is taken by another session with no flag', () => {
  finishedSeat();
  assert.equal(withDb((db) => M.liveRoleHolder(db, 'lead', { sessionId: O })), null);
  assert.equal(withDb((db) => R.claimRole(db, { role: 'lead', sessionId: O })).session_id, O);
});

// ---- the marker after a reopen ---------------------------------------------

const resumeAndHold = (pid, startMs, now) => {
  host(S, pid, startMs);
  return withDb((db) => R.claimRole(db, { role: 'lead', sessionId: S, now }));
};

test('11. a close on the old marker does not re-close a reopened seat; the verdict stays holds-role', () => {
  hold('lead');
  const markerRow = {
    id: 'm-old', ts: new Date(T0).toISOString(), from: M.recipientKey({ cwd: CWD, sessionId: S }),
    to: 'role:lead', priority: 'now', text: lokaMarker(S),
  };
  withDb((db) => db.run(
    'INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)',
    'role-lead', 'message', markerRow.id, markerRow.ts, JSON.stringify(markerRow),
  ));
  closeAt(T0, S, 'm-old');
  const t1 = T0 + 5 * MIN;
  resumeAndHold(200, T0 + 60 * SEC, t1);
  // What `seat-finished check` and a replayed marker both do with the old marker.
  const verdict = withDb((db) => finishedVerdict(db, { sessionId: S, sinceMs: 0, transcript: null }));
  assert.deepEqual(verdict, { finished: false, reason: 'holds-role' });
  const ended = closeAt(T0, S, 'm-old');
  assert.deepEqual(ended.ended, [], 'the old marker ended nothing');
  assert.deepEqual(heldBy(), ['lead'], 'the role is still held');
  assert.equal(closedRow().reopened_at, t1);
  assert.equal(closedRow().ts, T0, 'the old marker did not move the closure');
  // A marker AT the seat's own marker is the old one too.
  assert.deepEqual(closeAt(T0, S, 'm-same').ended, []);
  assert.deepEqual(heldBy(), ['lead']);
});

test('a marker stamped before the reopen but later than the old marker is real: it closes the seat', () => {
  hold('lead');
  host(S, 100, T0 - 60 * MIN);
  closeAt(T0, S, 'm-1');
  const t1 = T0 + 5 * MIN;
  resumeAndHold(200, T0 + 60 * SEC, t1);
  // Stamped 50 ms before the reopen, committed after it.
  const ended = closeAt(t1 - 50, S, 'm-2');
  assert.deepEqual(ended.ended, ['lead'], 'its roles are released');
  assert.equal(ended.ignored, undefined);
  assert.deepEqual(heldBy(), []);
  assert.notEqual(withDb((db) => R.seatClosed(db, S)), null, 'the seat reads as closed');
  assert.equal(closedRow().ts, t1 - 50);
  assert.equal(closedRow().marker_id, 'm-2');
  assert.equal(closedRow().reopened_at, null);
});

test('a replayed old marker after a newer close does not rewind the closure', () => {
  finishedSeat();
  const t1 = T0 + 5 * MIN;
  const t3 = T0 + 10 * MIN;
  resumeAndHold(200, T0 + MIN, t1); // the resumed process, started a minute after the first marker
  closeAt(t3, S, 'm-3'); // it finished: the newer marker closes the seat again
  assert.equal(closedRow().ts, t3);
  const replay = closeAt(T0, S, 'm-1'); // the first marker, seen again
  assert.deepEqual(replay.ended, []);
  assert.equal(replay.ignored, true);
  const row = closedRow();
  assert.equal(row.ts, t3, 'ts did not move back');
  assert.equal(row.marker_id, 'm-3');
  // The process that sent the newer marker started before it: it must not prove a resume.
  assert.throws(() => hold('lead'), refused);
  assert.equal(closedRow().reopened_at, null);
});

test('the upsert itself is monotonic: a lower ts never replaces a higher one', () => {
  closeAt(T0 + 10 * MIN, S, 'm-3');
  withDb((db) => db.run(
    `INSERT INTO seat_closed (session_id, ts, marker_id, reopened_at, reopen_proof) VALUES (?, ?, ?, NULL, NULL)
     ON CONFLICT (session_id) DO UPDATE SET ts = MAX(seat_closed.ts, excluded.ts)`,
    S, T0, 'm-1',
  ));
  assert.equal(closedRow().ts, T0 + 10 * MIN);
  // The same race through closeSeat: two closers read the row before either wrote.
  const store = openStore(dbPath);
  try {
    const stale = { ...R.seatCloseRecord(store, S), ts: 0, reopened_at: null };
    const original = store.get;
    store.get = (sql, ...p) => (/FROM seat_closed WHERE session_id/.test(sql) ? stale : original(sql, ...p));
    R.closeSeat(store, { sessionId: S, markerId: 'm-old', now: T0 });
    store.get = original;
  } finally {
    store.close();
  }
  assert.equal(closedRow().ts, T0 + 10 * MIN, 'a closer that read a stale row cannot rewind the marker');
  assert.equal(closedRow().marker_id, 'm-3');
});

// ---- the claim is one transaction ------------------------------------------

test('a marker committed between the reopen and the role insert cannot leave a closed seat holding a role', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  const saved = process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS;
  process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS = '50';
  const claimer = openStore(dbPath);
  const other = openStore(dbPath); // another process: the one that records the marker
  let injected = null;
  try {
    const db = {
      ...claimer,
      run: (sql, ...p) => {
        if (/INSERT INTO seat_roles/.test(sql) && injected === null) {
          injected = 'ran';
          try {
            R.closeSeat(other, { sessionId: S, markerId: 'm-2', now: Date.now() + 1000 });
            injected = 'committed';
          } catch (e) {
            injected = `blocked: ${e.message}`;
          }
        }
        return claimer.run(sql, ...p);
      },
    };
    R.claimRole(db, { role: 'lead', sessionId: S });
  } finally {
    claimer.close();
    other.close();
    if (saved === undefined) delete process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS;
    else process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS = saved;
  }
  assert.match(injected, /^blocked/, 'the marker waits for the claim; it cannot land in between');
  const closed = withDb((db) => R.seatClosed(db, S));
  assert.ok(closed == null || heldBy().length === 0, 'a closed seat holds no role');
});

test('the first close of a session is one transaction: a claim committed between the role delete and the closure cannot survive it', () => {
  hold('lead');
  const saved = process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS;
  process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS = '50';
  const closer = openStore(dbPath);
  const other = openStore(dbPath); // the seat's own process, claiming a role as the marker is recorded
  let injected = null;
  let ended;
  try {
    const db = {
      ...closer,
      run: (sql, ...p) => {
        if (/INSERT INTO seat_closed/.test(sql) && injected === null) {
          injected = 'ran';
          try {
            R.claimRole(other, { role: 'late-lane', sessionId: S });
            injected = 'committed';
          } catch (e) {
            injected = `blocked: ${e.message}`;
          }
        }
        return closer.run(sql, ...p);
      },
    };
    ended = R.closeSeat(db, { sessionId: S, markerId: 'm-1', now: T0 });
  } finally {
    closer.close();
    other.close();
    if (saved === undefined) delete process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS;
    else process.env.AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS = saved;
  }
  assert.deepEqual(ended.ended, ['lead']);
  assert.match(injected, /^blocked/, 'the claim waits for the close; it cannot land in between');
  assert.notEqual(withDb((db) => R.seatClosed(db, S)), null, 'the seat is closed');
  assert.deepEqual(heldBy(), [], 'a closed seat holds no role');
});

test('a refused claim says a resume is not proven and cites the marker row as it is now', () => {
  finishedSeat();
  closeAt(T0 + 2 * MIN, S, 'm-2');
  let err;
  try { hold('lead'); } catch (e) { err = e; }
  assert.ok(refused(err));
  assert.match(err.message, /a resume is not proven$/);
  assert.ok(err.message.includes(new Date(T0 + 2 * MIN).toISOString()), err.message);
});

test('12. a new marker after a reopen closes the seat again, and a host between the two markers is refused', () => {
  finishedSeat();
  const t1 = T0 + 5 * MIN;
  resumeAndHold(200, T0 + 60 * SEC, t1);
  const t2 = T0 + 8 * MIN;
  const ended = closeAt(t2, S, 'm-2');
  assert.deepEqual(ended.ended, ['lead'], 'the roles are released');
  const row = closedRow();
  assert.equal(row.ts, t2);
  assert.equal(row.reopened_at, null);
  assert.equal(row.reopen_proof, null);
  // A host that started between the two markers: after the first, before the second.
  host(S, 201, T0 + 7 * MIN);
  assert.throws(() => hold('lead'), refused);
});

test('13. two resumes in a row each need their own proof', () => {
  finishedSeat();
  resumeAndHold(200, T0 + 60 * SEC, T0 + 5 * MIN);
  closeAt(T0 + 8 * MIN, S, 'm-2');
  // The first resume's process is still alive and still ticking: it sent the second marker.
  assert.throws(() => hold('lead'), refused, 'the old resume is not a new proof');
  host(S, 202, T0 + 9 * MIN);
  assert.deepEqual(hold('lead') && heldBy(), ['lead'], 'a process after the second marker is');
  assert.ok(closedRow().reopened_at > T0 + 8 * MIN);
});

test('14. a second claim after a reopen, with no marker in between, needs no new proof', () => {
  finishedSeat();
  resumeAndHold(200, T0 + 60 * SEC, T0 + 5 * MIN);
  withDb((db) => R.releaseRole(db, { role: 'lead', sessionId: S }));
  proc.remove(200); // the resumed process is gone
  assert.equal(withDb((db) => R.claimRole(db, { role: 'other-lane', sessionId: S })).role, 'other-lane');
  assert.equal(closedRow().reopened_at, T0 + 5 * MIN, 'reopened once');
});

test('15. a reopen clears the refusal latch, so a later close says why again', () => {
  finishedSeat();
  const lines = [];
  const stderr = { write: (s) => lines.push(s) };
  assert.equal(M.claimRoleFromEnv({ sessionId: S, role: 'lead', stderr }), null);
  assert.equal(lines.length, 1);
  assert.equal(M.claimRoleFromEnv({ sessionId: S, role: 'lead', stderr }), null);
  assert.equal(lines.length, 1, 'once, while the seat stays closed');
  host(S, 200, T0 + 60 * SEC);
  assert.equal(M.claimRoleFromEnv({ sessionId: S, role: 'lead', stderr }), 'lead');
  assert.equal(withDb((db) => db.get('SELECT * FROM seat_claim_refusals WHERE session_id = ?', S)), undefined);
  lines.length = 0;
  closeAt(Date.now() + 1000, S, 'm-2');
  assert.equal(M.claimRoleFromEnv({ sessionId: S, role: 'lead', stderr }), null);
  assert.equal(lines.length, 1, 'the second close says why again');
  assert.match(lines[0], /was not claimed/);
});

test('a reopen judged against an old marker does not reopen a seat closed again since', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  const proof = withDb((db) => R.resumeProof(db, { sessionId: S, closed: R.seatCloseRecord(db, S), probe: P.createProbe(), now: Date.now() }));
  assert.ok(proof, 'the proof holds against the first marker');
  closeAt(T0 + 2 * MIN, S, 'm-2'); // a second marker lands before the update
  assert.equal(withDb((db) => R.reopenSeat(db, { sessionId: S, proof, now: Date.now() })), false);
  assert.equal(closedRow().reopened_at, null);
});

// ---- retention and schema --------------------------------------------------

test('16. retention keeps a recently reopened row whose ts is old', () => {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const store = openStore(dbPath);
  try {
    const put = (sid, ts, reopened) => store.run('INSERT INTO seat_closed (session_id, ts, marker_id, reopened_at, reopen_proof) VALUES (?, ?, ?, ?, ?)', sid, ts, null, reopened, reopened == null ? null : 'argv:1');
    put('old-reopened-recent', now - 20 * day, now - 1 * day);
    put('old-reopened-old', now - 20 * day, now - 15 * day);
    put('old-closed', now - 20 * day, null);
    put('fresh-closed', now - 1 * day, null);
    pruneRetention(store, { now });
    const left = store.all('SELECT session_id FROM seat_closed ORDER BY session_id').map((r) => r.session_id);
    assert.deepEqual(left, ['fresh-closed', 'old-reopened-recent']);
    assert.ok(RETENTION_MS === 14 * day);
  } finally {
    store.close();
  }
});

test('17. opening an old-schema store adds the columns, and its row still reads as closed', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(dbPath);
  old.exec('CREATE TABLE seat_closed (session_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, marker_id TEXT)');
  old.prepare('INSERT INTO seat_closed (session_id, ts, marker_id) VALUES (?, ?, ?)').run(S, T0, 'm-old');
  old.close();
  const store = openStore(dbPath);
  try {
    const cols = store.all('PRAGMA table_info(seat_closed)').map((c) => c.name);
    assert.ok(cols.includes('reopened_at') && cols.includes('reopen_proof'), cols.join(','));
    assert.equal(R.seatClosed(store, S)?.marker_id, 'm-old');
    assert.throws(() => R.claimRole(store, { role: 'lead', sessionId: S }), refused);
  } finally {
    store.close();
  }
  openStore(dbPath).close(); // a second open finds the columns and adds nothing
});

// ---- the clock helpers -----------------------------------------------------

test('bootTimeMs reads btime from the proc dir, and hostStartMs adds the start ticks', () => {
  proc.setBtime(1_780_000_000);
  assert.equal(P.bootTimeMs({ procDir: proc.dir }), 1_780_000_000_000);
  const probe = P.createProbe();
  assert.equal(probe.btimeMs(), 1_780_000_000_000);
  const beacon = { bootId: 'boot-1', hostPid: 5, hostStart: 12_345 };
  assert.equal(P.hostStartMs(beacon, probe), 1_780_000_000_000 + 123_450);
});

test('hostStartMs is null on another boot, with no btime and with no host', () => {
  const probe = P.createProbe();
  assert.equal(P.hostStartMs({ bootId: 'boot-other', hostPid: 5, hostStart: 10 }, probe), null);
  assert.equal(P.hostStartMs({ bootId: 'boot-1' }, probe), null);
  fs.rmSync(path.join(proc.dir, 'stat'));
  assert.equal(P.bootTimeMs({ procDir: proc.dir }), null);
  assert.equal(P.hostStartMs({ bootId: 'boot-1', hostPid: 5, hostStart: 10 }, P.createProbe()), null);
});

test('the probe reads btime once', () => {
  const probe = P.createProbe();
  const first = probe.btimeMs();
  fs.rmSync(path.join(proc.dir, 'stat'));
  assert.equal(probe.btimeMs(), first);
});

test('with no /proc the seat stays closed: no boot id, no proof', () => {
  finishedSeat();
  host(S, 200, T0 + 60 * SEC);
  proc.destroy();
  assert.throws(() => hold('lead'), refused);
});
