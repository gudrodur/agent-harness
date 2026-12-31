// Tests for opencode-tab.sh: the argument gate, the kitty gate, and the
// three-part start proof (beacon, a new session row in --cwd, its model).
//
// A PATH stub for `kitty` records launch and
// close-window and serves one live window, `sleep` is a no-op, and the
// opencode store is a temp SQLite file whose `session` table has the columns
// the script reads. The presence command is a stub that prints a fixture.
//
// Run: node --test tests/opencode-tab.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { startStubServer, writeRegistry } from './helpers/opencode-stub.mjs';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../bin/opencode-tab.sh', import.meta.url));
const WID = 992001;
const MODEL = 'opencode/muse-spark-1.3-contributor-free';

let binDir, stateDir, cwd, brief, db, launcher;
// A `--server` is probed before the tab opens, so the fixtures that only need
// "some shared server" point at a stub that answers 401 to every request: any
// HTTP answer means alive, and a stub with no credentials is the 401 case.
let SERVER;
let probeStub;

before(async () => {
  binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-bin-'));
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-state-'));
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-cwd-'));
  brief = path.join(stateDir, 'brief.md');
  await fs.writeFile(brief, '# Brief\n');
  db = path.join(stateDir, 'opencode.db');
  launcher = path.join(stateDir, 'opencode-launch.sh');
  // The launcher stub. `run` is the pre-launch probe: it answers OK unless the
  // model is listed in $state/probe-fail (rc 1, a 402 line, as a drained
  // provider does) or $state/probe-hang (sleeps past the probe timeout via
  // /bin/sleep, bypassing the no-op sleep stub), and records its arguments and
  // cwd. `output-402` makes it print the 402 line yet exit 0. `session` records
  // its arguments in $state/session-calls. Anything else is the tab's own
  // command and exits 0.
  await fs.writeFile(
    launcher,
    [
      '#!/usr/bin/env bash',
      `state=${JSON.stringify(stateDir)}`,
      'if [ "$1" = run ]; then',
      '  printf \'%s | cwd=%s\\n\' "$*" "$PWD" >> "$state/probe-calls"',
      // Like opencode, the run writes a session row for its cwd, before it answers or hangs.
      '  node -e \'const { DatabaseSync } = require("node:sqlite"); const d = new DatabaseSync(process.env.OPENCODE_TAB_DB); d.prepare("INSERT INTO session_v2 VALUES (?, ?, ?, NULL, ?)").run(process.argv[1], process.cwd(), "{}", Date.now() - 5000);\' "ses_probe_$$"',
      '  printf \'%s\\n\' "ses_probe_$$" > "$state/probe-session"',
      '  m=""; while [ $# -gt 0 ]; do case "$1" in -m|--model) m="$2"; shift 2 ;; *) shift ;; esac; done',
      '  if [ -f "$state/probe-fail" ] && grep -qxF -- "$m" "$state/probe-fail"; then',
      '    printf \'%s\\n\' "402 Payment Required" >&2; exit 1',
      '  fi',
      '  if [ -f "$state/probe-hang" ] && grep -qxF -- "$m" "$state/probe-hang"; then exec /bin/sleep 30; fi',
      '  if [ -f "$state/probe-402-rc0" ]; then printf \'%s\\n\' "Error: 402 insufficient credit"; exit 0; fi',
      '  printf \'OK\\n\'; exit 0',
      'fi',
      // `session delete` removes the row, as opencode does, unless $state/session-keep says this delete
      // reports success and leaves the row (as a delete that misses a store table does).
      'if [ "$1" = api ]; then',
      '  printf \'%s\\n\' "$*" >> "$state/api-calls"',
      '  [ -f "$state/api-fail" ] && exit 1',
      '  exit 0',
      'fi',
      'if [ "$1" = session ]; then',
      '  printf \'%s\\n\' "$*" >> "$state/session-calls"',
      '  [ -f "$state/session-keep" ] || node -e \'const { DatabaseSync } = require("node:sqlite"); new DatabaseSync(process.env.OPENCODE_TAB_DB).prepare("DELETE FROM session_v2 WHERE id = ?").run(process.argv[1]);\' "${@: -1}"',
      '  exit 0',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await fs.writeFile(
    path.join(binDir, 'kitty'),
    [
      '#!/usr/bin/env bash',
      `state=${JSON.stringify(stateDir)}`,
      'case "$1/$2" in',
      '  @/ls) [ -f "$state/nokitty" ] && exit 1',
      '        if [ -f "$state/ls-fail" ]; then echo "Error: dial unix ${KITTY_LISTEN_ON#unix:}: connect: no such file or directory" >&2; exit 1; fi',
      // ls-fail-after N: the first N reads answer, every later one gets no answer.
      '        if [ -f "$state/ls-fail-after" ]; then n=$(cat "$state/ls-count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$state/ls-count"; [ "$n" -gt "$(cat "$state/ls-fail-after")" ] && { echo "Error: Failed to connect: Connection refused" >&2; exit 1; }; fi',
      // ls-fail-after-launch: every read after the launch gets no answer.
      '        if [ -f "$state/ls-fail-after-launch" ] && [ -f "$state/launched" ]; then echo "Error: Failed to connect: Connection refused" >&2; exit 1; fi',
      // window-pid N: the window serves another pid, so a test can make the
      // process it launched look dead while kitty still lists the window.
      '        p=$(cat "$state/window-pid" 2>/dev/null || echo ' + process.pid + ')',
      '        if [ -f "$state/gone" ]; then echo "[]"; else printf \'[{"tabs":[{"windows":[{"id":' + WID + ',"pid":%s}]}]}]\\n\' "$p"; fi ;;',
      '  @/launch) printf \'%s\\n\' "$@" > "$state/launch-args"; : > "$state/launched"; echo ' + WID + ' ;;',
      '  @/close-window) printf \'%s\\n\' "$*" > "$state/closed"; [ -f "$state/close-noop" ] || : > "$state/gone" ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await fs.writeFile(path.join(binDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  await fs.writeFile(
    path.join(binDir, 'presence'),
    `#!/usr/bin/env bash\ncat ${JSON.stringify(path.join(stateDir, 'presence.json'))} 2>/dev/null\n`,
    { mode: 0o755 },
  );
  probeStub = await startStubServer({});
  SERVER = probeStub.url;
});

after(async () => {
  await probeStub.close();
  for (const d of [binDir, stateDir, cwd]) await fs.rm(d, { recursive: true, force: true });
});

// Fresh store and state for each test; `session_v2` rows are what opencode
// v2.0.29+ writes when the TUI starts in a directory, and that is the table the
// shared resolver reads.
beforeEach(async () => {
  for (const f of ['launch-args', 'probe-calls', 'probe-session', 'session-calls', 'session-keep', 'probe-fail', 'probe-hang', 'probe-402-rc0', 'closed', 'nokitty', 'gone', 'ls-fail', 'ls-fail-after', 'ls-count', 'claim-calls', 'claim-rc', 'presence.json', 'ls-fail-after-launch', 'launched', 'api-calls', 'api-fail', 'close-noop', 'window-pid', 'opencode-tab-launched.' + os.userInfo().uid]) {
    await fs.rm(path.join(stateDir, f), { force: true });
  }
  await fs.rm(db, { force: true });
  for (const f of ['switchboard.db', 'switchboard.db-wal', 'switchboard.db-shm']) await fs.rm(path.join(stateDir, f), { force: true });
  const d = new DatabaseSync(db);
  // Both tables, as a real store holds them: `session` is the older mirror that
  // still exists beside `session_v2`, which v2.0.29+ writes and the resolver reads.
  for (const t of ['session', 'session_v2']) {
    d.exec(`CREATE TABLE ${t} (id TEXT PRIMARY KEY, directory TEXT, model TEXT, parent_id TEXT, time_created INTEGER)`);
  }
  // What the tab's own `mini --prompt <brief>` writes: the brief becomes the
  // session's first user message, and that message is what ties a session row
  // to the window it was typed into (agent-harness#110).
  d.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)');
  d.close();
});

// The exact prompt opencode-tab.sh passes as --prompt, so a session the store
// says this launcher opened carries it as its first user message.
const promptFor = (which = brief) =>
  `Read ${which} and carry it out in full. Run the commands rather than reasoning about them. Use absolute paths and 'git -C <dir> ...'.`;

const addSession = (id, model, { dir = cwd, parent = null, at = Date.now() + 60_000, variant, prompt = promptFor() } = {}) => {
  const [providerID, mid] = model.split('/');
  const d = new DatabaseSync(db);
  const row = [id, dir, JSON.stringify({ id: mid, providerID, ...(variant ? { variant } : {}) }), parent, at];
  for (const t of ['session', 'session_v2']) d.prepare(`INSERT INTO ${t} VALUES (?, ?, ?, ?, ?)`).run(...row);
  if (prompt != null) {
    d.prepare('INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`msg_${id}`, id, 'user', 0, at, at, JSON.stringify({ time: { created: at }, text: prompt }));
  }
  d.close();
};
const beacon = (windowId) =>
  fs.writeFile(path.join(stateDir, 'presence.json'), JSON.stringify({ beacons: [{ sessionId: 'x', windowId }] }));

const tabEnv = (extraEnv = {}) => isolatedEnv({
  PATH: `${binDir}:${process.env.PATH}`,
  XDG_RUNTIME_DIR: stateDir,
  CLAUDE_SESSION_ID: 'test-launcher',
  OPENCODE_TAB_LAUNCH: launcher,
  OPENCODE_TAB_DB: db,
  OPENCODE_TAB_PRESENCE: path.join(binDir, 'presence'),
  SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'no-claim-cli.mjs'),
  ...extraEnv,
});
const tab = async (args, extraEnv = {}) => {
  try {
    const r = await run('bash', [SCRIPT, ...args], { env: tabEnv(extraEnv) });
    return { code: 0, out: r.stdout, err: r.stderr };
  } catch (e) {
    return { code: e.code, out: e.stdout, err: e.stderr };
  }
};
const exists = (f) => fs.access(path.join(stateDir, f)).then(() => true, () => false);
const full = () => ['--title', 'opencode: test', '--brief', brief, '--model', MODEL, '--cwd', cwd];

test('--help prints the usage block and nothing else', async () => {
  const r = await tab(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^Usage:/);
  assert.doesNotMatch(r.out, /HELP-(BEGIN|END)/);
});

test('--model is required, and nothing is launched without it', async () => {
  const r = await tab(['--title', 't', '--brief', brief, '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--model is required/);
  assert.equal(await exists('launch-args'), false);
});

// The fleet default model is data, not code in this launcher: a caller that cannot
// name --model passes OPENCODE_DEFAULT_MODEL (the delegator reads it from the
// `fleet_default_model` tunable) and the bare launch follows it.
// Change the env value and the launch follows, which is the proof no literal lives here.
test('a bare launch follows OPENCODE_DEFAULT_MODEL when --model is absent', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  const r = await tab(['--title', 'opencode: test', '--brief', brief, '--cwd', cwd], { OPENCODE_DEFAULT_MODEL: MODEL });
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, new RegExp(`--model\\n?${MODEL.replace('/', '\\/')}`));
});

test('a relative --brief is refused', async () => {
  const r = await tab(['--title', 't', '--brief', 'brief.md', '--model', MODEL, '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--brief must be absolute/);
});

test('the brief lint runs here too: a trailer or a bare #N placeholder refuses before any launch', async () => {
  const trailer = path.join(stateDir, 'brief-trailer.md');
  await fs.writeFile(trailer, '# Brief\n- End each body with `Co-Authored-By: opencode <noreply@opencode.ai>`.\n');
  const r = await tab(['--title', 't', '--brief', trailer, '--model', MODEL, '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /brief line\(s\) 2 ask for a Co-Authored-By trailer/);
  assert.equal(await exists('launch-args'), false);

  const ph = path.join(stateDir, 'brief-ph.md');
  await fs.writeFile(ph, '# Brief\n- Commit as "fix: retry once (#N)".\n');
  const r2 = await tab(['--title', 't', '--brief', ph, '--model', MODEL, '--cwd', cwd]);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /brief line\(s\) 2 carry a bare #N placeholder/);
  assert.equal(await exists('launch-args'), false);
});

test('no kitty remote control exits 2', async () => {
  await fs.writeFile(path.join(stateDir, 'nokitty'), '');
  const r = await tab(full());
  assert.equal(r.code, 2);
  assert.equal(await exists('launch-args'), false);
});

test('beacon + a new session on the asked model: exit 0, SESSION printed, state row written', async () => {
  await beacon(WID);
  addSession('ses_other_dir', MODEL, { dir: '/elsewhere' });
  addSession('ses_child', MODEL, { parent: 'ses_new' });
  addSession('ses_new', MODEL);
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^WINDOW_ID=${WID}$`, 'm'));
  assert.match(r.out, /^SESSION=ses_new$/m);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^mini\n--standalone\n--model\nopencode\/muse-spark-1\.3-contributor-free$/m);
  assert.match(args, new RegExp(`^Read ${brief} and carry it out`, 'm'));
  const row = await fs.readFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), 'utf8');
  assert.equal(row, `${WID} ${process.pid} @test-launcher opencode: test\n`);
  assert.equal(await exists('closed'), false);
});

// The tab's dispatcher must be readable from outside its process: the watchdog reads the kitty
// window's launch env. Same numeric gate as claude-tab.sh: a non-numeric id names no window.
test("the launcher's numeric KITTY_WINDOW_ID goes in as AGENT_DISPATCHED_BY", async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  const r = await tab(full(), { KITTY_WINDOW_ID: '25' });
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^--env\nAGENT_DISPATCHED_BY=25$/m);
});

test('no AGENT_DISPATCHED_BY when the launcher has no numeric KITTY_WINDOW_ID', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  for (const env of [{}, { KITTY_WINDOW_ID: 'x1' }]) {
    await fs.rm(path.join(stateDir, 'launch-args'), { force: true });
    const r = await tab(full(), env);
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /AGENT_DISPATCHED_BY/);
  }
});

// A role seat starts on its role agent, as a Claude seat starts with --agent: --role is the
// switchboard claim (AGENT_SEAT_ROLE in the window env) and --agent is what `mini` loads.
test('--role sets AGENT_SEAT_ROLE in the window env and --agent reaches mini', async () => {
  await beacon(WID);
  addSession('ses_role', MODEL);
  await seatClaim('ses_role');
  const r = await tab([...full(), '--role', 'test-role', '--agent', 'overseer'], roleEnv());
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /role test-role claimed by session ses_role/);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^--env\nAGENT_SEAT_ROLE=test-role$/m);
  assert.match(args, /^--agent\noverseer$/m);
});

// A --role launch is proven only when the store shows the session holding the role: the seat's
// plugin claims it on its first prompt through claimRoleFromEnv and records why when it cannot.
const HOLDER_WID = 992207;
const roleDb = () => path.join(stateDir, 'switchboard.db');
const roleEnv = (extra = {}) => ({ AGENT_SWITCHBOARD_DB: roleDb(), AGENT_ROLE_CLAIM_TRIES: '3', ...extra });
// The seat's own claim, run the way its plugin runs it, against the launcher's store.
const seatClaim = async (sessionId, { holder = null } = {}) => {
  const { claimRoleOutcomeFromEnv } = await import('../lib/agent-mailbox.mjs');
  const { recordPresence } = await import('../lib/presence.mjs');
  const { claimRole } = await import('../lib/seat-roles.mjs');
  const { openStore } = await import('../lib/store.mjs');
  process.env.AGENT_SWITCHBOARD_DB = roleDb();
  try {
    if (holder) {
      recordPresence({ sessionId: holder, cwd, windowId: HOLDER_WID, mailbox: true });
      const store = openStore(roleDb());
      try { claimRole(store, { role: 'test-role', sessionId: holder, cwd, windowId: HOLDER_WID }); } finally { store.close(); }
    }
    return claimRoleOutcomeFromEnv({ sessionId, cwd, role: 'test-role', stderr: { write: () => {} } });
  } finally {
    delete process.env.AGENT_SWITCHBOARD_DB;
  }
};

test('--role: a live seat holds the role, so the launch fails with the holder named, the session is stopped and the window closed', async () => {
  await beacon(WID);
  addSession('ses_role', MODEL);
  assert.equal((await seatClaim('ses_role', { holder: 'ses_holder' })).outcome, 'held-by-other');
  const r = await tab([...full(), '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, new RegExp(`session ses_role did not get role test-role: role test-role is held by live window ${HOLDER_WID} \\(session ses_holder\\)`));
  assert.match(r.err, /window was closed and the session stopped/);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
});

test('--role: a role store that stays unreadable is the unproven exit 3 with the read error named, and the window stays open', async () => {
  await beacon(WID);
  addSession('ses_role', MODEL);
  await fs.writeFile(roleDb(), 'this is not a database, so no claim can be read from it\n'.repeat(200));
  const r = await tab([...full(), '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /role test-role not proven: the role store could not be read \(.+\)/);
  assert.equal(await exists('closed'), false, 'a seat that may hold its role is never closed on a read error');
});

// On a shared server the seat's plugin runs inside `opencode serve`, whose environment has no
// AGENT_SEAT_ROLE (--env reaches only the client), so nothing there ever claims the role. The
// launcher, which knows the session, the window and the role, makes the claim itself. These
// tests do not run any claim of their own: the launcher alone has to produce it.
// SERVER is the 401 stub started in `before`: a shared server has to answer the
// pre-flight probe, and a 401 proves it is up without giving the launcher a
// usable API.
// No window has written a beacon yet, so the launcher records the one it needs.
const noBeacons = () => fs.writeFile(path.join(stateDir, 'presence.json'), JSON.stringify({ beacons: [] }));
const holderOf = (role = 'test-role') => {
  const d = new DatabaseSync(roleDb(), { readOnly: true });
  try { return d.prepare('SELECT session_id, window_id FROM seat_roles WHERE role = ?').get(role) ?? null; } finally { d.close(); }
};
const seedHolder = async (holder = 'ses_holder') => {
  const { recordPresence } = await import('../lib/presence.mjs');
  const { claimRole } = await import('../lib/seat-roles.mjs');
  const { openStore } = await import('../lib/store.mjs');
  process.env.AGENT_SWITCHBOARD_DB = roleDb();
  try {
    recordPresence({ sessionId: holder, cwd, windowId: HOLDER_WID, mailbox: true });
    const store = openStore(roleDb());
    try { claimRole(store, { role: 'test-role', sessionId: holder, cwd, windowId: HOLDER_WID }); } finally { store.close(); }
  } finally {
    delete process.env.AGENT_SWITCHBOARD_DB;
  }
};
const presenceIds = async () => JSON.parse((await run(process.execPath, ['--input-type=module', '-e',
  'const p = await import(process.argv[1]); console.log(JSON.stringify(p.readAllPresence().map((b) => b.sessionId)));',
  fileURLToPath(new URL('../lib/presence.mjs', import.meta.url))], { env: isolatedEnv({ AGENT_SWITCHBOARD_DB: roleDb() }) })).stdout.trim());

test('--role on a shared server: the launcher claims the role for the session it proved, and the launch is proven', async () => {
  await noBeacons();
  addSession('ses_role', MODEL);
  const r = await tab([...full(), '--server', SERVER, '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /role test-role claimed by session ses_role/);
  const held = holderOf();
  assert.equal(held?.session_id, 'ses_role');
  assert.equal(String(held?.window_id), String(WID), 'the claim names the window the launcher opened');
  assert.equal(await exists('closed'), false);
});

test('--role on a shared server: a live holder fails the launch, the server is told to stop the session, its beacon is gone, and the window is closed', async () => {
  await noBeacons();
  addSession('ses_role', MODEL);
  await seedHolder();
  const r = await tab([...full(), '--server', SERVER, '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, new RegExp(`session ses_role did not get role test-role: role test-role is held by live window ${HOLDER_WID} \\(session ses_holder\\)`));
  assert.match(await fs.readFile(path.join(stateDir, 'api-calls'), 'utf8'), new RegExp(`POST /api/session/ses_role/interrupt --server ${SERVER}`));
  assert.deepEqual(await presenceIds(), ['ses_holder'], "only the live holder's beacon is left");
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
  assert.equal(holderOf()?.session_id, 'ses_holder', 'the live holder keeps its role');
});

test('--role: a refused launch whose window stays open is the unproven exit 3 naming the window, not "nothing is running"', async () => {
  await noBeacons();
  addSession('ses_role', MODEL);
  await seatClaim('ses_role', { holder: 'ses_holder' });
  await fs.writeFile(path.join(stateDir, 'close-noop'), '');
  const r = await tab([...full(), '--server', SERVER, '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, new RegExp(`window ${WID} is still open`));
  assert.doesNotMatch(r.err, /nothing is running/);
});

test('--role: a session the server would not stop is not left behind a closed window; exit 3 names it and the command that stops it', async () => {
  await noBeacons();
  addSession('ses_role', MODEL);
  await seatClaim('ses_role', { holder: 'ses_holder' });
  await fs.writeFile(path.join(stateDir, 'api-fail'), '');
  const r = await tab([...full(), '--server', SERVER, '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /ses_role/);
  assert.match(r.err, new RegExp(`api POST /api/session/ses_role/interrupt --server ${SERVER}`));
  assert.equal(await exists('closed'), false, 'the window is the only way to see the session, so it stays');
});

// Naming the session, the launch beacon and CLOSE_WITH belong to every proven session, role or
// no role: a launch that stops at exit 3 on its role leaves a window that --close can still close.
test('--role: an unproven role leaves the session named, its beacon recorded and CLOSE_WITH printed', async () => {
  await noBeacons();
  addSession('ses_role', MODEL);
  await withStubbedServer({}, async (stub, reg) => {
    const r = await tab([...full(), '--role', 'test-role', '--seat-name', 'named seat'], roleEnv({ AGENT_SWITCHBOARD_OPENCODE_SERVICE: reg }));
    assert.equal(r.code, 3, r.err);
    assert.match(r.out, /^SESSION=ses_role$/m);
    assert.match(r.out, new RegExp(`^CLOSE_WITH=.* --close ${WID}$`, 'm'));
    assert.deepEqual(await presenceIds(), ['ses_role']);
    assert.equal(stub.state.patches.length, 1);
    assert.equal(stub.state.patches[0].body.title, 'named seat');
  });
});

test('--role: a claim that recorded nothing is the unproven exit 3, and the window is left open to look at', async () => {
  await beacon(WID);
  addSession('ses_role', MODEL);
  const r = await tab([...full(), '--role', 'test-role'], roleEnv());
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /role test-role not proven: session ses_role has not claimed role test-role and recorded no refusal/);
  assert.equal(await exists('closed'), false);
});

test('a malformed --role or --agent is refused before the launch', async () => {
  for (const extra of [['--role', 'Bad Role'], ['--agent', 'Bad/Role']]) {
    const r = await tab([...full(), ...extra]);
    assert.equal(r.code, 1, extra.join(' '));
    assert.match(r.err, /must match \[a-z0-9\]/);
    assert.equal(await exists('launch-args'), false);
  }
});

test('reads session_v2, the store opencode v2.0.29+ writes and the shared resolver reads', async () => {
  await beacon(WID);
  addSession('ses_v2_new', MODEL);
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^SESSION=ses_v2_new$/m);
});

test('a session on another model closes the window and exits 3', async () => {
  await beacon(WID);
  addSession('ses_wrong', 'opencode/some-other-model');
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.match(r.err, /is on model opencode\/some-other-model but was launched as/);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
  const rows = await fs.readFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), 'utf8');
  assert.equal(rows, '');
});

test('--model PROVIDER/NAME#VARIANT is proven against the stored variant and passed to opencode whole', async () => {
  await beacon(WID);
  addSession('ses_var', MODEL, { variant: 'medium' });
  const r = await tab(['--title', 'opencode: test', '--brief', brief, '--model', `${MODEL}#medium`, '--cwd', cwd]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^SESSION=ses_var$/m);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.ok(args.split('\n').includes(`${MODEL}#medium`), args);
});

test('a stored variant of default equals no variant, and #default asked equals none stored', async () => {
  await beacon(WID);
  addSession('ses_def', MODEL, { variant: 'default' });
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  const r2 = await tab(['--title', 'opencode: test', '--brief', brief, '--model', `${MODEL}#default`, '--cwd', cwd]);
  assert.equal(r2.code, 0, r2.err);
});

// A presence row as a session's plugin (or this launcher) records it, in its own
// switchboard store: the launcher's beacon release must land in that store.
const presenceStore = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-sb-'));
  const lib = fileURLToPath(new URL('../lib/presence.mjs', import.meta.url));
  const libRun = (code, ...args) =>
    run(process.execPath, ['--input-type=module', '-e', code, lib, ...args], {
      env: isolatedEnv({ AGENT_SWITCHBOARD_DIR: dir }),
    });
  return {
    dir,
    record: (sessionId, windowId) =>
      libRun(
        'const p = await import(process.argv[1]); p.recordPresence({ cwd: process.argv[2], sessionId: process.argv[3], mailbox: true, windowId: Number(process.argv[4]) });',
        cwd,
        sessionId,
        String(windowId),
      ),
    sessions: async () =>
      JSON.parse(
        (
          await libRun(
            'const p = await import(process.argv[1]); console.log(JSON.stringify(p.readAllPresence().map((b) => b.sessionId)));',
          )
        ).stdout.trim(),
      ),
  };
};

test('a variant mismatch stops the session it launched: interrupt on its server, beacon released, then the window closes', async () => {
  const store = await presenceStore();
  const server = SERVER;
  try {
    await beacon(WID);
    addSession('ses_badvar', MODEL, { variant: 'high' });
    await store.record('ses_badvar', WID);
    const r = await tab([...full(), '--server', server], { AGENT_SWITCHBOARD_DIR: store.dir });
    assert.equal(r.code, 3);
    assert.match(r.err, /is on model .*#high but was launched as/);
    const api = await fs.readFile(path.join(stateDir, 'api-calls'), 'utf8');
    assert.match(api, new RegExp(`POST /api/session/ses_badvar/interrupt --server ${server}`));
    assert.deepEqual(await store.sessions(), []);
    assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
  } finally {
    await fs.rm(store.dir, { recursive: true, force: true });
  }
});

test('a variant mismatch on a private server closes the window and releases the beacon, without an API call', async () => {
  const store = await presenceStore();
  try {
    await beacon(WID);
    addSession('ses_badvar', MODEL, { variant: 'high' });
    await store.record('ses_badvar', WID);
    const r = await tab(['--title', 'opencode: test', '--brief', brief, '--model', `${MODEL}#medium`, '--cwd', cwd], {
      AGENT_SWITCHBOARD_DIR: store.dir,
    });
    assert.equal(r.code, 3);
    assert.match(r.err, /is on model .*#high but was launched as/);
    assert.equal(await exists('api-calls'), false);
    assert.deepEqual(await store.sessions(), []);
    assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
  } finally {
    await fs.rm(store.dir, { recursive: true, force: true });
  }
});

test('no beacon in the store: the launcher records one from the session and window it launched', async () => {
  // A session on a shared server has no plugin in the client, so nothing writes
  // a beacon for this tab. The launcher knows the session, the window and the
  // client pid, and records the row itself rather than waiting 90 s for one
  // that will never come (and leaving the tab invisible to --who meanwhile).
  const sbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-sb-'));
  const lib = fileURLToPath(new URL('../lib/presence.mjs', import.meta.url));
  await beacon(WID + 1);
  addSession('ses_new', MODEL);
  try {
    const r = await tab(full(), { AGENT_SWITCHBOARD_DIR: sbDir });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /SESSION=ses_new/);
    assert.match(r.err, /this launcher recorded one/);
    const read = await run(process.execPath, ['--input-type=module', '-e',
      'const p = await import(process.argv[1]); const rows = p.readAllPresence(); console.log(JSON.stringify(rows.map((b) => ({ s: b.sessionId, w: b.windowId }))));',
      lib], { env: isolatedEnv({ AGENT_SWITCHBOARD_DIR: sbDir }) });
    const rows = JSON.parse(read.stdout.trim());
    assert.deepEqual(rows, [{ s: 'ses_new', w: WID }]);
  } finally {
    await fs.rm(sbDir, { recursive: true, force: true });
  }
});

// A beacon for this window that names some other (or no real) session is not bindable to the session this
// launch proved: seat tools bind a windowless or misnamed beacon only through a session id it actually
// carries. The launcher therefore records its own beacon — session, window and client pid — whenever the
// window's beacon does not already name the proved session, not only when no beacon is there at all.
test('a beacon naming another session: the launcher records one naming the session it proved', async () => {
  const sbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-sb-'));
  const lib = fileURLToPath(new URL('../lib/presence.mjs', import.meta.url));
  await fs.writeFile(path.join(stateDir, 'presence.json'), JSON.stringify({ beacons: [{ sessionId: 'ses_someone_else', windowId: WID }] }));
  addSession('ses_new', MODEL);
  try {
    const r = await tab(full(), { AGENT_SWITCHBOARD_DIR: sbDir });
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /SESSION=ses_new/);
    assert.match(r.err, /this launcher recorded one/);
    const read = await run(process.execPath, ['--input-type=module', '-e',
      'const p = await import(process.argv[1]); const rows = p.readAllPresence(); console.log(JSON.stringify(rows.map((b) => ({ s: b.sessionId, w: b.windowId }))));',
      lib], { env: isolatedEnv({ AGENT_SWITCHBOARD_DIR: sbDir }) });
    const rows = JSON.parse(read.stdout.trim());
    assert.deepEqual(rows, [{ s: 'ses_new', w: WID }]);
  } finally {
    await fs.rm(sbDir, { recursive: true, force: true });
  }
});

test('a session older than the launch is not taken as proof', async () => {
  await beacon(WID);
  addSession('ses_old', MODEL, { at: Date.now() - 600_000 });
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.match(r.err, /session=none/);
});

// agent-harness#110: three launches started within a second in one cwd each
// printed the neighbour's session, because the proof was "the newest row".
// The brief is the tie now: the tab's own session is the one whose first user
// message is this launcher's prompt, however new another tab's row is.
test('two launches in one cwd: the session carrying this brief is taken, not the newest row', async () => {
  const other = path.join(stateDir, 'brief-other.md');
  await fs.writeFile(other, '# Another brief\n');
  await beacon(WID);
  addSession('ses_theirs', MODEL, { at: Date.now() + 120_000, prompt: promptFor(other) });
  addSession('ses_mine', MODEL, { at: Date.now() + 60_000 });
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^SESSION=ses_mine$/m);
  assert.doesNotMatch(r.out, /SESSION=ses_theirs/);
});

test('no session carries this brief: nothing is printed even though a row exists', async () => {
  const other = path.join(stateDir, 'brief-other.md');
  await fs.writeFile(other, '# Another brief\n');
  await beacon(WID);
  addSession('ses_theirs', MODEL, { prompt: promptFor(other) });
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.doesNotMatch(r.out, /^SESSION=/m);
  assert.match(r.err, /carries this brief as its first user message/);
});

test('two sessions carry the same brief and no beacon settles it: refuse to print either', async () => {
  await beacon(WID);
  addSession('ses_a', MODEL, { at: Date.now() + 60_000 });
  addSession('ses_b', MODEL, { at: Date.now() + 120_000 });
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.doesNotMatch(r.out, /^SESSION=/m);
  assert.match(r.err, /cannot be told/);
});

test('a model whose provider answers 402 is refused before any tab opens', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  await fs.writeFile(path.join(stateDir, 'probe-fail'), `${MODEL}\n`);
  const r = await tab(full());
  assert.equal(r.code, 1);
  assert.match(r.err, /probe of .* failed: opencode exited 1: 402 Payment Required/);
  assert.equal(await exists('launch-args'), false);
});

test('a 402 line in the probe output fails the probe even at exit 0', async () => {
  await fs.writeFile(path.join(stateDir, 'probe-402-rc0'), '');
  const r = await tab(full());
  assert.equal(r.code, 1);
  assert.match(r.err, /402/);
  assert.equal(await exists('launch-args'), false);
});

test('a hung probe exits 1 with a hang message and launches nothing', async () => {
  await fs.writeFile(path.join(stateDir, 'probe-hang'), `${MODEL}\n`);
  const r = await tab(full(), { OPENCODE_TAB_PROBE_TIMEOUT: '1' });
  assert.equal(r.code, 1);
  assert.match(r.err, /probe of .* hung for 1 s/);
  assert.equal(await exists('launch-args'), false);
});

test('an answering probe lets the launch proceed; it runs the asked model in a throwaway cwd', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  const calls = await fs.readFile(path.join(stateDir, 'probe-calls'), 'utf8');
  assert.match(calls, /^run --standalone -m opencode\/muse-spark-1\.3-contributor-free /);
  assert.doesNotMatch(calls, new RegExp(`cwd=${cwd}$`, 'm'));
  assert.equal(await exists('launch-args'), true);
});

// A probe left its session row behind on every launch, so the store collected
// dozens of one-word "OK" sessions that every session picker then listed. Each
// outcome, the failures included, deletes the probe's own session and no other.
for (const [outcome, setup, env] of [
  ['an answering probe', async () => { await beacon(WID); addSession('ses_new', MODEL); }, {}],
  ['a 402 probe', () => fs.writeFile(path.join(stateDir, 'probe-fail'), `${MODEL}\n`), {}],
  ['a 402 line at exit 0', () => fs.writeFile(path.join(stateDir, 'probe-402-rc0'), ''), {}],
  ['a hung probe', () => fs.writeFile(path.join(stateDir, 'probe-hang'), `${MODEL}\n`), { OPENCODE_TAB_PROBE_TIMEOUT: '1' }],
]) {
  test(`${outcome} deletes the session it created`, async () => {
    await setup();
    await tab(full(), env);
    const id = (await fs.readFile(path.join(stateDir, 'probe-session'), 'utf8')).trim();
    const calls = await fs.readFile(path.join(stateDir, 'session-calls'), 'utf8').catch(() => '');
    assert.equal(calls, `session delete --standalone ${id}\n`);
    const d = new DatabaseSync(db);
    assert.equal(d.prepare('SELECT id FROM session_v2 WHERE id = ?').get(id), undefined, 'the row is gone');
    d.close();
  });
}

// A delete is read back: a row still in the store after a delete that exited 0 is named, not hidden.
test('a probe session that outlives its delete is reported, and the launch goes on', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  await fs.writeFile(path.join(stateDir, 'session-keep'), '');
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  const id = (await fs.readFile(path.join(stateDir, 'probe-session'), 'utf8')).trim();
  assert.match(r.err, new RegExp(`probe's session ${id} is still in the store`));
  assert.equal(await exists('launch-args'), true);
});

test('--no-probe skips the probe', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  await fs.writeFile(path.join(stateDir, 'probe-fail'), `${MODEL}\n`);
  const r = await tab([...full(), '--no-probe']);
  assert.equal(r.code, 0, r.err);
  assert.equal(await exists('probe-calls'), false);
  assert.equal(await exists('launch-args'), true);
});

