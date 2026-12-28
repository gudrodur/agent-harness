// Digest hold: a priority:'digest' row waits for a turn-end drain point.
//
// A periodic record-only watch must not interrupt a seat mid-turn, so the
// consumer partitions the inbox at drain time: at a mid-turn point (tool,
// prompt, steer) a young digest row is SKIPPED — left unacked, neither shown
// nor acked — and at a turn-end point (stop, idle) it is released with
// everything else. A digest row older than the max-hold tunable releases at
// any point, so a seat that never ends a turn still gets it. Unlabeled rows
// are never held, and an unknown priority is immediate (fail-open).
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/mailbox-digest.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { startStubServer, writeRegistry } from './helpers/opencode-stub.mjs';
import {
  appendMessage, readUnacked, readUnackedByRoles, readRows,
  partitionForDrain, digestMaxHoldMs, PRIORITIES,
} from '../lib/agent-mailbox.mjs';
import { procStat, currentBootId } from '../lib/presence.mjs';

const run = promisify(execFile);
const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
const TOOL_HOOK = fileURLToPath(new URL('../hooks/claude/mailbox-tool.mjs', import.meta.url));
const INJECT_HOOK = fileURLToPath(new URL('../hooks/claude/mailbox-inject.mjs', import.meta.url));
const STOP_HOOK = fileURLToPath(new URL('../hooks/claude/mailbox-stop.mjs', import.meta.url));

let dir;
let mboxDir;
let presFile;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mbox-digest-'));
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS;
});

let n = 0;
beforeEach(() => {
  n += 1;
  mboxDir = path.join(dir, `mbox-${n}`);
  presFile = path.join(dir, `presence-${n}.json`);
  fs.mkdirSync(mboxDir, { recursive: true });
});

const texts = (entries) => entries.map(({ row }) => row.text).sort();

// ---- T1: partitionForDrain -------------------------------------------------

test('digest is a sendable priority; the closed set still rejects unknown ones at append', () => {
  assert.ok(PRIORITIES.includes('digest'));
  assert.throws(
    () => appendMessage({ to: '-r__s1', from: 'x', priority: 'whenever', text: 'no', dir: mboxDir }),
    /priority must be one of/,
  );
});

test('digest rows are held at tool/prompt/steer and released at stop/idle; other rows never held', () => {
  appendMessage({ to: '-r__s1', from: 'watch', priority: 'digest', text: 'DIGEST-NOTE', dir: mboxDir });
  appendMessage({ to: '-r__s1', from: 'boss', priority: 'now', text: 'NOW-NOTE', dir: mboxDir });
  appendMessage({ to: '-r__s1', from: 'boss', priority: 'queue', text: 'QUEUE-NOTE', dir: mboxDir });
  // A row written before the digest priority existed, with no priority at all:
  // fail-open means immediate at every point. appendMessage's closed set
  // rejects an absent priority, so such a row only arrives via disk or an
  // older writer; write it straight to the store file, bypassing append.
  fs.appendFileSync(
    path.join(mboxDir, '-r__s1.jsonl'),
    `${JSON.stringify({ id: 'unlabeled-1', ts: new Date().toISOString(), from: 'old', to: '-r__s1', text: 'UNLABELED-NOTE' })}\n`,
  );
  const found = readUnacked('-r__s1', { dir: mboxDir }).map((row) => ({ key: '-r__s1', row }));

  for (const point of ['tool', 'prompt', 'steer']) {
    const { deliver, held } = partitionForDrain(found, point);
    assert.deepEqual(texts(held), ['DIGEST-NOTE'], `${point} holds the digest row`);
    assert.deepEqual(texts(deliver), ['NOW-NOTE', 'QUEUE-NOTE', 'UNLABELED-NOTE'], `${point} delivers the rest`);
  }
  for (const point of ['stop', 'idle']) {
    const { deliver, held } = partitionForDrain(found, point);
    assert.deepEqual(held, [], `${point} releases everything`);
    assert.deepEqual(texts(deliver), ['DIGEST-NOTE', 'NOW-NOTE', 'QUEUE-NOTE', 'UNLABELED-NOTE']);
  }
  // An unknown drain point fails open: deliver, never lose mail by holding it.
  assert.equal(partitionForDrain(found, 'whenever').deliver.length, 4);
});

