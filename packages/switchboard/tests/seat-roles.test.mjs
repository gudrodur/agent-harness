// Tests for seat roles: a stable address (`--to role:<name>`) that survives a
// seat change, the claim helpers, the inject hook's role drain, `--who`, and
// the candidate list on a "no kitty window" error.
//
// Store mode throughout: AGENT_SWITCHBOARD_DB points at a temp db, beacons are
// written with recordPresence, and AGENT_MAILBOX_KITTY is a stub serving one
// canned window (109, the replacement seat).
//
// Run: node --test tests/seat-roles.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { recordPresence } from '../lib/presence.mjs';
import { recipientKey, resolveRecipient, readUnacked, appendMessage, liveRoleHolder } from '../lib/agent-mailbox.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
const INJECT = fileURLToPath(new URL('../hooks/claude/mailbox-inject.mjs', import.meta.url));

let tmp, dbPath, kittyStub;
const roles = () => import('../lib/seat-roles.mjs');
const childEnv = (extra = {}) =>
  isolatedEnv({ AGENT_SWITCHBOARD_DB: dbPath, AGENT_MAILBOX_KITTY: kittyStub, ...extra });
const send = (args, extra = {}) =>
  spawnSync('node', [SEND, ...args], { encoding: 'utf-8', env: childEnv(extra), timeout: 30_000 });