test('--server URL launches on that server and not --standalone; the default launch stays --standalone', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  const r = await tab([...full(), '--server', SERVER]);
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, new RegExp(`^mini\\n--server\\n${SERVER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n--model\\n`, 'm'));
  assert.doesNotMatch(args, /--standalone/);
  await fs.rm(path.join(stateDir, 'launch-args'));
  const r2 = await tab(full());
  assert.equal(r2.code, 0, r2.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /^--standalone$/m);
});

test('--server takes a http(s) URL: a bare word is refused', async () => {
  const r = await tab([...full(), '--server', 'shared']);
  assert.equal(r.code, 1);
  assert.match(r.err, /--server takes a http\(s\) URL/);
  assert.equal(await exists('launch-args'), false);
});

// ---- the shared server is probed before a tab is pointed at it ----
//
// 2026-12-12T03:21:03Z: a launch attached a tab to a server that had stopped
// answering, the TUI exited on "Could not reach server ...", and kitty closed
// the window under the launcher, which reported exit 3. The server is asked one
// bounded question (GET /api/debug/location, 2 s) before the tab opens: any HTTP
// answer means alive, a connection that never answered means nothing launches.

const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A port nothing listens on: bind one, read it, close it.
const closedPort = async () => {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
};

test('a --server that does not answer refuses before any tab opens', async () => {
  const url = `http://127.0.0.1:${await closedPort()}`;
  const r = await tab([...full(), '--server', url]);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, new RegExp(`shared server at ${reEsc(url)} is not answering; nothing launched`));
  assert.equal(await exists('launch-args'), false, 'kitty @ launch was never called');
  assert.equal(await exists('launched'), false);
});

