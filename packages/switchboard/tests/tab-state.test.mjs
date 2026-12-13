// Tests for tab-state.sh: proof by STATE for a delegated Claude Code or
// OpenCode tab (busy, idle or unknown, and which session).
//
// The kitty stub serves one canned window (id 991001, the test process pid,
// a fixed cwd, created_at now in ns). A Claude tab is a sessions/<pid>.json
// record plus a transcript; an OpenCode tab is rows in a fixture opencode.db.
//
// Run: node --test tests/tab-state.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { fileURLToPath } from 'node:url';
import * as BG from './fixtures/claude-background-screens.mjs';
const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../bin/tab-state.sh', import.meta.url));
const WID = '991001';
const WCWD = path.join(os.tmpdir(), 'example-tab-state');

let binDir, sessDir;

// Every run points OPENCODE_TAB_DB at a path that does not exist, so no test
// can read the live opencode store by accident: a fixture that wants the
// opencode path passes its own. (An empty value would NOT disable it —
// ${OPENCODE_TAB_DB:-default} treats empty as unset.)
const NO_OPENCODE_DB = () => path.join(sessDir, 'no-such-opencode.db');

const nowIso = () => new Date().toISOString();
const nowMs = () => Date.now();
const createdNs = () => String(Date.now() * 1e6);


before(async () => {
  binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabstate-bin-'));
  sessDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabstate-sess-'));
  await fs.writeFile(path.join(sessDir, 'pid'), String(process.pid));
  const stub = [
    '#!/usr/bin/env bash',
    `state=${JSON.stringify(sessDir)}`,
    'if [ "$1/$2" = "@ /ls" ] || [ "$1" = "@" -a "$2" = "ls" ]; then',
    '  echo ls >> "$state/ls-calls"',
    '  if [ -f "$state/down" ]; then echo "Error: Failed to connect to unix:/nowhere" >&2; exit 1; fi',
    '  if [ -f "$state/no-window" ]; then printf \'[]\\n\'; exit 0; fi',
    '  pid=$(cat "$state/pid")',
    '  created=$(cat "$state/created" 2>/dev/null || date +%s%N)',
    '  fg=\'[]\'',
    '  [ -f "$state/claude-pid" ] && fg=$(printf \'[{"pid":%s,"cmdline":["/usr/bin/claude"]}]\' "$(cat "$state/claude-pid")")',
    '  [ -f "$state/oc-client" ] && fg=$(printf \'[{"pid":2147000000,"cmdline":%s}]\' "$(cat "$state/oc-client")")',
    `  printf '[{"tabs":[{"title":"mock","windows":[{"id":${WID},"title":"mock","pid":%s,"cwd":${JSON.stringify(WCWD)},"created_at":%s,"foreground_processes":%s}]}]}]\\n' "$pid" "$created" "$fg"`,
    '  exit 0',
    'fi',
    '# the screen a test wrote, else an empty one',
    'if [ "$2" = get-text ]; then [ -f "$state/screen" ] && cat "$state/screen"; exit 0; fi',
    'exit 0',
    '',
  ].join('\n');
  await fs.writeFile(path.join(binDir, 'kitty'), stub, { mode: 0o755 });
  await fs.writeFile(path.join(sessDir, 'created'), createdNs());
});

after(async () => {
  await fs.rm(binDir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(sessDir, { recursive: true, force: true }).catch(() => {});
});

const clearLinks = async () => {
  for (const f of await fs.readdir(sessDir)) {
    if (f === 'no-window' || f === 'claude-pid' || f === 'oc-client' || f === 'down' || f === 'ls-calls' || f === 'screen') await fs.rm(path.join(sessDir, f), { force: true });
  }
};

// The window's foreground process is an OpenCode client with this argv, as `kitty @ ls` lists it.
const setClient = (argv) => fs.writeFile(path.join(sessDir, 'oc-client'), JSON.stringify(argv));
const clientOf = (sid) => ['/home/x/opencode', '--session', sid];

const runScript = async (args, extraEnv = {}) => {
  try {
    const r = await run(SCRIPT, args, {
      env: isolatedEnv({
        PATH: `${binDir}:${process.env.PATH}`,
        OPENCODE_TAB_DB: NO_OPENCODE_DB(),
        CLAUDE_SESSIONS_DIR: path.join(sessDir, 'claude-sessions'), CLAUDE_PROJECTS_DIR: path.join(sessDir, 'claude-projects'), ...extraEnv,
      }),
      timeout: 30_000,
    });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { code: e.code ?? 1, out: e.stdout ?? '', err: e.stderr ?? '' };
  }
};
test('an absent window exits 1', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'no-window'), '');
  const r = await runScript([WID]);
  assert.equal(r.code, 1, `${r.out}${r.err}`);
  assert.match(r.err, new RegExp(`no such window: ${WID}`));
});