const beacon = (sessionId, cwd, extra = {}) =>
  recordPresence({ sessionId, cwd, mailbox: true, ...extra });

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seatroles-'));
  dbPath = path.join(tmp, 'state.db');
  process.env.AGENT_SWITCHBOARD_DB = dbPath;
  const ls = path.join(tmp, 'ls.json');
  fs.writeFileSync(ls, JSON.stringify([{ tabs: [{ title: 'tab', windows: [
    { id: 109, title: 'claude: lead seat', pid: 1, cwd: '/repo/proj' },
  ] }] }]));
  kittyStub = path.join(tmp, 'kitty');
  fs.writeFileSync(kittyStub, `#!/usr/bin/env bash\n[ "$1" = "@" ] && [ "$2" = "ls" ] && cat ${JSON.stringify(ls)}\nexit 0\n`, { mode: 0o755 });
  process.env.AGENT_MAILBOX_KITTY = kittyStub;
});
after(() => {
  delete process.env.AGENT_SWITCHBOARD_DB;
  delete process.env.AGENT_MAILBOX_KITTY;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const withDb = async (fn) => {
  const { openStore } = await import('../lib/store.mjs');
  const db = openStore(dbPath);
  try { return await fn(db); } finally { db.close(); }
};

test('role names: lowercase alnum and dashes only, 1 to 64 chars', async () => {
  const { claimRole } = await roles();
  await withDb((db) => {
    for (const bad of ['', 'Lead', '-lead', 'a b', 'a_b', 'x'.repeat(65), 'role:lead']) {
      assert.throws(() => claimRole(db, { role: bad, sessionId: 's' }), /role name/, bad);
    }
    for (const good of ['lead', '0a', 'a-b-c', 'x'.repeat(64)]) {
      claimRole(db, { role: good, sessionId: 's' });
    }
  });
});

test('role:<name> resolves to the live holder exactly as its session key would', async () => {
  const { claimRole } = await roles();
  beacon('holder-1', '/repo/proj', { windowId: 77 });
  await withDb((db) => claimRole(db, { role: 'lead', sessionId: 'holder-1', cwd: '/repo/proj', windowId: 77 }));
  const r = resolveRecipient('role:lead');
  assert.equal(r.key, recipientKey({ cwd: '/repo/proj', sessionId: 'holder-1' }));
  assert.equal(r.hasConsumer, true);
  assert.equal(r.queuedForRole, undefined);
});

test('a later claim takes the role over', async () => {
  const { claimRole, roleHolder, rolesForSession } = await roles();
  beacon('holder-2', '/repo/proj', { windowId: 109 });
  await withDb((db) => claimRole(db, { role: 'lead', sessionId: 'holder-2', cwd: '/repo/proj', windowId: 109 }));
  await withDb((db) => {
    assert.equal(roleHolder(db, 'lead').session_id, 'holder-2');
    assert.deepEqual(rolesForSession(db, 'holder-1'), []);
    assert.deepEqual(rolesForSession(db, 'holder-2'), ['lead']);
  });
  assert.equal(resolveRecipient('role:lead').key, recipientKey({ cwd: '/repo/proj', sessionId: 'holder-2' }));
});

test('rolesForSessionLatest lists a session\'s roles newest claim first', async () => {
  const { claimRole, rolesForSessionLatest } = await roles();
  // Its own store: the shared one feeds the candidate-list cases below, which count role holders.
  const { openStore } = await import('../lib/store.mjs');
  const own = openStore(path.join(fs.mkdtempSync(path.join(tmp, 'latest-')), 'state.db'));
  try {
    const db = own;
    claimRole(db, { role: 'a-old', sessionId: 'multi-1', now: 1000 });
    claimRole(db, { role: 'z-new', sessionId: 'multi-1', now: 3000 });
    claimRole(db, { role: 'm-mid', sessionId: 'multi-1', now: 2000 });
    assert.deepEqual(rolesForSessionLatest(db, 'multi-1'), ['z-new', 'm-mid', 'a-old']);
    assert.deepEqual(rolesForSessionLatest(db, 'nobody'), []);
    assert.deepEqual(rolesForSessionLatest(db, null), []);
  } finally { own.close(); }
});

test('a send queued for a role names --cancel --id, and that withdraws it', () => {
  const r = send(['--to', 'role:wrong-seat', '--text', 'misaddressed'], { CLAUDE_CODE_SESSION_ID: 'sender-c' });
  assert.equal(r.status, 3, r.stderr);
  const id = r.stderr.match(/--cancel --id (\S+?)\)/)?.[1];
  assert.ok(id, `no --cancel --id in: ${r.stderr}`);
  const c = send(['--cancel', '--to', 'role:wrong-seat', '--id', id]);
  assert.equal(c.status, 0, c.stderr);
  assert.match(c.stderr, /recipient role:wrong-seat/);
  assert.deepEqual(readUnacked('role:wrong-seat', {}), []);
  const again = send(['--cancel', '--id', id]);
  assert.equal(again.status, 13, again.stderr);
});

test('a send to a role with no holder is queued, then drained by the holder after it claims', async () => {
  const r = send(['--to', 'role:ghost', '--text', 'hello ghost'], { CLAUDE_CODE_SESSION_ID: 'sender-1' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, /queued for role ghost; no live holder/);
  assert.equal(readUnacked('role:ghost', {}).length, 1);
  // The new seat starts with AGENT_SEAT_ROLE set; its first prompt claims and drains.
  const hook = spawnSync('node', [INJECT], {
    encoding: 'utf-8',
    input: JSON.stringify({ session_id: 'holder-3', cwd: '/repo/proj' }),
    env: childEnv({ AGENT_SEAT_ROLE: 'ghost' }),
    timeout: 30_000,
  });
  assert.equal(hook.status, 0);
  assert.match(hook.stdout, /hello ghost/);
  assert.equal(readUnacked('role:ghost', {}).length, 0);
  const { roleHolder } = await roles();
  await withDb((db) => assert.equal(roleHolder(db, 'ghost').session_id, 'holder-3'));
});

test('--who lists a live beacon with its role, as a table and as JSON', async () => {
  const { claimRole } = await roles();
  beacon('abcdef12-0000', '/repo/proj', { windowId: 109, branch: 'main', repo: 'proj' });
  await withDb((db) => claimRole(db, { role: 'scribe', sessionId: 'abcdef12-0000', cwd: '/repo/proj', windowId: 109 }));
  const json = send(['--who', '--json']);
  assert.equal(json.status, 0, json.stderr);
  const seat = JSON.parse(json.stdout).find((s) => s.sessionId === 'abcdef12-0000');
  assert.equal(seat.windowId, 109);
  assert.deepEqual(seat.roles, ['scribe']);
  assert.equal(seat.repo, 'proj');
  assert.equal(seat.branch, 'main');
  assert.equal(seat.title, 'claude: lead seat');
  const table = send(['--who']);
  assert.match(table.stdout, /abcdef12\b.*\/repo\/proj.*proj.*main.*scribe.*claude: lead seat/);
});

test('--claim-role claims for the current session', async () => {
  const r = send(['--claim-role', 'night-shift'], { CLAUDE_CODE_SESSION_ID: 'claimer-1' });
  assert.equal(r.status, 0, r.stderr);
  const { roleHolder } = await roles();
  await withDb((db) => assert.equal(roleHolder(db, 'night-shift').session_id, 'claimer-1'));
  assert.notEqual(send(['--claim-role', 'Bad Name'], { CLAUDE_CODE_SESSION_ID: 'claimer-1' }).status, 0);
});

test('--release-role drops only a role this session holds', async () => {
  const { roleHolder, rolesForSession } = await roles();
  assert.equal(send(['--claim-role', 'spare-a'], { CLAUDE_CODE_SESSION_ID: 'releaser-1' }).status, 0);
  assert.equal(send(['--claim-role', 'keep-b'], { CLAUDE_CODE_SESSION_ID: 'releaser-1' }).status, 0);
  assert.equal(send(['--claim-role', 'other-c'], { CLAUDE_CODE_SESSION_ID: 'other-1' }).status, 0);

  const r = send(['--release-role', 'spare-a'], { CLAUDE_CODE_SESSION_ID: 'releaser-1' });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => {
    assert.equal(roleHolder(db, 'spare-a'), null);
    assert.deepEqual(rolesForSession(db, 'releaser-1'), ['keep-b']);
  });

  // Not held at all: nothing to do, still a success.
  assert.equal(send(['--release-role', 'spare-a'], { CLAUDE_CODE_SESSION_ID: 'releaser-1' }).status, 0);

  // Held by another session: refused, the holder keeps it.
  const refused = send(['--release-role', 'other-c'], { CLAUDE_CODE_SESSION_ID: 'releaser-1' });
  assert.equal(refused.status, 12, refused.stderr);
  assert.match(refused.stderr, /held by session other-1/);
  await withDb((db) => assert.equal(roleHolder(db, 'other-c').session_id, 'other-1'));

  // Mail to a released role waits for its next holder.
  const after = send(['--to', 'role:spare-a', '--text', 'hello'], { CLAUDE_CODE_SESSION_ID: 'sender-1' });
  assert.equal(after.status, 3, after.stderr);
  assert.match(after.stderr, /queued for role spare-a; no live holder/);

  // Leave the shared store as found: later tests list role holders.
  assert.equal(send(['--release-role', 'keep-b'], { CLAUDE_CODE_SESSION_ID: 'releaser-1' }).status, 0);
  assert.equal(send(['--release-role', 'other-c'], { CLAUDE_CODE_SESSION_ID: 'other-1' }).status, 0);
  await withDb((db) => assert.deepEqual(rolesForSession(db, 'releaser-1'), []));
});

test('--claim-role records a presence beacon, so the claimed role is live at once', async () => {
  // A claim made outside a prompt tick (a hand-run --claim-role) used to leave
  // no beacon: another session asking who holds the role found nobody live
  // until the claimer's next self-tick.
  const r = send(['--claim-role', 'beacon-role-a'], { CLAUDE_CODE_SESSION_ID: 'claimer-beacon-1' });
  assert.equal(r.status, 0, r.stderr);
  await withDb((db) => {
    const live = liveRoleHolder(db, 'beacon-role-a', { sessionId: 'someone-else' });
    assert.equal(live?.session_id, 'claimer-beacon-1');
  });
  assert.equal(send(['--release-role', 'beacon-role-a'], { CLAUDE_CODE_SESSION_ID: 'claimer-beacon-1' }).status, 0);
});

test('--release-role refuses while the role queue holds unacked rows', async () => {
  const { roleHolder } = await roles();
  assert.equal(send(['--claim-role', 'queue-role-a'], { CLAUDE_CODE_SESSION_ID: 'queue-holder-1' }).status, 0);
  appendMessage({ to: 'role:queue-role-a', from: 'role-queue-sender', priority: 'now', text: 'waiting for the holder' });
  const refused = send(['--release-role', 'queue-role-a'], { CLAUDE_CODE_SESSION_ID: 'queue-holder-1' });
  assert.equal(refused.status, 12, refused.stderr);
  assert.match(refused.stderr, /1 unacked row\(s\)/);
  assert.match(refused.stderr, /--read --as queue-holder-1/);
  await withDb((db) => assert.equal(roleHolder(db, 'queue-role-a').session_id, 'queue-holder-1'));
  // Draining the queue is the way out: --read acks the role rows, then the
  // release goes through.
  const read = send(['--read', '--as', 'queue-holder-1']);
  assert.equal(read.status, 0, read.stderr);
  assert.equal(send(['--release-role', 'queue-role-a'], { CLAUDE_CODE_SESSION_ID: 'queue-holder-1' }).status, 0);
});

test('--release-role --leave-queue gives up the role and leaves the unread rows queued for the next holder', async () => {
  const { roleHolder } = await roles();
  assert.equal(send(['--claim-role', 'leave-role-a'], { CLAUDE_CODE_SESSION_ID: 'leave-holder-1' }).status, 0);
  for (const n of [1, 2, 3]) appendMessage({ to: 'role:leave-role-a', from: 'role-queue-sender', priority: 'now', text: `left for the next holder ${n}` });
  // Plain release still refuses, and names the option as the second way out.
  const plain = send(['--release-role', 'leave-role-a'], { CLAUDE_CODE_SESSION_ID: 'leave-holder-1' });
  assert.equal(plain.status, 12, plain.stderr);
  assert.match(plain.stderr, /--leave-queue/);
  assert.match(plain.stderr, /--read --as leave-holder-1/);
  await withDb((db) => assert.equal(roleHolder(db, 'leave-role-a').session_id, 'leave-holder-1'));

  const left = send(['--release-role', 'leave-role-a', '--leave-queue'], { CLAUDE_CODE_SESSION_ID: 'leave-holder-1' });
  assert.equal(left.status, 0, left.stderr);
  assert.match(left.stderr, /3 unread row\(s\) stay queued for the next holder of role leave-role-a/);
  await withDb((db) => assert.equal(roleHolder(db, 'leave-role-a'), null));
  // Nothing was acked or discarded.
  assert.equal(readUnacked('role:leave-role-a', {}).length, 3);
  // The next claimant reads all of them.
  assert.equal(send(['--claim-role', 'leave-role-a'], { CLAUDE_CODE_SESSION_ID: 'leave-holder-2' }).status, 0);
  const read = send(['--read', '--as', 'leave-holder-2']);
  assert.equal(read.status, 0, read.stderr);
  for (const n of [1, 2, 3]) assert.match(read.stdout + read.stderr, new RegExp(`left for the next holder ${n}`));
  assert.equal(readUnacked('role:leave-role-a', {}).length, 0);
});

test('--release-role --leave-queue still refuses another session\'s role, and a role with an empty queue says nothing about rows', async () => {
  const { roleHolder } = await roles();
  assert.equal(send(['--claim-role', 'leave-role-b'], { CLAUDE_CODE_SESSION_ID: 'leave-holder-3' }).status, 0);
  appendMessage({ to: 'role:leave-role-b', from: 'role-queue-sender', priority: 'now', text: 'not yours to leave' });
  const other = send(['--release-role', 'leave-role-b', '--leave-queue'], { CLAUDE_CODE_SESSION_ID: 'leave-intruder-1' });
  assert.equal(other.status, 12, other.stderr);
  assert.match(other.stderr, /not this one/);
  await withDb((db) => assert.equal(roleHolder(db, 'leave-role-b').session_id, 'leave-holder-3'));
  assert.equal(readUnacked('role:leave-role-b', {}).length, 1);
  // Empty queue: the option is accepted and no row count is claimed.
  assert.equal(send(['--read', '--as', 'leave-holder-3']).status, 0);
  const empty = send(['--release-role', 'leave-role-b', '--leave-queue'], { CLAUDE_CODE_SESSION_ID: 'leave-holder-3' });
  assert.equal(empty.status, 0, empty.stderr);
  assert.doesNotMatch(empty.stderr, /stay queued/);
});

test('--leave-queue without --release-role is a usage error that changes nothing', async () => {
  for (const args of [
    ['--leave-queue'],
    ['--claim-role', 'leave-role-c', '--leave-queue'],
    ['--read', '--leave-queue'],
    ['--who', '--leave-queue'],
    ['--to', 'window:1', '--text', 'hi', '--leave-queue'],
  ]) {
    const r = send(args, { CLAUDE_CODE_SESSION_ID: 'leave-holder-4' });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
    assert.match(r.stderr, /--leave-queue goes with --release-role/);
  }
  const { roleHolder } = await roles();
  await withDb((db) => assert.equal(roleHolder(db, 'leave-role-c'), null));
});

test('an unknown window id lists same-repo seats and role holders to use instead', () => {
  beacon('sender-2', '/repo/proj', { windowId: 5, repo: 'proj' });
  beacon('sibling-1', '/repo/proj-wt', { windowId: 109, repo: 'proj' });
  beacon('elsewhere-1', '/repo/other', { windowId: 200, repo: 'other' });
  const r = send(['--to', '77', '--text', 'x'], { CLAUDE_CODE_SESSION_ID: 'sender-2' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no kitty window with id 77/);
  assert.match(r.stderr, /--to 109\b/);
  assert.match(r.stderr, /--to role:lead\b/);
  assert.doesNotMatch(r.stderr, /--to 200\b/);
  const hintLines = r.stderr.trim().split('\n').length - 1;
  assert.ok(hintLines <= 8, `hint too long: ${hintLines}`);
});

test('a replaced seat does not take its role back from a live successor', async () => {
  const { claimRole, roleHolder } = await roles();
  const { claimRoleFromEnv } = await import('../lib/agent-mailbox.mjs');
  beacon('succ-new', '/repo/proj');
  await withDb((db) => claimRole(db, { role: 'relay', sessionId: 'succ-new' }));
  assert.equal(claimRoleFromEnv({ sessionId: 'succ-old', role: 'relay' }), null);
  await withDb((db) => assert.equal(roleHolder(db, 'relay').session_id, 'succ-new'));
});

// A resumed session keeps its session id, and its LOKA-DONE marker has closed
// it: the hook's AGENT_SEAT_ROLE claim is then refused. Every error used to be
// swallowed, so the seat ran with no role and left no trace anywhere. It says
// why once, on stderr, on the first prompt.
test('a claim the marker closed says why once on stderr', async () => {
  const { claimRoleFromEnv } = await import('../lib/agent-mailbox.mjs');
  const { closeSeat } = await roles();
  await withDb((db) => closeSeat(db, { sessionId: 'resumed-1', now: Date.now() - 60_000 }));
  const lines = [];
  const stderr = { write: (s) => lines.push(s) };
  assert.equal(claimRoleFromEnv({ sessionId: 'resumed-1', role: 'seat-role', stderr }), null);
  assert.equal(lines.length, 1, `one line, got ${JSON.stringify(lines)}`);
  assert.match(lines[0], /^\[mailbox\] AGENT_SEAT_ROLE seat-role was not claimed: /);
  assert.match(lines[0], /LOKA-DONE/);
  assert.equal((lines[0].match(/\n/g) ?? []).length, 1, 'the notice is one line');
  assert.equal(claimRoleFromEnv({ sessionId: 'resumed-1', role: 'seat-role', stderr }), null);
  assert.equal(lines.length, 1, 'not repeated on the next prompt');
});

// A claim that does not land says which way it did not: a launcher (claude-tab.sh and
// opencode-tab.sh --role) and the seat's own stderr both read the same outcome, and a role
// seat no longer runs for hours with no role while every notice to role:<name> misses it.
const HOLDER_WID = 992207;
const sink = () => {
  const lines = [];
  return { lines, stderr: { write: (s) => lines.push(s) } };
};

test('claim outcome: a role a live seat holds is reported as held-by-other, naming its window and session, once on stderr', async () => {
  const { claimRoleOutcomeFromEnv, claimRoleFromEnv } = await import('../lib/agent-mailbox.mjs');
  const { claimRole, roleHolder } = await roles();
  beacon('live-holder', '/repo/proj', { windowId: HOLDER_WID });
  await withDb((db) => claimRole(db, { role: 'held-role', sessionId: 'live-holder', cwd: '/repo/proj', windowId: HOLDER_WID }));
  const { lines, stderr } = sink();
  // The first prompt, through the entry the seat's prompt script calls: no role, and it says why.
  assert.equal(claimRoleFromEnv({ sessionId: 'late-comer', role: 'held-role', stderr }), null);
  assert.equal(lines.length, 1, `one line, got ${JSON.stringify(lines)}`);
  assert.equal(lines[0], '[mailbox] AGENT_SEAT_ROLE held-role was not claimed: role held-role is held by live window ' + HOLDER_WID + ' (session live-holder)\n');
  const r = claimRoleOutcomeFromEnv({ sessionId: 'late-comer', role: 'held-role', stderr });
  assert.equal(r.outcome, 'held-by-other');
  assert.deepEqual(r.holder, { session: 'live-holder', window: String(HOLDER_WID) });
  assert.equal(lines.length, 1, 'not repeated on the next prompt');
  await withDb((db) => assert.equal(roleHolder(db, 'held-role').session_id, 'live-holder', 'the live holder keeps the role'));
});

test('claim outcome: an invalid role name is reported as invalid-name, once on stderr, and claims nothing', async () => {
  const { claimRoleOutcomeFromEnv, claimRoleFromEnv } = await import('../lib/agent-mailbox.mjs');
  const { roleHolder } = await roles();
  const { lines, stderr } = sink();
  assert.equal(claimRoleFromEnv({ sessionId: 'badname-1', role: 'Lead Seat', stderr }), null);
  assert.equal(lines.length, 1, `one line, got ${JSON.stringify(lines)}`);
  assert.match(lines[0], /^\[mailbox\] AGENT_SEAT_ROLE Lead Seat was not claimed: invalid role name 'Lead Seat'/);
  const r = claimRoleOutcomeFromEnv({ sessionId: 'badname-1', role: 'Lead Seat', stderr });
  assert.equal(r.outcome, 'invalid-name');
  assert.match(r.detail, /invalid role name 'Lead Seat'/);
  claimRoleOutcomeFromEnv({ sessionId: 'badname-1', role: 'Lead Seat', stderr });
  assert.equal(lines.length, 1, 'not repeated on the next prompt');
  await withDb((db) => assert.equal(roleHolder(db, 'Lead Seat'), null));
});

test('claim outcome: a store that cannot be used is reported as store-error with its message, on stderr every time', async () => {
  const { claimRoleOutcomeFromEnv, claimRoleFromEnv } = await import('../lib/agent-mailbox.mjs');
  const broken = path.join(tmp, 'a-directory-not-a-store');
  fs.mkdirSync(broken, { recursive: true });
  const saved = process.env.AGENT_SWITCHBOARD_DB;
  process.env.AGENT_SWITCHBOARD_DB = broken;
  try {
    const { lines, stderr } = sink();
    assert.equal(claimRoleFromEnv({ sessionId: 'store-1', role: 'store-role', stderr }), null);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[mailbox\] AGENT_SEAT_ROLE store-role was not claimed: the role store failed: /);
    const r = claimRoleOutcomeFromEnv({ sessionId: 'store-1', role: 'store-role', stderr });
    assert.equal(r.outcome, 'store-error');
    assert.match(r.detail, /^the role store failed: .+/);
    assert.equal(lines.length, 2, 'a store error cannot be recorded in the store that failed, so it is said each time');
  } finally {
    process.env.AGENT_SWITCHBOARD_DB = saved;
  }
});

test('claim outcome: a free role is claimed, silently, and a refusal recorded earlier goes with it', async () => {
  const { claimRoleOutcomeFromEnv, claimRoleFromEnv } = await import('../lib/agent-mailbox.mjs');
  const { claimRole, roleHolder, releaseRole } = await roles();
  beacon('holder-then-gone', '/repo/proj', { windowId: 41 });
  await withDb((db) => claimRole(db, { role: 'free-later', sessionId: 'holder-then-gone', windowId: 41 }));
  const { lines, stderr } = sink();
  assert.equal(claimRoleFromEnv({ sessionId: 'second-seat', role: 'free-later', stderr }), null);
  assert.equal(lines.length, 1, 'the refusal is said');
  await withDb((db) => releaseRole(db, { role: 'free-later', sessionId: 'holder-then-gone' }));
  assert.equal(claimRoleFromEnv({ sessionId: 'second-seat', role: 'free-later', stderr }), 'free-later');
  assert.equal(lines.length, 1, 'a claim that lands prints nothing');
  const r = claimRoleOutcomeFromEnv({ sessionId: 'second-seat', role: 'free-later', stderr });
  assert.equal(r.outcome, 'already-held');
  await withDb((db) => {
    assert.equal(roleHolder(db, 'free-later').session_id, 'second-seat');
    assert.equal(db.get('SELECT 1 AS x FROM seat_claim_refusals WHERE session_id = ?', 'second-seat'), undefined, 'the earlier refusal no longer says the seat has no role');
  });
  assert.equal(claimRoleOutcomeFromEnv({ sessionId: 'second-seat', role: '', stderr }).outcome, 'no-role');
});

// One refusal row per session, but a later refusal is another fact: another role, another
// holder, or the seat's closure. The first row must not shadow it (it was INSERT OR IGNORE), or a
// launcher reading by (session, role) misses the answer and a closed seat is never told.
const [WIN_A, WIN_B, WIN_C] = [992301, 992302, 992303];
test('claim outcome: a refusal for another role, a changed holder or a closed seat replaces the recorded one and is said again', async () => {
  const { claimRoleOutcomeFromEnv } = await import('../lib/agent-mailbox.mjs');
  const { roleClaimState } = await import('../lib/seat-handover.mjs');
  const { claimRole, releaseRole, closeSeat } = await roles();
  beacon('holder-a', '/repo/proj', { windowId: WIN_A });
  beacon('holder-b', '/repo/proj', { windowId: WIN_B });
  beacon('holder-c', '/repo/proj', { windowId: WIN_C });
  await withDb((db) => {
    claimRole(db, { role: 'role-a', sessionId: 'holder-a', windowId: WIN_A });
    claimRole(db, { role: 'role-b', sessionId: 'holder-b', windowId: WIN_B });
  });
  const { lines, stderr } = sink();
  assert.equal(claimRoleOutcomeFromEnv({ sessionId: 'switcher', role: 'role-a', stderr }).outcome, 'held-by-other');
  assert.equal(claimRoleOutcomeFromEnv({ sessionId: 'switcher', role: 'role-b', stderr }).outcome, 'held-by-other');
  assert.equal(lines.length, 2, 'the refusal for the second role is said too');
  await withDb((db) => {
    assert.match(roleClaimState(db, { role: 'role-b', sessionId: 'switcher' }).refusal, new RegExp(`role role-b is held by live window ${WIN_B} \\(session holder-b\\)`));
  });
  // The holder of role-b changes: the same session is refused again, now by another seat.
  await withDb((db) => {
    releaseRole(db, { role: 'role-b', sessionId: 'holder-b' });
    claimRole(db, { role: 'role-b', sessionId: 'holder-c', windowId: WIN_C });
  });
  claimRoleOutcomeFromEnv({ sessionId: 'switcher', role: 'role-b', stderr });
  assert.equal(lines.length, 3, 'a changed holder is said');
  await withDb((db) => {
    assert.match(roleClaimState(db, { role: 'role-b', sessionId: 'switcher' }).refusal, new RegExp(`live window ${WIN_C} \\(session holder-c\\)`), 'the launcher reads the current holder, not a stale one');
  });
  // A closed seat is told so, though an earlier refusal exists.
  await withDb((db) => closeSeat(db, { sessionId: 'switcher', now: Date.now() - 60_000 }));
  await withDb((db) => releaseRole(db, { role: 'role-b', sessionId: 'holder-c' }));
  const closed = claimRoleOutcomeFromEnv({ sessionId: 'switcher', role: 'role-b', stderr });
  assert.equal(closed.outcome, 'seat-closed');
  assert.match(lines.at(-1), /LOKA-DONE/, 'the SEAT_CLOSED notice reaches a seat that was refused before');
});

// The same through the real hook, which is where the seat reads it: one stderr
// line on the first prompt, nothing on the next.
test('the inject hook prints the closed-claim notice once', async () => {
  const { closeSeat } = await roles();
  await withDb((db) => closeSeat(db, { sessionId: 'closed-seat-1' }));
  const run = () => spawnSync('node', [INJECT], {
    encoding: 'utf-8',
    input: JSON.stringify({ session_id: 'closed-seat-1', cwd: '/repo/proj' }),
    env: childEnv({ AGENT_SEAT_ROLE: 'relay-closed' }),
    timeout: 30_000,
  });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stderr.trim().split('\n').length, 1, `one line only: ${first.stderr}`);
  assert.match(first.stderr, /closed-seat-1 sent its LOKA-DONE marker .*is finished; it cannot claim role relay-closed again/);
  assert.equal(run().stderr, '', 'a second prompt stays silent');
});