test('a --server that answers 401 is alive, and the launch goes on', async () => {
  const stub = await startStubServer({});
  try {
    await beacon(WID);
    addSession('ses_new', MODEL);
    const r = await tab([...full(), '--server', stub.url]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^SESSION=ses_new$/m);
    assert.equal(await exists('launch-args'), true);
    assert.ok(stub.state.requests.some((q) => q.path === '/api/debug/location'), 'the probe asked the location route');
    assert.ok(stub.state.authFailures >= 1, 'and the answer was a 401');
  } finally {
    await stub.close();
  }
});

// The connection is accepted and then nothing comes back: only the probe's own
// bound decides. 2 s is the real bound; the test does not shrink it.
test('a --server that never answers within the probe bound is not alive', async () => {
  const sockets = new Set();
  const srv = net.createServer((s) => {
    sockets.add(s);
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const started = Date.now();
    const r = await tab([...full(), '--server', url]);
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, new RegExp(`shared server at ${reEsc(url)} is not answering; nothing launched`));
    assert.equal(await exists('launch-args'), false);
    assert.ok(Date.now() - started >= 1900, 'the 2 s bound, not a provider probe, decided it');
  } finally {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => srv.close(resolve));
  }
});

// A server that answers, but slowly: the delay is the fixture and the
// OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS knob is what changes the verdict. The
// answer is a 401: any HTTP answer means alive.
const delayedServer = async (delayMs) => {
  const sockets = new Set();
  const srv = http.createServer((req, res) => {
    const t = setTimeout(() => {
      if (!res.destroyed) {
        res.writeHead(401);
        res.end('{}');
      }
    }, delayMs);
    req.socket.on('close', () => clearTimeout(t));
  });
  srv.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${srv.address().port}`,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => srv.close(resolve));
    },
  };
};

test('a --server slower than the 2000 ms default is alive when OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS raises the bound', async () => {
  const slow = await delayedServer(2600);
  try {
    await beacon(WID);
    addSession('ses_new', MODEL);
    const r = await tab([...full(), '--server', slow.url], { OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS: '8000' });
    assert.equal(r.code, 0, r.err);
    assert.equal(await exists('launch-args'), true);
  } finally {
    await slow.close();
  }
});

test('OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS below the answer time refuses fast, before any tab opens', async () => {
  const slow = await delayedServer(900);
  try {
    const started = Date.now();
    const r = await tab([...full(), '--server', slow.url], { OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS: '150' });
    assert.equal(r.code, 1, r.err);
    assert.match(r.err, new RegExp(`shared server at ${reEsc(slow.url)} is not answering; nothing launched`));
    assert.equal(await exists('launch-args'), false);
    assert.ok(Date.now() - started < 1800, 'the lowered bound, not the 2000 ms default, decided it');
  } finally {
    await slow.close();
  }
});

for (const [bad, id] of [['banana', 'ses_banana'], ['0', 'ses_zero']]) {
  test(`an invalid OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS (${bad}) falls back to 2000 ms with a note`, async () => {
    const slow = await delayedServer(300);
    try {
      await beacon(WID);
      addSession(id, MODEL);
      const r = await tab([...full(), '--server', slow.url], { OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS: bad });
      assert.equal(r.code, 0, r.err);
      assert.match(r.err, new RegExp(`OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS=${bad} .*2000`));
    } finally {
      await slow.close();
    }
  });
}

// The post-launch failure used to tell the caller to run the launcher by hand,
// which cannot work (`requires a TTY stdout`). It names the client's log and the
// server instead, and keeps exit 3 and the window id.
test('a window that exits before the proof names the client log and the server, not a by-hand line', async () => {
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  await fs.writeFile(path.join(stateDir, 'window-pid'), `${deadPid}\n`);
  const log = path.join(stateDir, 'opencode', 'log', 'opencode.log');
  const env = { XDG_DATA_HOME: stateDir };
  const r = await tab([...full(), '--server', SERVER], env);
  assert.equal(r.code, 3, r.err);
  assert.match(r.out, new RegExp(`^WINDOW_ID=${WID}$`, 'm'), 'the window id is still printed');
  assert.match(r.err, new RegExp(`window ${WID} exited before it was proven started`));
  assert.ok(r.err.includes(`the client's log is ${log}`), r.err);
  assert.ok(r.err.includes(`the server it attached to was ${SERVER}`), r.err);
  assert.doesNotMatch(r.err, /by hand/);

  const r2 = await tab(full(), env);
  assert.equal(r2.code, 3, r2.err);
  assert.ok(r2.err.includes(`the client's log is ${log}`), r2.err);
  assert.doesNotMatch(r2.err, /server it attached to/);
});

