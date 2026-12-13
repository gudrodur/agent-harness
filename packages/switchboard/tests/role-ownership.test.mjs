// Tests for role ownership and idle seats:
// a live seat never loses a role silently (--claim-role exit 11, --take-over
// notifies), an idle seat (past the presence TTL, no pid, kitty window open
// running an agent) stays listed and addressable, and the claim nudge states the
// <repo>-<purpose> convention.
//
// Run: node --test tests/role-ownership.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { recordPresence, PRESENCE_STALE_MS } from '../lib/presence.mjs';
import { recipientKey, readUnacked, claimNudge, idleBeacons, agentWindowIds } from '../lib/agent-mailbox.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));

// The holder window the kitty fixture in before() opens. A refusal names it, so a test
// reads it from here: the public leak guard treats a spelled window number as a seat.
const HOLDER_WINDOW = 420;

let tmp, dbPath, kittyStub, kittySendStub, argvFile, procDir;
const childEnv = (extra = {}) =>
  isolatedEnv({
    AGENT_SWITCHBOARD_DB: dbPath,
    AGENT_MAILBOX_KITTY: kittyStub,
    AGENT_SEND_KITTY_SEND: kittySendStub,
    AGENT_SEND_VERBOSE: '1',
    AGENT_MAILBOX_PROC_DIR: procDir,
    ...extra,
  });
const send = (args, extra = {}) =>
  spawnSync('node', [SEND, ...args], { encoding: 'utf-8', env: childEnv(extra), timeout: 30_000 });
const beacon = (sessionId, cwd, extra = {}) => recordPresence({ sessionId, cwd, mailbox: true, ...extra });
const idleBeacon = (sessionId, cwd, minutes, extra = {}) =>
  // A Claude Code row: no pid and no host identity, so its parked state rests
  // on the window rule (open window running an agent).
  beacon(sessionId, cwd, { now: Date.now() - minutes * 60_000, ...extra });