// ---- naming the store when it holds no live seats (#73) ----
//
// Run without the machine's AGENT_SWITCHBOARD_DB, the bin opens a different,
// empty store: "no seats" then answers for the wrong place, with exit 0.

const emptyStore = (name) => path.join(fs.mkdtempSync(path.join(tmp, `${name}-`)), 'state.db');
const noSeats = (where) => new RegExp(`no live seats in ${where.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b.*AGENT_SWITCHBOARD_DB`);

test('--who on an empty store names it on stderr and keeps stdout and the exit code', () => {
  const db = emptyStore('who-empty');
  const table = send(['--who'], { AGENT_SWITCHBOARD_DB: db });
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stderr, noSeats(db));
  assert.equal(table.stdout.trim().split('\n').length, 1, 'the table is still only its header');

  const json = send(['--who', '--json'], { AGENT_SWITCHBOARD_DB: db });
  assert.equal(json.status, 0, json.stderr);
  assert.match(json.stderr, noSeats(db));
  assert.deepEqual(JSON.parse(json.stdout), [], 'a consumer parsing stdout still gets an array');
});

test('--who says nothing about the store when it lists a seat', () => {
  beacon('named-seat-1', '/repo/proj', { windowId: 109 });
  const r = send(['--who']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /named-se/);
  assert.equal(r.stderr, '');
});