// ---- the session's name in the phone's list, which --title never set ----
//
// The tab title and the session title are different fields: `--title` names the
// kitty tab, and opencode derives the session's own title from the brief's first
// line, so every seat started from the same brief read as that brief in the
// phone's session list. After the launch proves SESSION the launcher names the
// session too, through lib/opencode-server.mjs' requestJson, and a refusal
// there is reported without failing a launch that is already running.

const withStubbedServer = async (opts, fn) => {
  const stub = await startStubServer(opts);
  const reg = writeRegistry(stateDir, stub.port, stub.password, { file: path.join(stateDir, `registry-${stub.port}.json`) });
  try {
    await fn(stub, reg);
  } finally {
    await stub.close();
    await fs.rm(reg, { force: true });
  }
};

test('the proved session is named after --title without its prefix when --seat-name is absent', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  await withStubbedServer({}, async (stub, reg) => {
    const r = await tab(full(), { AGENT_SWITCHBOARD_OPENCODE_SERVICE: reg });
    assert.equal(r.code, 0, r.err);
    assert.equal(stub.state.patches.length, 1, 'exactly one PATCH, to the session the launch proved');
    assert.equal(stub.state.patches[0].sessionId, 'ses_new');
    assert.equal(stub.state.patches[0].body.title, 'test');
  });
});