const deadPid = () => spawnSync('node', ['-e', '0']).pid;
const roles = () => import('../lib/seat-roles.mjs');
const withDb = async (fn) => {
  const { openStore } = await import('../lib/store.mjs');
  const db = openStore(dbPath);
  try { return await fn(db); } finally { db.close(); }
};
const who = () => JSON.parse(send(['--who', '--json']).stdout);

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roleown-'));
  dbPath = path.join(tmp, 'state.db');
  process.env.AGENT_SWITCHBOARD_DB = dbPath;
  const ls = path.join(tmp, 'ls.json');
  // Windows 400-499 are open; 999 is deliberately absent (closed).
  fs.writeFileSync(ls, JSON.stringify([{ tabs: [{ title: 'tab', windows: [
    { id: 410, title: 'idle seat', pid: 1, cwd: '/r/idle' },
    { id: 411, title: 'dead pid seat', pid: 1, cwd: '/r/deadpid' },
    { id: HOLDER_WINDOW, title: 'holder', pid: 1, cwd: '/r/holder' },
    { id: 430, title: 'claimer', pid: 1, cwd: '/r/claimer' },
  ] }] }]));
  kittyStub = path.join(tmp, 'kitty');
  fs.writeFileSync(kittyStub, `#!/usr/bin/env bash\n[ "$1" = "@" ] && [ "$2" = "ls" ] && cat ${JSON.stringify(ls)}\nexit 0\n`, { mode: 0o755 });
  argvFile = path.join(tmp, 'ks-argv');
  kittySendStub = path.join(tmp, 'kitty-send');
  fs.writeFileSync(kittySendStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(argvFile)}\nexit 0\n`, { mode: 0o755 });
  process.env.AGENT_MAILBOX_KITTY = kittyStub;
  // Fake /proc: windows 410, 420, 430 run an agent; 411 runs only a shell.
  procDir = path.join(tmp, 'proc');
  const proc = (pid, comm, win) => {
    fs.mkdirSync(path.join(procDir, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(procDir, String(pid), 'comm'), `${comm}\n`);
    fs.writeFileSync(path.join(procDir, String(pid), 'environ'), `HOME=/h\0KITTY_WINDOW_ID=${win}\0`);
  };
  proc(101, 'claude', 410);
  proc(102, 'bash', 411);
  proc(103, 'pi', 420);
  proc(104, 'claude', 430);
  proc(105, 'bash', 410);
  process.env.AGENT_MAILBOX_PROC_DIR = procDir;
});
after(() => {
  delete process.env.AGENT_SWITCHBOARD_DB;
  delete process.env.AGENT_MAILBOX_KITTY;
  delete process.env.AGENT_MAILBOX_PROC_DIR;
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('an idle seat (no pid, window open with an agent) stays listed, marked idle <N>m', () => {
  idleBeacon('idle-1', '/r/idle', 45, { windowId: 410 });
  assert.ok(45 * 60_000 > PRESENCE_STALE_MS);
  const seat = who().find((s) => s.sessionId === 'idle-1');
  assert.ok(seat, 'idle seat listed');
  assert.equal(seat.idleMinutes, 45);
  assert.equal(seat.windowId, 410);
  assert.equal(seat.state, 'legacy-idle');
  assert.equal(seat.verified, false);
  assert.match(send(['--who']).stdout, /idle-1\b.*idle 45m \(unverified\)/);
});

test('a dead writer pid or a closed window is not listed', () => {
  idleBeacon('deadpid-1', '/r/deadpid', 45, { windowId: 411, pid: deadPid() });
  idleBeacon('closed-1', '/r/closed', 45, { windowId: 999 });
  const ids = who().map((s) => s.sessionId);
  assert.ok(!ids.includes('deadpid-1'), 'dead pid');
  assert.ok(!ids.includes('closed-1'), 'closed window');
});

test('a window running only a shell is not an idle seat, even with the window open', () => {
  idleBeacon('shell-1', '/r/deadpid', 45, { windowId: 411 });
  assert.ok(!who().some((s) => s.sessionId === 'shell-1'));
});

test('agentWindowIds: agent windows found in one scan; unreadable procDir is null; idleBeacons treats null as not idle', () => {
  assert.deepEqual([...agentWindowIds({ procDir })].sort(), [410, 420, 430]);
  assert.equal(agentWindowIds({ procDir: path.join(tmp, 'no-such-proc') }), null);
  const wins = [{ id: 410, cwd: '/r/idle' }, { id: 411, cwd: '/r/deadpid' }];
  assert.ok(idleBeacons({ wins, agentWindows: new Set([410]) }).some((b) => b.sessionId === 'idle-1'));
  assert.deepEqual(idleBeacons({ wins, agentWindows: null }), []);
  assert.ok(!idleBeacons({ wins, agentWindows: new Set([420]) }).some((b) => b.sessionId === 'idle-1'));
});

test('an unreadable /proc lists no idle seat and a send to it is not typed as idle', () => {
  const r = send(['--who', '--json'], { AGENT_MAILBOX_PROC_DIR: path.join(tmp, 'no-such-proc') });
  assert.ok(!JSON.parse(r.stdout).some((s) => s.idleMinutes != null));
});

test('a live seat in the same window supersedes the idle beacon of its predecessor', () => {
  idleBeacon('old-occupant', '/r/claimer', 60, { windowId: 430 });
  beacon('new-occupant', '/r/claimer', { windowId: 430 });
  const ids = who().map((s) => s.sessionId);
  assert.ok(ids.includes('new-occupant'));
  assert.ok(!ids.includes('old-occupant'));
});

test('another seat writing presence does not delete an idle beacon', () => {
  beacon('writer-1', '/r/holder', { windowId: 420 });
  assert.ok(who().some((s) => s.sessionId === 'idle-1'), 'idle seat survives a neighbour write');
});

test('a send to an idle seat says so, types to wake it, and keeps kitty-send exit passthrough', () => {
  fs.rmSync(argvFile, { force: true });
  const r = send(['--to', '410', '--text', 'wake up']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /seat idle 45m, typing to wake it, falling back to kitty-send/);
  assert.doesNotMatch(r.stderr, /no mailbox consumer/);
  const argv = fs.readFileSync(argvFile, 'utf-8').split('\n');
  assert.ok(argv.includes('410') && argv.includes('wake up'));
});

// --queue to a seat idle past the presence window goes through the same typing
// proof as every other queued send: a half-typed draft is never appended to.
const idleQueueSend = (screenText, status = 'idle', text = 'queued for an idle seat', extraEnv = {}) => {
  const sessDir = path.join(tmp, 'idle-queue-sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, '4343.json'), JSON.stringify({ sessionId: 'idle-1', cwd: '/r/idle', status }));
  const screen = path.join(tmp, 'idle-queue-screen');
  fs.writeFileSync(screen, screenText);
  const proofKitty = path.join(tmp, 'kitty-idle-proof');
  fs.writeFileSync(proofKitty, [
    '#!/usr/bin/env bash',
    `if [ "$2" = "get-text" ]; then cat ${JSON.stringify(screen)}; exit 0; fi`,
    `printf '%s' '[{"tabs":[{"windows":[{"id":410,"title":"idle seat","cwd":"/r/idle","foreground_processes":[{"pid":4343,"cmdline":["claude"]}]}]}]}]'`,
    '',
  ].join('\n'), { mode: 0o755 });
  fs.rmSync(argvFile, { force: true });
  const r = send(['--to', '410', '--queue', '--text', text], { AGENT_MAILBOX_KITTY: proofKitty, CLAUDE_SESSIONS_DIR: sessDir, ...extraEnv });
  return { r, typed: fs.existsSync(argvFile) ? fs.readFileSync(argvFile, 'utf-8').split('\n') : null };
};
const IDLE_KEY = recipientKey({ cwd: '/r/idle', sessionId: 'idle-1' });
test('--queue to a seat idle past 20 minutes is never typed onto a half-typed draft', () => {
  const before = readUnacked(IDLE_KEY, {}).length;
  const { r, typed } = idleQueueSend('● Done.\n────────\n❯ half a thought\n────────\n');
  assert.equal(typed, null, `kitty-send must not run: ${r.stderr}`);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /not typed.*composer holds text/);
  assert.equal(readUnacked(IDLE_KEY, {}).length, before + 1, 'the row stays queued for the seat');
});
test('--queue to a seat idle past 20 minutes is never typed over a multi-line draft', () => {
  const { r, typed } = idleQueueSend('● Done.\n────────\n❯ \n  second line\n────────\n');
  assert.equal(typed, null, r.stderr);
  assert.match(r.stderr, /composer holds text/);
});
test('--queue "/compact now" to a seat idle past 20 minutes is queued for the seat, never typed as a command', () => {
  const before = readUnacked(IDLE_KEY, {}).length;
  const { r, typed } = idleQueueSend('● Done.\n────────\n❯ \n────────\n', 'idle', '/compact now');
  assert.equal(typed, null, `kitty-send must not run: ${r.stderr}`);
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /not typed.*starts with "\//);
  assert.equal(readUnacked(IDLE_KEY, {}).length, before + 1, 'the row stays queued for the seat');
});
test('--queue to a seat idle past 20 minutes is refused when its record is not idle', () => {
  const { r, typed } = idleQueueSend('● Done.\n────────\n❯ \n────────\n', 'waiting');
  assert.equal(typed, null, r.stderr);
  assert.match(r.stderr, /status waiting/);
});
test('--queue to a seat idle past 20 minutes with a proven empty composer is typed', () => {
  const { r, typed } = idleQueueSend('● Done.\n────────\n❯ \n────────\n');
  assert.ok(typed?.includes('--wait-idle') && !typed.includes('--queue') && typed.includes('410'), `argv: ${typed}`);
});

// The fallback runs kitty-send in the foreground, so a late refusal (exit 11) from
// its own proof reaches the sender: the row is queued for the seat, never lost
// behind a "do not resend" for a detached waiter that then refuses.
test('--queue to a seat idle past 20 minutes: a late kitty-send refusal (exit 11) queues the text for the seat', () => {
  const stub = path.join(tmp, 'kitty-send-refuses');
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nexit 11\n', { mode: 0o755 });
  const before = readUnacked(IDLE_KEY, {}).length;
  const { r } = idleQueueSend('● Done.\n────────\n❯ \n────────\n', 'idle', 'late refusal text', { AGENT_SEND_KITTY_SEND: stub });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /kitty-send exit 11 sent nothing.*queued/);
  assert.equal(readUnacked(IDLE_KEY, {}).length, before + 1, 'the row is queued for the seat');
});

test('a send to a role whose holder is idle wakes the holder window instead of queueing', async () => {
  const { claimRole } = await roles();
  await withDb((db) => claimRole(db, { role: 'idle-role', sessionId: 'idle-1', cwd: '/r/idle', windowId: 410 }));
  const r = send(['--to', 'role:idle-role', '--text', 'hello idle role']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /seat idle 45m, typing to wake it/);
  assert.equal(readUnacked('role:idle-role', {}).length, 0);
});

// A role holder whose beacon says no mailbox consumer: a session whose mailbox
// library did not load writes exactly this shape. Its mailbox key is known, so
// a message that cannot be typed is parked there, never reported as not sent.
const kittySendDown = () => {
  const stub = path.join(tmp, 'kitty-send-down');
  fs.writeFileSync(stub, '#!/usr/bin/env bash\nexit 12\n', { mode: 0o755 });
  return stub;
};
test('a role holder with a window and no mailbox flag parks the row in its own mailbox (exit 3)', async () => {
  const { claimRole } = await roles();
  beacon('flagoff-1', '/r/flagoff', { windowId: 420, mailbox: false });
  await withDb((db) => claimRole(db, { role: 'flagoff-window', sessionId: 'flagoff-1', cwd: '/r/flagoff', windowId: 420 }));
  const key = recipientKey({ cwd: '/r/flagoff', sessionId: 'flagoff-1' });
  const r = send(['--to', 'role:flagoff-window', '--text', 'flag off hello'], { AGENT_SEND_KITTY_SEND: kittySendDown() });
  assert.equal(r.status, 3, r.stderr);
  const rows = readUnacked(key, {});
  assert.equal(rows.length, 1, `one row for the holder's key: ${r.stderr}`);
  assert.equal(rows[0].text, 'flag off hello');
  assert.doesNotMatch(r.stderr, /nothing is queued/);
});