test('--watch on a gone window ends with state=gone, never waits forever', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'no-window'), '');
  const child = spawn(SCRIPT, [WID, '--watch', '--interval=1'], {
    env: isolatedEnv({ PATH: `${binDir}:${process.env.PATH}`, OPENCODE_TAB_DB: NO_OPENCODE_DB() }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  assert.match(out, /state=gone reason=no-such-window/);
});

test('--watch reports gone when the window closes mid-watch', async () => {
  await clearLinks();
  await setupClaude({ status: 'idle' });
  const child = spawn(SCRIPT, [WID, '--watch', '--interval=1'], {
    env: isolatedEnv({
      PATH: `${binDir}:${process.env.PATH}`, OPENCODE_TAB_DB: NO_OPENCODE_DB(),
      CLAUDE_SESSIONS_DIR: path.join(sessDir, 'claude-sessions'), CLAUDE_PROJECTS_DIR: path.join(sessDir, 'claude-projects'),
    }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => setTimeout(r, 2500));
  await fs.writeFile(path.join(sessDir, 'no-window'), '');
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0);
  const states = out.trim().split('\n').map((l) => /state=([a-z]+)/.exec(l)?.[1]);
  assert.deepEqual(states, ['idle', 'gone']);
});

// An OpenCode tab has no per-tab file. Its session and turns are rows in
// opencode.db: `session_v2` (one per session, naming its `directory` and
// `time_created`) and `session_message` (one per turn element: `user`,
// `assistant`, `idle`, `shell`, ... with `seq` the counter a send proof
// watches grow). Shapes below are trimmed copies of the live store, 2026-10-22.

const OC_SID = 'ses_test0000000000000open';

// Writes a two-table opencode store; returns its path and directory.
const writeOpenCodeDb = async (rows, opts = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabstate-oc-'));
  const file = path.join(dir, 'opencode.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, directory TEXT, model TEXT, parent_id TEXT,
    time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT)`);
  db.exec(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
    time_created INTEGER, time_updated INTEGER, data TEXT)`);
  const created = opts.timeCreated ?? Date.now();
  db.prepare('INSERT INTO session_v2 (id, directory, model, parent_id, time_created, time_updated, time_idle, idle_outcome) VALUES (?,?,?,?,?,?,?,?)')
    .run(OC_SID, opts.directory ?? WCWD, '{"id":"m","providerID":"opencode"}', opts.parentId ?? null,
      created, created, opts.timeIdle ?? null, opts.idleOutcome ?? null);
  const ins = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)');
  rows.forEach((r, i) => ins.run(`m-${i}`, OC_SID, r.type, r.seq, r.ts, r.ts, JSON.stringify(r.data)));
  db.close();
  return { dir, file };
};
const ocUser = (text, seq, ts) => ({ type: 'user', seq, ts, data: { time: { created: ts }, text } });
const ocIdle = (seq, ts) => ({ type: 'idle', seq, ts, data: { time: { created: ts }, outcome: 'succeeded' } });
const ocAssistant = (seq, ts, tool) => ({
  type: 'assistant', seq, ts,
  data: { time: { created: ts }, content: [{ type: 'reasoning', text: 'thinking' }, { type: 'tool', name: tool, state: { status: 'running' } }] },
});