test('an explicit --seat-name names the session, and --title keeps naming the tab', async () => {
  const seat = 'wN: deepseek · role · scope';
  await beacon(WID);
  addSession('ses_named', MODEL);
  await withStubbedServer({}, async (stub, reg) => {
    const r = await tab([...full(), '--seat-name', seat], { AGENT_SWITCHBOARD_OPENCODE_SERVICE: reg });
    assert.equal(r.code, 0, r.err);
    assert.equal(stub.state.patches.length, 1);
    assert.equal(stub.state.patches[0].sessionId, 'ses_named');
    assert.equal(stub.state.patches[0].body.title, seat);
    // The tab is unchanged: --title still names the kitty tab and the ledger row.
    assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /^--tab-title\nopencode: test$/m);
    const row = await fs.readFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), 'utf8');
    assert.equal(row, `${WID} ${process.pid} @test-launcher opencode: test\n`);
  });
});

test('a refused rename leaves a good launch at exit 0, naming the session and the reason', async () => {
  await beacon(WID);
  addSession('ses_new', MODEL);
  await withStubbedServer({ patchStatus: 500 }, async (stub, reg) => {
    const r = await tab(full(), { AGENT_SWITCHBOARD_OPENCODE_SERVICE: reg });
    assert.equal(r.code, 0, 'the session is running and usable');
    assert.match(r.out, /^SESSION=ses_new$/m);
    assert.equal(stub.state.patches.length, 1);
    assert.match(r.err, /could not name session ses_new/);
    assert.match(r.err, /500/);
    assert.equal(await exists('closed'), false, 'the tab is left open');
  });
});