test('a role holder with no mailbox flag and no window at all also parks the row (exit 3)', async () => {
  // No window: the old code died at "has no kitty window to fall back to".
  const { claimRole } = await roles();
  beacon('flagoff-2', '/r/flagoff2', { mailbox: false });
  await withDb((db) => claimRole(db, { role: 'flagoff-nowindow', sessionId: 'flagoff-2', cwd: '/r/flagoff2' }));
  const key = recipientKey({ cwd: '/r/flagoff2', sessionId: 'flagoff-2' });
  const r = send(['--to', 'role:flagoff-nowindow', '--text', 'nowhere to type'], { AGENT_SEND_KITTY_SEND: kittySendDown() });
  assert.equal(r.status, 3, r.stderr);
  const rows = readUnacked(key, {});
  assert.equal(rows.length, 1, `one row for the holder's key: ${r.stderr}`);
  assert.equal(rows[0].text, 'nowhere to type');
  assert.match(r.stderr, /no kitty window to fall back to/);
});

test('--claim-role refuses a live holder: exit 11, names the window, holder unchanged', async () => {
  const holderWindow = 420;
  const claimerWindow = 430;
  const { claimRole, roleHolder } = await roles();
  beacon('holder-live', '/r/holder', { windowId: holderWindow });
  await withDb((db) => claimRole(db, { role: 'proj-lead', sessionId: 'holder-live', cwd: '/r/holder', windowId: holderWindow }));
  const r = send(['--claim-role', 'proj-lead'], { CLAUDE_CODE_SESSION_ID: 'claimer-9', KITTY_WINDOW_ID: String(claimerWindow) });
  assert.equal(r.status, 11, r.stderr);
  assert.match(r.stderr, new RegExp(`role proj-lead is held by live window ${holderWindow}`));
  // The refusal names the id of the holder to replace, since a bare --take-over no
  // longer displaces a live seat.
  assert.match(r.stderr, /pass --expect-holder holder-live to replace it deliberately/);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-lead').session_id, 'holder-live'));
  assert.equal(readUnacked(recipientKey({ cwd: '/r/holder', sessionId: 'holder-live' }), {}).length, 0);
});