test('--who names the presence file when a legacy pin backs it', () => {
  const file = path.join(fs.mkdtempSync(path.join(tmp, 'who-file-')), 'presence.json');
  const r = send(['--who'], { AGENT_SWITCHBOARD_DB: undefined, AGENT_MAILBOX_PRESENCE_FILE: file });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, noSeats(file));
});

test('--claim-role says which store it wrote to, and warns when no seat is live there', async () => {
  const db = emptyStore('claim-empty');
  const r = send(['--claim-role', 'lonely-seat'], { AGENT_SWITCHBOARD_DB: db, CLAUDE_CODE_SESSION_ID: 'lonely-1' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stderr.includes(`now holds role lonely-seat in ${db}`), r.stderr);
  // The claim records the claimer's beacon, so the store is no longer empty
  // of live seats: no warning, and --who in that store lists the claimer.
  assert.doesNotMatch(r.stderr, /no live seats/);
  const whoLonely = send(['--who', '--json'], { AGENT_SWITCHBOARD_DB: db });
  assert.ok(JSON.parse(whoLonely.stdout).some((s) => s.sessionId === 'lonely-1'), whoLonely.stdout);

  beacon('claimer-live', '/repo/proj', { windowId: 109 });
  const live = send(['--claim-role', 'busy-seat'], { CLAUDE_CODE_SESSION_ID: 'claimer-live' });
  assert.equal(live.status, 0, live.stderr);
  assert.ok(live.stderr.includes(`now holds role busy-seat in ${dbPath}`), live.stderr);
  assert.doesNotMatch(live.stderr, /no live seats/);
});

test('a message queued for a role warns when no seat is live in that store', () => {
  const db = emptyStore('queue-empty');
  const r = send(['--to', 'role:nobody-here', '--text', 'anyone?'], { AGENT_SWITCHBOARD_DB: db, CLAUDE_CODE_SESSION_ID: 'sender-q' });
  assert.equal(r.status, 3, r.stderr);
  assert.match(r.stderr, noSeats(db));
});

// ---- --who normalisation and the claim nudge ----

const git = (cwd, ...args) => spawnSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf-8' });
const mkRepo = (name) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(tmp, `${name}-`)));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
};