test('a digest row older than the max-hold releases at any point', () => {
  const hourAgo = Date.now() - 60 * 60_000;
  appendMessage({ to: '-r__s2', from: 'watch', priority: 'digest', text: 'OLD-DIGEST', now: hourAgo, dir: mboxDir });
  appendMessage({ to: '-r__s2', from: 'watch', priority: 'digest', text: 'FRESH-DIGEST', dir: mboxDir });
  const found = readUnacked('-r__s2', { dir: mboxDir }).map((row) => ({ key: '-r__s2', row }));
  const { deliver, held } = partitionForDrain(found, 'tool');
  assert.deepEqual(texts(deliver), ['OLD-DIGEST']);
  assert.deepEqual(texts(held), ['FRESH-DIGEST']);
});

test('a future-stamped digest row releases at once when the hold is off, and is still held at the default max-hold', () => {
  // A row stamped ahead of the reader clock has negative age. The documented
  // contract is that maxHoldMs 0 switches the hold off entirely (every digest
  // row releases at once), future-stamped ones included; at the default
  // max-hold the same row is still young and stays held mid-turn.
  const now = Date.now();
  appendMessage({ to: '-r__s3', from: 'watch', priority: 'digest', text: 'FUTURE-DIGEST', now: now + 60 * 60_000, dir: mboxDir });
  const found = readUnacked('-r__s3', { dir: mboxDir }).map((row) => ({ key: '-r__s3', row }));
  const off = partitionForDrain(found, 'tool', { now, maxHoldMs: 0 });
  assert.deepEqual(texts(off.deliver), ['FUTURE-DIGEST'], 'hold off: a future-stamped digest row releases at once');
  assert.deepEqual(off.held, []);
  const heldByDefault = partitionForDrain(found, 'tool', { now, maxHoldMs: 30 * 60_000 });
  assert.deepEqual(texts(heldByDefault.held), ['FUTURE-DIGEST'], 'default max-hold: the clamp must not leak a future row mid-turn');
  assert.deepEqual(heldByDefault.deliver, []);
});

test('the max-hold tunable defaults to 30 minutes and invalid values fall back to it', () => {
  delete process.env.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS;
  assert.equal(digestMaxHoldMs(), 30 * 60_000);
  process.env.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS = '60000';
  assert.equal(digestMaxHoldMs(), 60_000);
  process.env.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS = '0';
  assert.equal(digestMaxHoldMs(), 0, 'zero switches the hold off: every digest row releases');
  for (const bad of ['soon', '-5', '']) {
    process.env.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS = bad;
    assert.equal(digestMaxHoldMs(), 30 * 60_000, `invalid '${bad}' falls back to the default`);
  }
  delete process.env.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS;
});

test('topic collapse still withdraws a held digest row on a same-topic resend', () => {
  appendMessage({ to: '-r__s3', from: 'watch', priority: 'digest', text: 'TOPIC-V1', topic: 'watch-x', dir: mboxDir });
  const foundV1 = readUnacked('-r__s3', { dir: mboxDir }).map((row) => ({ key: '-r__s3', row }));
  assert.deepEqual(texts(partitionForDrain(foundV1, 'tool').held), ['TOPIC-V1']);
  appendMessage({ to: '-r__s3', from: 'watch', priority: 'digest', text: 'TOPIC-V2', topic: 'watch-x', dir: mboxDir });
  const live = readUnacked('-r__s3', { dir: mboxDir });
  assert.equal(live.length, 1, 'only the newest row of the topic survives');
  assert.equal(live[0].text, 'TOPIC-V2');
  assert.ok((live[0].supersedes ?? 0) >= 1, 'the survivor counts the withdrawn row');
  const withdrawn = readRows('-r__s3', { dir: mboxDir }).filter((r) => typeof r.withdraw === 'string');
  assert.equal(withdrawn.length, 1, 'the held row was withdrawn, not delivered twice');
});