test('--take-over refuses a live holder instead of displacing it, and changes nothing', async () => {
  const claimerWindow = 430;
  const holderWindow = HOLDER_WINDOW;
  const { claimRole, roleHolder } = await roles();
  beacon('holder-takeover-live', '/r/holder', { windowId: holderWindow });
  await withDb((db) => claimRole(db, { role: 'proj-takeover', sessionId: 'holder-takeover-live', cwd: '/r/holder', windowId: holderWindow }));
  const r = send(['--claim-role', 'proj-takeover', '--take-over'], { CLAUDE_CODE_SESSION_ID: 'claimer-9', KITTY_WINDOW_ID: String(claimerWindow) });
  assert.equal(r.status, 11, r.stderr);
  assert.match(r.stderr, new RegExp(`role proj-takeover is held by live window ${holderWindow}`));
  assert.match(r.stderr, /a take-over displaces a dead seat, never a live one/);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-takeover').session_id, 'holder-takeover-live'));
  await withDb((db) => assert.equal(db.all('SELECT * FROM seat_handovers WHERE role = ?', 'proj-takeover').length, 0, 'no handover row for a refusal'));
});

test('--expect-holder lets a deliberate replacement displace the live holder it names', async () => {
  const claimerWindow = 430;
  const { claimRole, roleHolder } = await roles();
  beacon('holder-expect-live', '/r/holder', { windowId: 420 });
  await withDb((db) => claimRole(db, { role: 'proj-expect-live', sessionId: 'holder-expect-live', cwd: '/r/holder', windowId: 420 }));
  const r = send(['--claim-role', 'proj-expect-live', '--take-over', '--expect-holder', 'holder-expect-live'], {
    CLAUDE_CODE_SESSION_ID: 'claimer-9',
    KITTY_WINDOW_ID: String(claimerWindow),
  });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-expect-live').session_id, 'claimer-9'));
});