test('a trailing opencode assistant row with a tool call reports busy tool=shell source=opencode-db', async () => {
  await clearLinks();
  await setClient(clientOf(OC_SID));
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([ocUser('carry it out', 4, t - 9000), ocAssistant(11, t - 1000, 'shell')]);
  try {
    const r = await runScript([WID], { OPENCODE_TAB_DB: file });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /state=busy/);
    assert.match(r.out, /tool=shell/);
    assert.match(r.out, new RegExp(`session=opencode:${OC_SID}`));
    assert.match(r.out, /lines=11/);
    const j = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
    assert.equal(j.state, 'busy');
    assert.equal(j.tool, 'shell');
    assert.equal(j.source, 'opencode-db');
    assert.equal(j.session, `opencode:${OC_SID}`);
    assert.equal(j.lines, 11);
    assert.equal(j.pid, Number(process.pid));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a trailing opencode idle row reports idle tool=- jobs=0 source=opencode-db', async () => {
  await clearLinks();
  await setClient(clientOf(OC_SID));
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([
    ocUser('carry it out', 4, t - 9000), ocAssistant(11, t - 5000, 'shell'), ocIdle(12, t - 1000),
  ], { timeIdle: t - 1000, idleOutcome: 'succeeded' });
  try {
    const r = await runScript([WID], { OPENCODE_TAB_DB: file });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /state=idle/);
    assert.match(r.out, /tool=-/);
    assert.match(r.out, /jobs=0/);
    assert.match(r.out, /lines=12/);
    assert.match(r.out, new RegExp(`session=opencode:${OC_SID}`));
    const j = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
    assert.equal(j.state, 'idle');
    assert.equal(j.source, 'opencode-db');
    assert.deepEqual(j.jobs, []);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('a trailing opencode shell row after an idle turn is background work, not a turn', async () => {
  // 2026-11-27: every seat arms the CI inbox watch, which writes a `shell` row
  // after the turn's `idle`. Reading the newest row as decisive made every such
  // seat busy for ever, and a queued send waited 3,860 s on two empty composers.
  await clearLinks();
  await setClient(clientOf(OC_SID));
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([
    ocUser('carry it out', 4, t - 9000), ocAssistant(11, t - 5000, 'shell'), ocIdle(12, t - 4000),
    { type: 'shell', seq: 13, ts: t - 1000, data: { time: { created: t - 1000 }, command: 'ci-inbox-watch' } },
  ], { timeIdle: t - 4000, idleOutcome: 'succeeded' });
  try {
    const r = await runScript([WID], { OPENCODE_TAB_DB: file });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /state=idle/, 'a background shell does not keep the seat busy');
    const j = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
    assert.equal(j.state, 'idle');
    assert.equal(j.source, 'opencode-db');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('an opencode window is read off the session its client names, not the newest in the directory', async () => {
  // 2026-11-27: every seat in one checkout shares a directory, so the newest
  // session there was another window's, and two idle seats were read as busy.
  await clearLinks();
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([
    ocUser('carry it out', 4, t - 9000), ocIdle(12, t - 8000),
  ], { timeCreated: t - 60_000, timeIdle: t - 8000, idleOutcome: 'succeeded' });
  // A newer session in the same directory, mid-turn: what the directory rule picks.
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO session_v2 (id, directory, model, parent_id, time_created, time_updated, time_idle, idle_outcome) VALUES (?,?,?,?,?,?,?,?)')
    .run('ses_newer00000000000other', WCWD, '{"id":"m"}', null, t - 1000, t - 1000, null, null);
  db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)')
    .run('m-other-1', 'ses_newer00000000000other', 'assistant', 3, t - 500, t - 500, JSON.stringify({ content: [{ type: 'tool', name: 'bash' }] }));
  db.close();
  // The window's client names its own session in argv.
  const procDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabstate-proc-'));
  await fs.mkdir(path.join(procDir, String(process.pid)), { recursive: true });
  await fs.writeFile(path.join(procDir, String(process.pid), 'cmdline'), `/home/x/opencode\0--session\0${OC_SID}\0`);
  try {
    const r = await runScript([WID], { OPENCODE_TAB_DB: file, TAB_STATE_PROC_DIR: procDir });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /state=idle/, 'the named session is idle even though the newest in the directory is busy');
    assert.match(r.out, new RegExp(`session=opencode:${OC_SID}`));
    // A client that names no session is never read off the directory: the
    // newest session there is some other window's.
    await fs.rm(path.join(procDir, String(process.pid)), { recursive: true, force: true });
    await setClient(['/home/x/opencode']);
    const bare = await runScript([WID], { OPENCODE_TAB_DB: file, TAB_STATE_PROC_DIR: procDir });
    assert.match(bare.out, /state=unknown/);
    assert.match(bare.out, /reason=opencode-session-unnamed/);
    assert.doesNotMatch(bare.out, /ses_newer/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(procDir, { recursive: true, force: true });
  }
});

// Several `opencode mini` clients share one server and one directory, each
// started as `opencode mini --server <url> --prompt "<brief>"` with no
// `--session`. The server stores the prompt as the session's first user
// message, which is the one proof binding such a client to its session.
const BRIEF_A = 'Read /notes/brief-alpha-lane.md and carry it out in full.';
const BRIEF_B = 'Read /notes/brief-bravo-lane.md and carry it out in full.';
const BRIEF_C = 'Read /notes/brief-charlie-lane.md and carry it out in full.';
const miniOf = (brief) => ['/home/x/opencode', 'mini', '--server', 'http://127.0.0.1:49374', '--model', 'p/m#high', '--prompt', brief];

// A store with one top-level session per entry, each opened by its brief, the
// last one newest. `at` is the creation time of the first.
const writeLaneStore = async (lanes, { base = Date.now() - 20_000 } = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabstate-lanes-'));
  const file = path.join(dir, 'opencode.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, directory TEXT, model TEXT, parent_id TEXT,
    time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT)`);
  db.exec(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
    time_created INTEGER, time_updated INTEGER, data TEXT)`);
  const insS = db.prepare('INSERT INTO session_v2 (id, directory, model, parent_id, time_created, time_updated, time_idle, idle_outcome) VALUES (?,?,?,?,?,?,?,?)');
  const insM = db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)');
  lanes.forEach((l, i) => {
    const t = base + i * 1000;
    insS.run(l.id, WCWD, '{"id":"m"}', null, t, t, t + 500, 'succeeded');
    insM.run(`u-${l.id}`, l.id, 'user', 1, t, t, JSON.stringify({ time: { created: t }, text: l.brief }));
    insM.run(`i-${l.id}`, l.id, 'idle', 2 + i, t + 500, t + 500, JSON.stringify({ time: { created: t + 500 }, outcome: 'succeeded' }));
  });
  db.close();
  return { dir, file };
};

test('a mini client is read off the session its --prompt opened, not the newest in the directory', async () => {
  // 2026-11-29: three lanes were started in one directory within seconds. Two
  // windows were read as the newest lane's session and their notes went there.
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'created'), String((Date.now() - 60_000) * 1e6));
  const { dir, file } = await writeLaneStore([
    { id: 'ses_laneAlpha0000000000001', brief: BRIEF_A },
    { id: 'ses_laneBravo0000000000002', brief: BRIEF_B },
    { id: 'ses_laneCharlie00000000003', brief: BRIEF_C },
  ]);
  try {
    for (const [brief, want] of [[BRIEF_A, 'ses_laneAlpha0000000000001'], [BRIEF_B, 'ses_laneBravo0000000000002'], [BRIEF_C, 'ses_laneCharlie00000000003']]) {
      await setClient(miniOf(brief));
      const j = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
      assert.equal(j.session, `opencode:${want}`, `the brief ${brief} opened ${want}`);
      assert.equal(j.state, 'idle');
    }
  } finally {
    await fs.writeFile(path.join(sessDir, 'created'), createdNs());
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable OpenCode store says once that the degraded path is in use, and the verdict is unchanged', async () => {
  await clearLinks();
  const bad = path.join(sessDir, 'corrupt-opencode.db');
  await fs.writeFile(bad, 'this is not sqlite');
  await setClient(miniOf(BRIEF_A));
  try {
    const r = await runScript([WID, '--json'], { OPENCODE_TAB_DB: bad });
    const lines = r.err.split('\n').filter((l) => l.startsWith('opencode-client-session: '));
    assert.equal(lines.length, 1, r.err);
    assert.match(lines[0], /older directory-based choice is used/);
    assert.equal(JSON.parse(r.out).session ?? '', '', 'no session was invented from the unreadable store');
    // A store that is simply absent is the ordinary no-OpenCode case: silent.
    const quiet = await runScript([WID, '--json'], { OPENCODE_TAB_DB: NO_OPENCODE_DB() });
    assert.equal(quiet.err, '');
  } finally {
    await fs.rm(bad, { force: true });
  }
});