test('a held digest row queued for a role reaches the next holder unacked', () => {
  appendMessage({ to: 'role:digest-watch', from: 'watch', priority: 'digest', text: 'ROLE-DIGEST', dir: mboxDir });
  const forRole = readUnackedByRoles(['digest-watch'], { dir: mboxDir });
  assert.equal(forRole.length, 1, 'the role queue holds the row for whoever claims the role next');
  assert.deepEqual(texts(partitionForDrain(forRole, 'steer').held), ['ROLE-DIGEST']);
  assert.deepEqual(texts(partitionForDrain(forRole, 'idle').deliver), ['ROLE-DIGEST']);
  // Nothing was acked or withdrawn by partitioning: it is a read-side view.
  assert.equal(readUnacked('role:digest-watch', { dir: mboxDir }).length, 1);
});

// ---- T3: Claude hooks ------------------------------------------------------

const runHook = (hook, env = {}, payload) => spawnSync('node', [hook], {
  input: JSON.stringify(payload),
  encoding: 'utf-8',
  env: isolatedEnv({
    HOME: dir,
    AGENT_SWITCHBOARD_DIR: dir,
    AGENT_MAILBOX_DIR: mboxDir,
    AGENT_SWITCHBOARD_PRESENCE_FILE: presFile,
    ...env,
  }),
});

test('PostToolUse shows only the immediate row; Stop shows both, digest included, once', () => {
  appendMessage({ to: '-repo-t__hook1', from: 'watch', priority: 'digest', text: 'HOOK-DIGEST', dir: mboxDir });
  appendMessage({ to: '-repo-t__hook1', from: 'boss', priority: 'now', text: 'HOOK-NOW', dir: mboxDir });

  const tool = runHook(TOOL_HOOK, {}, { cwd: '/repo/t', session_id: 'hook1', hook_event_name: 'PostToolUse', tool_name: 'Bash' });
  assert.equal(tool.status, 0);
  const toolOut = tool.stdout ? JSON.parse(tool.stdout) : null;
  assert.ok(toolOut?.hookSpecificOutput?.additionalContext.includes('HOOK-NOW'), 'the immediate row lands at the tool boundary');
  assert.ok(!String(toolOut?.hookSpecificOutput?.additionalContext).includes('HOOK-DIGEST'), 'the digest row does not interrupt mid-turn');
  assert.deepEqual(readUnacked('-repo-t__hook1', { dir: mboxDir }).map((r) => r.text), ['HOOK-DIGEST'], 'held, not acked');

  const stop = runHook(STOP_HOOK, {}, { cwd: '/repo/t', session_id: 'hook1', hook_event_name: 'Stop' });
  assert.equal(stop.status, 0);
  const stopOut = JSON.parse(stop.stdout);
  assert.match(stopOut.reason, /HOOK-DIGEST/, 'the digest row is released at turn end');
  assert.deepEqual(readUnacked('-repo-t__hook1', { dir: mboxDir }), [], 'both rows acked by their drains, digest once');

  // Standing alone at turn end (no mid-turn drain ran first), one Stop shows
  // the whole mixed inbox combined in a single reason block.
  appendMessage({ to: '-repo-t__hook1', from: 'watch', priority: 'digest', text: 'HOOK-DIGEST-2', dir: mboxDir });
  appendMessage({ to: '-repo-t__hook1', from: 'boss', priority: 'now', text: 'HOOK-NOW-2', dir: mboxDir });
  const stop2 = runHook(STOP_HOOK, {}, { cwd: '/repo/t', session_id: 'hook1', hook_event_name: 'Stop' });
  const stop2Out = JSON.parse(stop2.stdout);
  assert.match(stop2Out.reason, /HOOK-DIGEST-2/);
  assert.match(stop2Out.reason, /HOOK-NOW-2/);
  assert.deepEqual(readUnacked('-repo-t__hook1', { dir: mboxDir }), []);
});

test('UserPromptSubmit (inject) also skips a young digest row', () => {
  appendMessage({ to: '-repo-t__hook2', from: 'watch', priority: 'digest', text: 'INJECT-DIGEST', dir: mboxDir });
  const res = runHook(INJECT_HOOK, {}, { cwd: '/repo/t', session_id: 'hook2', hook_event_name: 'UserPromptSubmit' });
  assert.equal(res.status, 0);
  assert.ok(!res.stdout.includes('INJECT-DIGEST'), 'no mid-turn-style interruption at the prompt either');
  assert.equal(readUnacked('-repo-t__hook2', { dir: mboxDir }).length, 1, 'still queued for the turn-end drain');
});