test('a live holder displaced on purpose is told that mail to the role no longer reaches it', async () => {
  const claimerWindow = 430;
  const { claimRole, roleHolder } = await roles();
  beacon('holder-expect-told', '/r/holder', { windowId: 420 });
  await withDb((db) => claimRole(db, { role: 'proj-expect-told', sessionId: 'holder-expect-told', cwd: '/r/holder', windowId: 420 }));
  const r = send(['--claim-role', 'proj-expect-told', '--take-over', '--expect-holder', 'holder-expect-told'], {
    CLAUDE_CODE_SESSION_ID: 'claimer-9',
    KITTY_WINDOW_ID: String(claimerWindow),
  });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-expect-told').session_id, 'claimer-9'));
  // The seat is still running and would otherwise keep believing it holds the role.
  const rows = readUnacked(recipientKey({ cwd: '/r/holder', sessionId: 'holder-expect-told' }), {});
  assert.equal(rows.length, 1, `one notice row: ${r.stderr}`);
  assert.equal(rows[0].roleEvent, true);
  assert.match(rows[0].text, new RegExp(`role proj-expect-told was taken over by window ${claimerWindow} \\(session claimer-9\\); mail addressed to role:proj-expect-told no longer reaches you`));
  assert.match(r.stderr, /took over from holder-expect-told, who was notified/);
});

test('--take-over with --expect-holder claims the dead holder it named and records the handover', async () => {
  const claimerWindow = 430;
  const { claimRole, roleHolder } = await roles();
  // A parked holder: its beacon aged out, and the window it named still exists, so the
  // handover can name the window a later --retire closes.
  beacon('holder-takeover-dead', '/r/holder', { windowId: 420, pid: 1, now: Date.now() - 30 * 60_000 });
  await withDb((db) => claimRole(db, { role: 'proj-handover', sessionId: 'holder-takeover-dead', cwd: '/r/holder', windowId: 420 }));
  const r = send(['--claim-role', 'proj-handover', '--take-over', '--expect-holder', 'holder-takeover-dead'], {
    CLAUDE_CODE_SESSION_ID: 'claimer-9',
    KITTY_WINDOW_ID: String(claimerWindow),
  });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-handover').session_id, 'claimer-9'));
  const rows = await withDb((db) => db.all('SELECT * FROM seat_handovers WHERE role = ?', 'proj-handover'));
  assert.equal(rows.length, 1, `one handover row: ${JSON.stringify(rows)}`);
  assert.equal(rows[0].displaced_session, 'holder-takeover-dead');
  assert.equal(rows[0].displaced_window, 420);
  assert.equal(rows[0].taker_session, 'claimer-9');
});