// The one-slot gate reads kitty fresh and treats "no answer" as a refusal.
const holdSlot = () =>
  fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${WID} ? @other-seat opencode: other\n`);

test('a package tab is refused while another seat holds the slot', async () => {
  await holdSlot();
  const r = await tab(full());
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /holds the package-tab slot/);
  assert.equal(await exists('launch-args'), false);
});

// The probe answers (read 1); the slot's own fresh read (read 2) gets no answer.
// An empty answer must stop the launch, not come back as "the slot is free".
test('a slot read that gets no answer stops the launch (exit 2), rather than freeing the slot', async () => {
  await holdSlot();
  await fs.writeFile(path.join(stateDir, 'ls-fail-after'), '1');
  const r = await tab(full());
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /cannot tell who holds the slot/);
  assert.equal(await exists('launch-args'), false);
});

test('--close closes a launched window and drops the beacons naming it', async () => {
  const sbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-sb-'));
  const env = isolatedEnv({ AGENT_SWITCHBOARD_DIR: sbDir });
  const lib = fileURLToPath(new URL('../lib/presence.mjs', import.meta.url));
  const node = (code) => run(process.execPath, ['--input-type=module', '-e', code, lib], { env });
  await node(`const p = await import(process.argv[1]);
    p.recordPresence({ cwd: '/a', sessionId: 'ses_tab', windowId: ${WID} });
    p.recordPresence({ cwd: '/b', sessionId: 'ses_other', windowId: ${WID + 5} });`);
  await fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${WID} ${process.pid} @test-launcher opencode: test\n`);
  let r;
  try {
    r = await run('bash', [SCRIPT, '--close', String(WID)], {
      env: { ...env, PATH: `${binDir}:${process.env.PATH}`, XDG_RUNTIME_DIR: stateDir, CLAUDE_SESSION_ID: 'test-launcher' },
    });
  } catch (e) {
    assert.fail(`--close failed: ${e.stderr}`);
  }
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
  const left = await node(`const p = await import(process.argv[1]);
    console.log(p.readAllPresence().map((b) => b.sessionId).join(','));`);
  assert.equal(left.stdout.trim(), 'ses_other');
  await fs.rm(sbDir, { recursive: true, force: true });
});