// ---- T2: agent-send --digest against a fake OpenCode server ----------------

const SID = 'ses_digestHold000001';
const SID_KEY = `-repo-a__${SID}`;

const writeBeacon = () => {
  const now = new Date().toISOString();
  const st = procStat(process.pid);
  fs.writeFileSync(presFile, JSON.stringify({
    beacons: [{
      sessionId: SID, cwd: '/repo/a', branch: 'main', repo: 'x/repo', mailbox: true,
      windowId: 991001, firstTick: now, lastTick: now,
      ...(st ? { hostPid: process.pid, hostStart: st.start, bootId: currentBootId() } : {}),
    }],
  }));
};

const sendEnv = (registry) => ({
  HOME: dir,
  AGENT_SWITCHBOARD_DIR: dir,
  AGENT_MAILBOX_DIR: mboxDir,
  AGENT_MAILBOX_PRESENCE_FILE: presFile,
  AGENT_MAILBOX_KITTY: path.join(dir, 'no-kitty'),
  AGENT_SWITCHBOARD_OPENCODE_SERVICE: registry,
  AGENT_SEND_BUDGET_S: '2',
});

const runSend = async (args, env) => {
  try {
    const r = await run(process.execPath, [SEND, ...args], { encoding: 'utf8', timeout: 40_000, env: isolatedEnv(env) });
    return { code: 0, out: r.stdout ?? '', err: r.stderr ?? '' };
  } catch (e) {
    return { code: e.code ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
};

test('--digest parks the row (exit 3), posts nothing to the OpenCode server, and --status reports pending', async () => {
  const stub = await startStubServer();
  const reg = writeRegistry(dir, stub.port, stub.password, { file: path.join(dir, `reg-digest-${n}.json`) });
  writeBeacon();
  try {
    const r = await runSend(['--to', SID, '--digest', '--text', 'DIGEST-SEND'], sendEnv(reg));
    assert.equal(r.code, 3, `exit 3 (parked pending), got ${r.code}: ${r.err}`);
    assert.equal(stub.state.prompts.length, 0, 'no prompt was POSTed to the server');
    assert.equal(stub.state.requests.filter((q) => q.method === 'POST').length, 0, 'no POST of any kind');
    const rows = readUnacked(SID_KEY, { dir: mboxDir });
    assert.equal(rows.length, 1, 'the row is parked in the mailbox');
    assert.equal(rows[0].priority, 'digest');
    assert.equal(rows[0].text, 'DIGEST-SEND');

    const st = await runSend(['--status', '--id', rows[0].id], sendEnv(reg));
    assert.equal(st.code, 3, '--status agrees the row is pending');
    assert.match(st.out, /^pending/, st.out);
  } finally {
    await stub.close();
  }
});

// ---- T5: flag guards and the unchanged no-flag path -------------------------

test('--digest combined with an interrupt mode is a usage error', async () => {
  writeBeacon();
  for (const flag of ['--now', '--stop', '--queue']) {
    const r = await runSend(['--to', SID, '--digest', flag, '--text', 'nope'], sendEnv(path.join(dir, 'no-reg.json')));
    assert.equal(r.code, 2, `${flag}: usage exit 2, got ${r.code}: ${r.err}`);
    assert.match(r.err, /--digest/, `${flag}: the refusal names --digest`);
  }
  const idle = await runSend(['--to', SID, '--digest', '--idle-when', 'READY', '--text', 'nope'], sendEnv(path.join(dir, 'no-reg.json')));
  assert.equal(idle.code, 2, `--idle-when: usage exit 2, got ${idle.code}: ${idle.err}`);
  assert.deepEqual(readUnacked(SID_KEY, { dir: mboxDir }), [], 'nothing was queued by a refused combination');
});

test('an unknown flag is still refused (the parser stays closed)', async () => {
  const r = await runSend(['--digestt', '--text', 'nope'], sendEnv(path.join(dir, 'no-reg.json')));
  assert.equal(r.code, 1, 'unknown arguments exit 1 (the pre-existing die() default)');
  assert.match(r.err, /unknown argument: --digestt/);
});