test('a row that moves after the pre-lock read never hands over another session\'s beacon', async () => {
  const claimerWindow = 430;
  const { claimRole, roleHolder } = await roles();
  // X holds the role and is live; the caller is authorised for Y, where an outside claim
  // moves the row between the pre-lock read and the write transaction.
  beacon('holder-race-x', '/r/holder', { windowId: 420, pid: 1 });
  await withDb((db) => claimRole(db, { role: 'proj-race-window', sessionId: 'holder-race-x', cwd: '/r/holder', windowId: 420 }));
  const store = fileURLToPath(new URL('../lib/store.mjs', import.meta.url));
  const seatRoles = fileURLToPath(new URL('../lib/seat-roles.mjs', import.meta.url));
  const mover = path.join(tmp, 'move-holder.mjs');
  fs.writeFileSync(mover, [
    '#!/usr/bin/env node',
    `import { openStore } from ${JSON.stringify(store)};`,
    `import { claimRole } from ${JSON.stringify(seatRoles)};`,
    `const db = openStore(${JSON.stringify(dbPath)});`,
    `claimRole(db, { role: 'proj-race-window', sessionId: 'holder-race-y', cwd: '/r/holder-y' });`,
    'db.close();',
  ].join('\n'), { mode: 0o755 });
  const r = send(['--claim-role', 'proj-race-window', '--take-over', '--expect-holder', 'holder-race-y'], {
    CLAUDE_CODE_SESSION_ID: 'claimer-9',
    KITTY_WINDOW_ID: String(claimerWindow),
    AGENT_SEND_PRELOCK_HOOK: mover,
  });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-race-window').session_id, 'claimer-9'));
  // The beacon read before the move names holder-race-x, which the claim did not displace:
  // its window must not be recorded for retirement under holder-race-y's handover.
  const rows = await withDb((db) => db.all('SELECT * FROM seat_handovers WHERE role = ?', 'proj-race-window'));
  assert.deepEqual(rows, [], `another session's window must not be retired: ${JSON.stringify(rows)}`);
  assert.match(r.stderr, /no window of holder-race-y is known to hold it, so none will be retired/);
});

test('--expect-holder refuses when the store names another session now, and writes nothing', async () => {
  const { claimRole, roleHolder } = await roles();
  await withDb((db) => claimRole(db, { role: 'proj-raced', sessionId: 'holder-first', cwd: '/r/holder' }));
  // A second connection moves the row before the sender runs: the caller's authorisation
  // names holder-first, the row names holder-second.
  await withDb((db) => claimRole(db, { role: 'proj-raced', sessionId: 'holder-second', cwd: '/r/holder' }));
  const r = send(['--claim-role', 'proj-raced', '--take-over', '--expect-holder', 'holder-first'], { CLAUDE_CODE_SESSION_ID: 'claimer-9' });
  assert.equal(r.status, 11, r.stderr);
  assert.match(r.stderr, /holder-first was expected to hold it, but the store names holder-second now; nothing changed/);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-raced').session_id, 'holder-second'));
  await withDb((db) => assert.equal(db.all('SELECT * FROM seat_handovers WHERE role = ?', 'proj-raced').length, 0));
});

test('--expect-holder refuses when the holder row is gone', async () => {
  const { roleHolder } = await roles();
  const r = send(['--claim-role', 'proj-vanished', '--take-over', '--expect-holder', 'holder-vanished'], { CLAUDE_CODE_SESSION_ID: 'claimer-9' });
  assert.equal(r.status, 11, r.stderr);
  assert.match(r.stderr, /holder-vanished was expected to hold it, but the store names nobody now/);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-vanished'), null));
});

test('--expect-holder needs --claim-role and --take-over', () => {
  assert.equal(send(['--expect-holder', 'some-session']).status, 1);
  const noTakeOver = send(['--claim-role', 'proj-expect', '--expect-holder', 'some-session']);
  assert.equal(noTakeOver.status, 1);
  assert.match(noTakeOver.stderr, /--expect-holder goes with --take-over/);
});

test('a dead holder is taken without the flag and without notice', async () => {
  const { claimRole, roleHolder } = await roles();
  await withDb((db) => claimRole(db, { role: 'proj-ship', sessionId: 'gone-session', cwd: '/r/gone', windowId: 77 }));
  const r = send(['--claim-role', 'proj-ship'], { CLAUDE_CODE_SESSION_ID: 'claimer-9' });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => assert.equal(roleHolder(db, 'proj-ship').session_id, 'claimer-9'));
  assert.equal(readUnacked(recipientKey({ cwd: '/r/gone', sessionId: 'gone-session' }), {}).length, 0);
});

test('re-claiming a role this session already holds needs no flag', () => {
  const r = send(['--claim-role', 'proj-ship'], { CLAUDE_CODE_SESSION_ID: 'claimer-9' });
  assert.equal(r.status, 0, r.stderr);
});