test('--close of a window it did not launch is refused and drops nothing', async () => {
  const sbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'octab-sb-'));
  const env = isolatedEnv({ AGENT_SWITCHBOARD_DIR: sbDir });
  const lib = fileURLToPath(new URL('../lib/presence.mjs', import.meta.url));
  const node = (code) => run(process.execPath, ['--input-type=module', '-e', code, lib], { env });
  await node(`const p = await import(process.argv[1]); p.recordPresence({ cwd: '/a', sessionId: 'ses_tab', windowId: ${WID} });`);
  const r = await run('bash', [SCRIPT, '--close', String(WID)], {
    env: { ...env, PATH: `${binDir}:${process.env.PATH}`, XDG_RUNTIME_DIR: stateDir },
  }).then(() => ({ code: 0 }), (e) => ({ code: e.code }));
  assert.notEqual(r.code, 0);
  assert.equal(await exists('closed'), false);
  const left = await node(`const p = await import(process.argv[1]); console.log(p.readAllPresence().length);`);
  assert.equal(left.stdout.trim(), '1');
  await fs.rm(sbDir, { recursive: true, force: true });
});

// ---- the shared tab ledger: --list, --close, the diagnostics and the rename ----
//
// lib/tab-ledger.sh serves both launchers, so these cases run through
// opencode-tab.sh and claude-tab.sh has its own ledger cases in its test file.
// A row is `WID PID @LAUNCHER TITLE`; the kitty stub serves window WID with
// this process's pid, so a row carrying process.pid is live and any other
// window id is gone.

const ledgerFile = () => path.join(stateDir, `opencode-tab-launched.${process.getuid()}`);
const writeRows = async (...rows) => {
  await fs.writeFile(ledgerFile(), rows.length ? `${rows.join('\n')}\n` : '');
};
const GONE = '424242';

test('--list shows which session launched each live row and prunes gone rows', async () => {
  await writeRows(`${WID} ${process.pid} @sess-A opencode: live work`, `${GONE} 99999 @sess-B opencode: gone work`);
  const r = await tab(['--list']);
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.out, new RegExp(`${WID}\\s+live\\s+sess-A\\s+state=unknown tool=- age=-\\s+opencode: live work`));
  assert.doesNotMatch(r.out, new RegExp(GONE), 'the gone row is listed nowhere');
  assert.match(r.err, /pruned 1 gone row/);
  const kept = await fs.readFile(ledgerFile(), 'utf8');
  assert.match(kept, new RegExp(`^${WID} ${process.pid} @sess-A opencode: live work`, 'm'));
  assert.doesNotMatch(kept, new RegExp(GONE), 'the gone row is deleted from the ledger');
});

test('--list reads a pre-launcher row as unknown and keeps its full title', async () => {
  await writeRows(`${WID} ${process.pid} opencode: legacy title words here`);
  const r = await tab(['--list']);
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.out, new RegExp(`${WID}\\s+live\\s+unknown\\s+state=unknown tool=- age=-\\s+opencode: legacy title words here`));
});