test('--who collapses a subdirectory beacon into its checkout root, one row per seat', () => {
  const repo = mkRepo('who-sub');
  fs.mkdirSync(path.join(repo, 'pkg', 'deep'), { recursive: true });
  beacon('sub-sess-1', repo, { windowId: 109, branch: 'main', repo: 'who-sub' });
  beacon('sub-sess-1', path.join(repo, 'pkg', 'deep'), { branch: 'main', repo: 'who-sub' });
  const rows = JSON.parse(send(['--who', '--json']).stdout).filter((s) => s.sessionId === 'sub-sess-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cwd, repo);
  assert.equal(rows[0].windowId, 109);
  const table = send(['--who']).stdout.split('\n').filter((l) => l.includes('sub-sess'));
  assert.equal(table.length, 1);
});

test('--who shows a detached HEAD as HEAD@<short sha>', () => {
  const repo = mkRepo('who-det');
  git(repo, 'checkout', '-q', '--detach');
  const sha = git(repo, 'rev-parse', '--short', 'HEAD').stdout.trim();
  beacon('det-sess-1', repo, { branch: 'HEAD', repo: 'who-det' });
  const rows = JSON.parse(send(['--who', '--json']).stdout).filter((s) => s.sessionId === 'det-sess-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].branch, `HEAD@${sha}`);
  assert.match(send(['--who']).stdout, new RegExp(`HEAD@${sha}`));
});

test('--who drops a beacon whose worktree was removed when the session has a live row', () => {
  const repo = mkRepo('who-home');
  const wt = mkRepo('who-wt');
  beacon('gone-sess-1', repo, { windowId: 109, branch: 'main', repo: 'who-home' });
  beacon('gone-sess-1', wt, { branch: 'fix/done', repo: 'who-home' });
  fs.rmSync(wt, { recursive: true, force: true });
  const rows = JSON.parse(send(['--who', '--json']).stdout).filter((s) => s.sessionId === 'gone-sess-1');
  assert.deepEqual(rows.map((r) => r.cwd), [repo]);
  assert.doesNotMatch(send(['--who']).stdout, /fix\/done/);
});

test('--who keeps a session whose only row is a removed directory', () => {
  const wt = mkRepo('who-only');
  beacon('gone-sess-2', wt, { windowId: 109, branch: 'fix/only', repo: 'who-only' });
  fs.rmSync(wt, { recursive: true, force: true });
  const rows = JSON.parse(send(['--who', '--json']).stdout).filter((s) => s.sessionId === 'gone-sess-2');
  assert.equal(rows.length, 1);
});

const prompt = (sessionId, extra = {}) => {
  const r = spawnSync('node', [INJECT], {
    encoding: 'utf-8',
    input: JSON.stringify({ session_id: sessionId, cwd: '/repo/proj' }),
    env: childEnv(extra),
    timeout: 30_000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

// Traffic = the session sent a message (a row whose `from` is its key).
const sentFrom = async (sessionId) => {
  const { appendMessage } = await import('../lib/agent-mailbox.mjs');
  appendMessage({ to: 'peer-key__other', from: recipientKey({ cwd: '/repo/proj', sessionId }), priority: 'queue', text: 'hi' });
};

test('the claude hook never nudges a seat with no switchboard traffic', () => {
  assert.doesNotMatch(prompt('nudge-quiet'), /holds no role/);
  assert.doesNotMatch(prompt('nudge-quiet'), /holds no role/);
});

test('the claude hook nudges a role-less seat once, after it first sends', async () => {
  await sentFrom('nudge-1');
  const first = prompt('nudge-1');
  assert.match(first, /holds no role/);
  assert.match(first, /agent-send\.mjs --claim-role proj-<purpose>|agent-send\.mjs --claim-role [a-z0-9-]+-<purpose>/);
  assert.match(first, /lost when the window closes/);
  assert.doesNotMatch(prompt('nudge-1'), /holds no role/);
});

test('the nudge still fires when another hook recorded presence first (parallel hooks)', async () => {
  // A host's own presence hook runs beside mailbox-inject in the same prompt
  // and may write this session's beacon before it: that must not read as
  // "not the first prompt".
  beacon('nudge-race', '/repo/proj');
  await sentFrom('nudge-race');
  assert.match(prompt('nudge-race'), /holds no role/);
  assert.doesNotMatch(prompt('nudge-race'), /holds no role/);
});

test('retention drops seat_nudges rows after 14 days', async () => {
  const { markNudged } = await roles();
  const { pruneRetention, RETENTION_MS } = await import('../lib/store.mjs');
  const now = Date.now();
  await withDb((db) => {
    assert.equal(markNudged(db, 'old-nudge', now - RETENTION_MS - 1000), true);
    assert.equal(markNudged(db, 'old-nudge', now), false);
    assert.equal(markNudged(db, 'new-nudge', now), true);
    pruneRetention(db, { now });
    const left = db.all('SELECT session_id FROM seat_nudges').map((r) => r.session_id);
    assert.ok(!left.includes('old-nudge'));
    assert.ok(left.includes('new-nudge'));
  });
});

test('retention drops a stale seat_claim_refusals row, so the notice can fire again', async () => {
  const { markClaimRefusal } = await roles();
  const { pruneRetention, RETENTION_MS } = await import('../lib/store.mjs');
  const now = Date.now();
  await withDb((db) => {
    assert.equal(markClaimRefusal(db, 'old-refusal', { role: 'r', detail: 'd', now: now - RETENTION_MS - 1000 }), true);
    assert.equal(markClaimRefusal(db, 'old-refusal', { role: 'r', detail: 'd', now }), false);
    assert.equal(markClaimRefusal(db, 'new-refusal', { role: 'r', detail: 'd', now }), true);
    pruneRetention(db, { now });
    const left = db.all("SELECT session_id FROM seat_claim_refusals WHERE session_id LIKE '%refusal'").map((r) => r.session_id);
    assert.deepEqual(left, ['new-refusal']);
  });
});

test('no nudge for a seat that holds a role or launched with AGENT_SEAT_ROLE', async () => {
  const { claimRole } = await roles();
  await withDb((db) => claimRole(db, { role: 'nudge-held', sessionId: 'nudge-2', cwd: '/repo/proj' }));
  assert.doesNotMatch(prompt('nudge-2'), /holds no role/);
  assert.doesNotMatch(prompt('nudge-3', { AGENT_SEAT_ROLE: 'nudge-env' }), /holds no role/);
});