test('--take-over without --claim-role is a usage error', () => {
  assert.equal(send(['--take-over']).status, 1);
});

test('the nudge states the <repo>-<purpose> convention and that a seat may hold several roles', () => {
  const line = claimNudge({ sessionId: 'nudge-1', cwd: '/r/holder', role: '' });
  assert.match(line, /<repo>-<purpose>/);
  assert.match(line, /several roles/);
  assert.match(line, /--claim-role \S+-<purpose>/);
});

test("the nudge's command, run in a clean shell, claims the role in the store the hook read", async () => {
  // the hook ran with AGENT_SWITCHBOARD_DB pinned by its
  // delegator, but printed the bare bin path. Run as printed, the bin opened the
  // default store, said "now holds role", and nobody else ever read that claim.
  const line = claimNudge({ sessionId: 'nudge-run', cwd: '/r/holder', role: '' });
  const cmd = line.slice(line.indexOf('job: ') + 'job: '.length).replace('<purpose>', 'printed') + ' --as nudge-run';
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'roleown-default-'));
  const r = spawnSync('bash', ['-c', cmd], {
    encoding: 'utf-8',
    timeout: 30_000,
    env: isolatedEnv({ XDG_STATE_HOME: elsewhere, AGENT_MAILBOX_KITTY: kittyStub, AGENT_MAILBOX_PROC_DIR: procDir }),
  });
  assert.equal(r.status, 0, r.stderr);
  const { roleHolder } = await roles();
  const holder = await withDb((db) => roleHolder(db, 'seat-printed'));
  assert.equal(holder?.session_id, 'nudge-run', `claim went elsewhere: ${r.stderr}`);
  assert.ok(!fs.existsSync(path.join(elsewhere, 'agent-switchboard', 'state.db')), 'the default store was opened');
});

// --queue to a role whose holder is LIVE and idle (a fresh beacon with the
// consumer flag, an idle window title): the holder drains only at its next tool
// call, prompt or Stop, none of which an idle seat makes, so the row is typed
// into the holder's window and acked as a typed delivery instead of waiting.
test('--queue to a role whose live holder is idle is typed into the holder window at once', async () => {
  const { claimRole } = await roles();
  beacon('queue-holder', '/r/holder', { windowId: 420 });
  await withDb((db) => claimRole(db, { role: 'queue-role', sessionId: 'queue-holder', cwd: '/r/holder', windowId: 420 }));
  fs.rmSync(argvFile, { force: true });
  // The holder's window must PROVE idle: a Claude process, a session record
  // with status idle and a screen with an empty prompt line.
  const sessDir = path.join(tmp, 'queue-sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, '4242.json'), JSON.stringify({ sessionId: 'queue-holder', cwd: '/r/holder', status: 'idle' }));
  const screen = path.join(tmp, 'queue-screen');
  fs.writeFileSync(screen, '● Done.\n\n────────\n❯ \n────────\n');
  const proofKitty = path.join(tmp, 'kitty-proof');
  fs.writeFileSync(proofKitty, [
    '#!/usr/bin/env bash',
    `if [ "$2" = "get-text" ]; then cat ${JSON.stringify(screen)}; exit 0; fi`,
    `printf '%s' '[{"tabs":[{"windows":[{"id":420,"title":"holder","cwd":"/r/holder","foreground_processes":[{"pid":4242,"cmdline":["claude"]}]}]}]}]'`,
    '',
  ].join('\n'), { mode: 0o755 });
  const r = spawnSync('node', [SEND, '--to', 'role:queue-role', '--queue', '--text', 'queued for the role'], {
    encoding: 'utf-8', env: childEnv({ AGENT_SEND_IDLE_WAIT_S: '0', AGENT_MAILBOX_KITTY: proofKitty, CLAUDE_SESSIONS_DIR: sessDir }), timeout: 15_000,
  });
  assert.equal(r.signal, null, `the sender waited forever on an idle holder: ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  const argv = fs.readFileSync(argvFile, 'utf-8').split('\n');
  assert.ok(argv.includes('420') && argv.includes('--wait-idle'), `argv: ${argv}`);
  const key = recipientKey({ cwd: '/r/holder', sessionId: 'queue-holder' });
  assert.deepEqual(readUnacked(key, {}), [], 'the withdrawn mailbox copy is never drained on top of the typed one');
});