// Claim release: a window closed by hand never reaches --close,
// so every place the script learns a window is gone
// releases its claims. The claim CLI is stubbed through SWITCHBOARD_TASK_CLAIM.
const claimStub = async () => {
  const p = path.join(binDir, 'task-claim-stub.mjs');
  await fs.writeFile(
    p,
    [
      "import fs from 'node:fs';",
      `const state = ${JSON.stringify(stateDir)};`,
      "fs.appendFileSync(`${state}/claim-calls`, `${process.argv.slice(2).join(' ')}\\n`);",
      '',
    ].join('\n'),
  );
  return p;
};
const claimCalls = async () =>
  (await fs.readFile(path.join(stateDir, 'claim-calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);

test('--close releases the closed window’s claims', async () => {
  await writeRows(`${WID} ${process.pid} @seatA opencode: mine`);
  const r = await tab(['--close', String(WID)], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.deepEqual(await claimCalls(), [`--release-owner kitty:${WID}`]);
  assert.equal(await exists('closed'), true, 'the window was closed');
});

test('a window closed by hand: --close on its gone id releases its claims', async () => {
  await writeRows(`${GONE} 99999 @seatA opencode: closed by hand`);
  const r = await tab(['--close', GONE], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.err, /already gone .*claims released/);
  assert.deepEqual(await claimCalls(), [`--release-owner kitty:${GONE}`]);
});

test('a window closed by hand whose row --list already pruned: --close still releases its claims', async () => {
  await writeRows(`${WID} ${process.pid} @seatA opencode: mine`);
  const r = await tab(['--close', GONE], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.err, /gone and has no state row .*released its kitty:424242 claims/);
  assert.deepEqual(await claimCalls(), [`--release-owner kitty:${GONE}`]);
});

test('a live window with no row is still refused, and its claims are left alone', async () => {
  await writeRows();
  const r = await tab(['--close', String(WID)], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 1, `${r.out}${r.err}`);
  assert.match(r.err, /not launched by this script|another session/i);
  assert.deepEqual(await claimCalls(), []);
  assert.equal(await exists('closed'), false, 'the foreign window was not closed');
});

test('the --list prune of a gone row releases that window’s claims', async () => {
  await writeRows(`${WID} ${process.pid} @seatA opencode: live`, `${GONE} 99999 @seatB opencode: closed by hand`);
  const r = await tab(['--list'], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.deepEqual(await claimCalls(), [`--release-owner kitty:${GONE}`]);
});

// --list prunes rows and releases claims, so it reads kitty fresh: a list
// cached before the window opened would prune a live seat. The suite runs with
// the cache off (TTL 0); this test turns it on.
test('--list reads fresh: a cached list from before the window opened prunes nothing and releases nothing', async () => {
  const ttl = { AGENT_KITTY_LS_TTL_MS: '60000' };
  await fs.writeFile(path.join(stateDir, 'gone'), '');
  const KITTY_LS = fileURLToPath(new URL('../lib/kitty-ls.mjs', import.meta.url));
  const primed = await run('node', [KITTY_LS, '--fresh'], { env: tabEnv(ttl) });
  assert.equal(primed.stdout.trim(), '[]', 'the cache holds a list without the window');
  await fs.rm(path.join(stateDir, 'gone'));
  await writeRows(`${WID} ${process.pid} @seatA opencode: just launched`);
  const r = await tab(['--list'], { ...ttl, SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.out, new RegExp(`${WID}\\s+live`));
  assert.deepEqual(await claimCalls(), [], 'no claim released');
  assert.match(await fs.readFile(ledgerFile(), 'utf8'), new RegExp(`^${WID} `, 'm'));
});

// A row written while kitty did not answer the pid read has pid `?`; the
// next --list that sees the window live records its pid.
test('--list adopts the live pid into a row written with an unknown pid', async () => {
  await writeRows(`${WID} ? @seatA opencode: unproven`);
  const r = await tab(['--list'], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.out, new RegExp(`${WID}\\s+live`));
  assert.match(await fs.readFile(ledgerFile(), 'utf8'), new RegExp(`^${WID} ${process.pid} @seatA opencode: unproven$`, 'm'));
  assert.deepEqual(await claimCalls(), []);
});

test('kitty that stops answering after the launch: never exit 2; the row and the claim are written and the exit is 3', async () => {
  await fs.writeFile(path.join(stateDir, 'ls-fail-after-launch'), '');
  const r = await tab([...full(), '--no-probe'], { SWITCHBOARD_TASK_CLAIM: await claimStub() });
  assert.notEqual(r.code, 2, `exit 2 sends the caller to a headless rerun: ${r.err}`);
  assert.equal(r.code, 3, r.err);
  assert.match(r.out, new RegExp(`^WINDOW_ID=${WID}$`, 'm'));
  assert.match(await fs.readFile(ledgerFile(), 'utf8'), new RegExp(`^${WID} \\? @test-launcher opencode: test$`, 'm'));
  assert.ok((await claimCalls()).some((c) => c.startsWith(`--claim ${cwd} brief:brief.md --owner kitty:${WID}`)), (await claimCalls()).join('\n'));
  assert.equal(await exists('closed'), false, 'the tab is left open');
});

test('a missing claim CLI is a loud skip, never a refusal', async () => {
  const r = await tab(full(), { SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'no-such-cli.mjs') });
  assert.match(r.err, /task-claim CLI not found at .*no-such-cli\.mjs/);
  assert.doesNotMatch(r.err, /refus/i);
});

// ---- a dead kitty socket is diagnosed, not just reported ----
// 2026-10-02: a /tmp sweep deleted kitty's live socket and every caller got
// only "kitty remote control unavailable", with kitty's own error discarded.
// The refusal carries that error, $KITTY_LISTEN_ON, and whether the socket
// path still exists.
for (const [name, args] of [
  ['--list', () => ['--list']],
  ['--close', () => ['--close', String(WID)]],
  ['a launch', () => full()],
]) {
  test(`${name} with a deleted kitty socket names the error, the socket and the restart`, async () => {
    await fs.writeFile(path.join(stateDir, 'ls-fail'), '');
    const sock = path.join(stateDir, 'kitty-socket-7028');
    const r = await tab(args(), { KITTY_LISTEN_ON: `unix:${sock}` });
    assert.equal(r.code, 2, `${r.out}${r.err}`);
    assert.match(r.err, /kitty remote control unavailable/, 'agent-send greps this phrase');
    assert.match(r.err, /dial unix .*kitty-socket-7028: connect: no such file or directory/);
    assert.match(r.err, new RegExp(`KITTY_LISTEN_ON=unix:${sock.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(r.err, /socket path does not exist/);
    assert.match(r.err, /restart kitty/);
    assert.equal(await exists('launch-args'), false);
  });
}

test('a kitty failure with the socket present does not claim it was deleted', async () => {
  await fs.writeFile(path.join(stateDir, 'ls-fail'), '');
  const sock = path.join(stateDir, 'kitty-socket-present');
  await fs.writeFile(sock, '');
  try {
    const r = await tab(['--list'], { KITTY_LISTEN_ON: `unix:${sock}` });
    assert.equal(r.code, 2, `${r.out}${r.err}`);
    assert.match(r.err, /dial unix/);
    assert.doesNotMatch(r.err, /does not exist/);
  } finally {
    await fs.rm(sock, { force: true });
  }
});

// ---- the ledger moved from omp-tab-launched.<uid> to opencode-tab-launched.<uid> ----

const legacyLedger = () => path.join(stateDir, `omp-tab-launched.${process.getuid()}`);

test('a ledger under the former name is moved to the new name, rows kept', async () => {
  const rows = `${WID} ${process.pid} @seatA opencode: carried over\n`;
  await fs.rm(ledgerFile(), { force: true });
  await fs.writeFile(legacyLedger(), rows);
  try {
    const r = await tab(['--list']);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.out, /opencode: carried over/);
    assert.equal(await fs.readFile(ledgerFile(), 'utf8'), rows);
    assert.equal(await exists(path.basename(legacyLedger())), false, 'the former file is gone');
  } finally {
    await fs.rm(legacyLedger(), { force: true });
  }
});

test('an existing new ledger is never overwritten by a leftover former one', async () => {
  const keep = `${WID} ${process.pid} @seatA opencode: current\n`;
  await fs.writeFile(ledgerFile(), keep);
  await fs.writeFile(legacyLedger(), `${WID} ${process.pid} @old omp: stale\n`);
  try {
    const r = await tab(['--list']);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(await fs.readFile(ledgerFile(), 'utf8'), keep);
  } finally {
    await fs.rm(legacyLedger(), { force: true });
  }
});