test('a prompt that matches no session, or two, is unproven and names no session', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'created'), String((Date.now() - 60_000) * 1e6));
  const { dir, file } = await writeLaneStore([
    { id: 'ses_laneAlpha0000000000001', brief: BRIEF_A },
    { id: 'ses_laneRerun0000000000002', brief: BRIEF_A },
    { id: 'ses_laneBravo0000000000003', brief: BRIEF_B },
  ]);
  try {
    await setClient(miniOf(BRIEF_A));
    const twice = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
    assert.equal(twice.state, 'unknown');
    assert.equal(twice.session, '');
    assert.match(twice.reason, /^opencode-session-ambiguous/);
    await setClient(miniOf(BRIEF_C));
    const none = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
    assert.equal(none.state, 'unknown');
    assert.equal(none.session, '');
    assert.match(none.reason, /^opencode-session-/);
  } finally {
    await fs.writeFile(path.join(sessDir, 'created'), createdNs());
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a session older than the window is not what its prompt opened', async () => {
  // The same brief run again later: the earlier session has the same first
  // message but began before this window did.
  await clearLinks();
  const { dir, file } = await writeLaneStore([
    { id: 'ses_laneOld000000000000001', brief: BRIEF_A },
    { id: 'ses_laneNew000000000000002', brief: BRIEF_A },
  ], { base: Date.now() - 600_000 });
  // Move the second session to just after the window was created.
  const db = new DatabaseSync(file);
  db.prepare('UPDATE session_v2 SET time_created = ? WHERE id = ?').run(Date.now() + 1000, 'ses_laneNew000000000000002');
  db.close();
  try {
    await setClient(miniOf(BRIEF_A));
    const j = JSON.parse((await runScript([WID, '--json'], { OPENCODE_TAB_DB: file })).out);
    assert.equal(j.session, 'opencode:ses_laneNew000000000000002');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a window that runs no OpenCode client is not given a session by its directory', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'oc-client'), JSON.stringify(['/usr/bin/bash']));
  const { dir, file } = await writeLaneStore([{ id: 'ses_laneAlpha0000000000001', brief: BRIEF_A }], { base: Date.now() + 1000 });
  try {
    const r = await runScript([WID], { OPENCODE_TAB_DB: file });
    assert.match(r.out, /state=unknown/);
    assert.match(r.out, /reason=no-session-file/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('--watch reports an opencode tab\'s transitions from opencode.db', async () => {
  // The watch loop has its own call site (resolve_candidates runs each tick, so
  // a tab that starts as a non-tab must be re-identified), and it is the mode a
  // supervisor actually leaves running.
  await clearLinks();
  await setClient(clientOf(OC_SID));
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([ocUser('carry it out', 4, t - 9000), ocIdle(12, t - 1000)]);
  const child = spawn(SCRIPT, [WID, '--watch', '--interval=1'], {
    env: isolatedEnv({
      PATH: `${binDir}:${process.env.PATH}`,
      OPENCODE_TAB_DB: file,
    }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  try {
    await new Promise((r) => setTimeout(r, 2500));
    const db = new DatabaseSync(file);
    // The watch child reads this same file every second. Without a busy
    // timeout a commit that meets its read lock throws SQLITE_BUSY ("database
    // is locked") instead of waiting, which made this test flake under CI load
    // (observed on a9d4881, not reproducible locally): the transition it is
    // asserting never got written.
    db.exec('PRAGMA busy_timeout = 10000');
    db.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?,?,?,?,?,?,?)')
      .run('m-99', OC_SID, 'assistant', 20, Date.now(), Date.now(), JSON.stringify(ocAssistant(20, Date.now(), 'shell').data));
    db.close();
    await new Promise((r) => setTimeout(r, 2500));
  } finally {
    child.kill();
    await new Promise((r) => child.on('close', r));
    await fs.rm(dir, { recursive: true, force: true });
  }
  const lines = out.trim().split('\n');
  assert.deepEqual(lines.map((l) => /state=([a-z]+)/.exec(l)?.[1]), ['idle', 'busy']);
  assert.match(lines[1], /tool=shell/);
  assert.match(lines[1], /lines=20/);
});

// ---- a writer holds opencode.db ----------------------------------------------
// A busy opencode holds a write transaction while a reader opens the same file.
// The fixture store is in rollback-journal mode (the default), where BEGIN
// EXCLUSIVE blocks a reader outright; BEGIN IMMEDIATE would hold only RESERVED
// and let it read, so it cannot stand in for a caught lock.
const LOCK_HOLDER = `
const { DatabaseSync } = require('node:sqlite');
const [file, holdMs] = process.argv.slice(1);
const db = new DatabaseSync(file);
db.exec('BEGIN EXCLUSIVE');
process.stdout.write('locked\\n');
setTimeout(() => { try { db.exec('COMMIT'); } catch { /* already gone */ } db.close(); }, Number(holdMs));
`;

// A second connection that holds the store's write lock for holdMs.
// `locked` resolves once the lock is held, `exited` when the child is done.
const holdWriteLock = (file, holdMs) => {
  const child = spawn(process.execPath, ['-e', LOCK_HOLDER, file, String(holdMs)], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((r) => child.on('close', r));
  const locked = new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the lock holder exited ${code} without taking the lock`)));
  });
  return { locked, exited };
};

test('a read that meets a held write lock waits for it, instead of answering unknown', async () => {
  await clearLinks();
  await setClient(clientOf(OC_SID));
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([ocUser('carry it out', 4, t - 9000), ocIdle(12, t - 1000)]);
  const { locked, exited } = holdWriteLock(file, 2000);
  try {
    await locked;
    // Asked while the writer holds the lock: the read must wait for the commit
    // (well inside the busy timeout) and report the tab it can see. Without a
    // busy timeout it threw "database is locked" at once and answered unknown.
    const r = await runScript([WID], { OPENCODE_TAB_DB: file, AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS: '10000' });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /state=idle/);
    assert.match(r.out, new RegExp(`session=opencode:${OC_SID}`));
  } finally {
    await exited;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('--watch keeps the last state it could read while the store is locked, never unknown', async () => {
  // The watch child reads this file every second. A read that gives up on a
  // writer's lock is "cannot tell", not a transition: printing it told a
  // supervisor the tab had changed state when nothing had.
  await clearLinks();
  await setClient(clientOf(OC_SID));
  const t = nowMs();
  const { dir, file } = await writeOpenCodeDb([ocUser('carry it out', 4, t - 9000), ocIdle(12, t - 1000)]);
  const child = spawn(SCRIPT, [WID, '--watch', '--interval=1'], {
    env: isolatedEnv({
      PATH: `${binDir}:${process.env.PATH}`,
      OPENCODE_TAB_DB: file,
      // Shorter than the lock is held below, so several ticks meet a lock the
      // read cannot wait out.
      AGENT_SWITCHBOARD_BUSY_TIMEOUT_MS: '200',
    }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  let lock = null;
  try {
    await new Promise((r) => setTimeout(r, 1500));
    assert.match(out, /state=idle/, out); // the first read, before the writer
    lock = holdWriteLock(file, 4000);
    await lock.locked;
    await lock.exited;
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(child.exitCode, null, `the watch ended: ${out}`);
  } finally {
    child.kill();
    await new Promise((r) => child.on('close', r));
    await fs.rm(dir, { recursive: true, force: true });
  }
  const states = out.trim().split('\n').map((l) => /state=([a-z]+)/.exec(l)?.[1]);
  assert.deepEqual(states, ['idle'], out);
  assert.doesNotMatch(out, /state=unknown/);
});

test('an opencode session for another directory is not this window\'s state', async () => {
  // The store holds every session on the machine: directory and the window's
  // own time_created are what make a row this window's, never recency alone.
  await clearLinks();
  const t = nowMs();
  const other = await writeOpenCodeDb([ocIdle(12, t - 1000)], { directory: path.join(os.tmpdir(), 'example-other-project') });
  const old = await writeOpenCodeDb([ocIdle(12, t - 1000)], { timeCreated: t - 3600_000 });
  try {
    const r = await runScript([WID], { OPENCODE_TAB_DB: other.file });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /state=unknown/);
    assert.match(r.out, /reason=no-session-file/);
    // A matching directory but a session older than the window (pty reuse) is
    // no proof either.
    const r2 = await runScript([WID], { OPENCODE_TAB_DB: old.file });
    assert.equal(r2.code, 0, `${r2.out}${r2.err}`);
    assert.match(r2.out, /state=unknown/);
  } finally {
    await fs.rm(other.dir, { recursive: true, force: true });
    await fs.rm(old.dir, { recursive: true, force: true });
  }
});

// CLAUDE CODE TABS. A window whose foreground process is `claude` has no
// other link; its state is <sessions>/<pid>.json (status busy|idle, startedAt and
// statusUpdatedAt in epoch ms) and a transcript under <projects>/<cwd slug>/.

const CLAUDE_PID = 424242;
const CLAUDE_SID = '5e55-claude-test';
const claudeSlug = WCWD.replace(/[^A-Za-z0-9-]/g, '-');
const claudeTranscript = () => path.join(sessDir, 'claude-projects', claudeSlug, `${CLAUDE_SID}.jsonl`);
const setupClaude = async ({ status = 'idle', startedAt = nowMs(), transcript = true } = {}) => {
  await clearLinks();
  await fs.rm(path.join(sessDir, 'claude-sessions'), { recursive: true, force: true });
  await fs.rm(path.join(sessDir, 'claude-projects'), { recursive: true, force: true });
  await fs.mkdir(path.join(sessDir, 'claude-sessions'), { recursive: true });
  await fs.writeFile(path.join(sessDir, 'claude-pid'), String(CLAUDE_PID));
  await fs.writeFile(path.join(sessDir, 'claude-sessions', `${CLAUDE_PID}.json`), JSON.stringify({
    pid: CLAUDE_PID, sessionId: CLAUDE_SID, cwd: WCWD, startedAt, status, statusUpdatedAt: nowMs() - 7000,
  }));
  if (transcript) {
    await fs.mkdir(path.dirname(claudeTranscript()), { recursive: true });
    await fs.writeFile(claudeTranscript(), '{"type":"user"}\n{"type":"assistant"}\n{"type":"user"}\n');
  }
};

test('a claude window with status busy reports busy from the sessions file', async () => {
  await setupClaude({ status: 'busy' });
  const r = await runScript([WID]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /state=busy/);
  assert.match(r.out, /age=[5-9]s/);
  assert.match(r.out, /lines=3/);
  assert.ok(r.out.includes(`session=${claudeTranscript()}`), r.out);
});

// A busy record also covers a finished turn with only background agents at
// work, the seat waiting at its prompt; the screen tells the two apart.
test('a claude window with status busy at its prompt with only background agents reports idle', async () => {
  await setupClaude({ status: 'busy' });
  await fs.writeFile(path.join(sessDir, 'screen'), BG.BACKGROUND_AT_PROMPT);
  const r = await runScript([WID]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /state=idle .*reason=claude-background/);
});

test('a claude window with status busy in its own turn, background agents or not, reports busy', async () => {
  for (const screen of [BG.OWN_TURN_WITH_BACKGROUND, BG.QUESTION_WITH_BACKGROUND, BG.COMPACTING_WITH_DRAFT, BG.COMPACTING_CLIPPED, BG.SPINNER_ABOVE_TASKS_WITH_DRAFT, BG.WAITING_WITH_DRAFT]) {
    await setupClaude({ status: 'busy' });
    await fs.writeFile(path.join(sessDir, 'screen'), screen);
    const r = await runScript([WID]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /state=busy/, screen);
  }
});

test('a claude window with status idle reports idle', async () => {
  await setupClaude({ status: 'idle' });
  const r = await runScript([WID]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /state=idle/);
});

test('claude --json carries the usual keys with source claude', async () => {
  await setupClaude({ status: 'idle' });
  const r = await runScript([WID, '--json']);
  assert.equal(r.code, 0, r.err);
  const j = JSON.parse(r.out);
  assert.deepEqual(Object.keys(j).sort(), ['age_s', 'jobs', 'lines', 'pid', 'reason', 'session', 'source', 'state', 'tool', 'window']);
  assert.equal(j.source, 'claude');
  assert.equal(j.state, 'idle');
  assert.equal(j.lines, 3);
  assert.equal(j.session, claudeTranscript());
  assert.equal(j.jobs, 'unknown');
});

test('a claude status that is neither busy nor idle reports unknown with the value', async () => {
  await setupClaude({ status: 'waiting' });
  const r = await runScript([WID]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /state=unknown reason=claude-status-waiting source=claude/);
});

test('a claude sessions file older than the window reports session-older-than-window', async () => {
  await setupClaude({ status: 'busy', startedAt: nowMs() - 3_600_000 });
  const r = await runScript([WID]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /state=unknown reason=session-older-than-window source=claude/);
});

test('a claude window without a transcript yet reports lines=0', async () => {
  await setupClaude({ status: 'idle', transcript: false });
  const r = await runScript([WID, '--json']);
  assert.equal(JSON.parse(r.out).lines, 0);
});

test('--watch reads a claude window through the same path', async () => {
  await setupClaude({ status: 'idle' });
  const sessFile = path.join(sessDir, 'claude-sessions', `${CLAUDE_PID}.json`);
  const child = spawn(SCRIPT, [WID, '--watch', '--interval=1'], {
    env: isolatedEnv({
      PATH: `${binDir}:${process.env.PATH}`, OPENCODE_TAB_DB: NO_OPENCODE_DB(),
      CLAUDE_SESSIONS_DIR: path.join(sessDir, 'claude-sessions'), CLAUDE_PROJECTS_DIR: path.join(sessDir, 'claude-projects'),
    }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => setTimeout(r, 2500));
  const j = JSON.parse(await fs.readFile(sessFile, 'utf8'));
  await fs.writeFile(sessFile, JSON.stringify({ ...j, status: 'busy' }));
  await new Promise((r) => setTimeout(r, 2500));
  child.kill();
  await new Promise((r) => child.on('close', r));
  const lines = out.trim().split('\n');
  assert.deepEqual(lines.map((l) => /state=([a-z]+)/.exec(l)?.[1]), ['idle', 'busy']);
  assert.ok(lines.every((l) => l.includes(claudeTranscript())), out);
});
// ---- the caller's record and an unavailable kitty ----------------------------

const lsCalls = async () => (await fs.readFile(path.join(sessDir, 'ls-calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
const recordOf = (pid) => JSON.stringify([{ tabs: [{ title: 'mock', windows: [{ id: Number(WID), title: 'mock', pid, cwd: WCWD, created_at: Number(createdNs()) }] }] }]);

test('TAB_STATE_LS_JSON holding the window stands in for the read: kitty is not asked', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'no-window'), '');
  const r = await runScript([WID, '--json'], { TAB_STATE_LS_JSON: recordOf(process.pid) });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.equal(JSON.parse(r.out).pid, process.pid);
  assert.equal(await lsCalls(), 0);
});

test('a TAB_STATE_LS_JSON without the window is not used: kitty is asked', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'no-window'), '');
  const r = await runScript([WID, '--json'], { TAB_STATE_LS_JSON: '[{"tabs":[{"windows":[{"id":5}]}]}]' });
  assert.equal(r.code, 1, `${r.out}${r.err}`);
  assert.equal(await lsCalls(), 1);
});

test('--watch while kitty does not answer reports state=unknown reason=kitty-unavailable, never gone', async () => {
  await clearLinks();
  await fs.writeFile(path.join(sessDir, 'down'), '');
  const child = spawn(SCRIPT, [WID, '--watch', '--interval=1'], {
    env: isolatedEnv({ PATH: `${binDir}:${process.env.PATH}`, OPENCODE_TAB_DB: NO_OPENCODE_DB() }),
  });
  const closed = new Promise((r) => child.on('close', r));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((r) => setTimeout(r, 3000));
  const alive = child.exitCode === null;
  child.kill();
  await closed;
  await clearLinks();
  assert.ok(alive, `the watch ended: ${out}`);
  assert.doesNotMatch(out, /state=gone/);
  assert.deepEqual(out.trim().split('\n'), [`window ${WID} state=unknown reason=kitty-unavailable`]);
});
