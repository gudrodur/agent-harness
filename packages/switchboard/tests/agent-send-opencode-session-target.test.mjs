// agent-send to an OpenCode session: by window, and by bare session id.
//
// A window's session is what its own client proves (its `--session`, or its
// `--prompt` equal to one session's first message), never what a presence
// beacon joined by directory says, and a window with no proof is refused
// instead of being sent to a neighbour. A session with no presence beacon (a
// resumed one, before its first turn) is addressable by its `ses_` id alone,
// and only through its server: with no server nothing is queued and nothing
// is typed anywhere.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/agent-send-opencode-session-target.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { startStubServer, writeRegistry } from './helpers/opencode-stub.mjs';
import { readRows } from '../lib/agent-mailbox.mjs';

const run = promisify(execFile);
const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));

const CWD = '/work/shared-checkout';
const LANES = [
  { win: 991011, sid: 'ses_laneAlpha0000000000001', brief: 'Read /notes/brief-alpha-lane.md and carry it out in full.' },
  { win: 991012, sid: 'ses_laneBravo0000000000002', brief: 'Read /notes/brief-bravo-lane.md and carry it out in full.' },
];
const OTHER_SID = 'ses_laneNewest00000000009'; // the newest session in the shared directory
const BARE_SID = 'ses_resumedNoBeacon0000007';
const miniArgv = (brief) => ['/home/x/opencode', 'mini', '--server', 'http://127.0.0.1:49374', '--prompt', brief];

let dir;
let n = 0;
let mboxDir;
let presFile;
let kittyLog;
let kittyStub;
let lsStub;
let ocDb;
let lsFile;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-send-ocsession-'));
});
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  n += 1;
  mboxDir = path.join(dir, `mbox-${n}`);
  presFile = path.join(dir, `presence-${n}.json`);
  kittyLog = path.join(dir, `kitty-send-${n}.log`);
  kittyStub = path.join(dir, `kitty-send-${n}.sh`);
  lsStub = path.join(dir, `kitty-${n}.sh`);
  lsFile = path.join(dir, `ls-${n}.json`);
  ocDb = path.join(dir, `opencode-${n}.db`);
  fs.mkdirSync(mboxDir, { recursive: true });
  // Typing is recorded and reported as "nothing sent": no case here may reach it.
  fs.writeFileSync(kittyStub, `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(kittyLog)}\nexit 5\n`, { mode: 0o755 });
  // `kitty @ ls` answers the canned table.
  fs.writeFileSync(lsStub, `#!/usr/bin/env bash\ncase "$*" in *ls*) cat ${JSON.stringify(lsFile)} ;; esac\n`, { mode: 0o755 });
});

const NO_SUCH_PID = 2_147_000_000;
const writeLs = (windows) => {
  const created = (Date.now() - 120_000) * 1e6;
  fs.writeFileSync(lsFile, JSON.stringify([{
    tabs: [{
      title: 'lanes',
      windows: windows.map((w) => ({
        id: w.id, title: w.title ?? 'lane', pid: w.pid ?? process.pid, cwd: CWD, created_at: created,
        // A pid that is not running: the client's start time is unknown here, so the window's birth is the lower bound.
        foreground_processes: [{ pid: NO_SUCH_PID, cmdline: w.argv }],
      })),
    }],
  }]));
};

const writeStore = (sessions) => {
  const db = new DatabaseSync(ocDb);
  db.exec(`CREATE TABLE session_v2 (
    id TEXT PRIMARY KEY, directory TEXT, model TEXT, parent_id TEXT,
    time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT)`);
  db.exec(`CREATE TABLE session_message (
    id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
    time_created INTEGER, time_updated INTEGER, data TEXT)`);
  const insS = db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?)');
  const insM = db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
  sessions.forEach((s, i) => {
    const t = Date.now() - 30_000 + i * 1000;
    insS.run(s.sid, CWD, '{"id":"m"}', null, t, t, t + 500, 'succeeded');
    insM.run(`u-${s.sid}`, s.sid, 'user', 1, t, t, JSON.stringify({ time: { created: t }, text: s.brief }));
  });
  db.close();
};

// A beacon recorded in a lane's window naming a different session: the join
// that misrouted the note before.
const writeBeacons = (rows) => {
  const now = new Date().toISOString();
  fs.writeFileSync(presFile, JSON.stringify({
    beacons: rows.map((r) => ({ cwd: CWD, branch: 'main', repo: 'x/repo', mailbox: true, firstTick: now, lastTick: now, ...r })),
  }));
};

const env = (registry, extra = {}) => isolatedEnv({
  AGENT_MAILBOX_DIR: mboxDir,
  AGENT_MAILBOX_PRESENCE_FILE: presFile,
  AGENT_MAILBOX_KITTY: lsStub,
  AGENT_SEND_KITTY_SEND: kittyStub,
  AGENT_SWITCHBOARD_OPENCODE_SERVICE: registry,
  OPENCODE_TAB_DB: ocDb,
  AGENT_SEND_BUDGET_S: '2',
  AGENT_SEND_IDLE_WAIT_S: '0',
  AGENT_SEND_BUSY_WAIT_S: '1',
  ...extra,
});

const send = async (args, e) => {
  try {
    const r = await run(process.execPath, [SEND, ...args], { encoding: 'utf8', timeout: 40_000, env: e });
    return { code: 0, out: r.stdout ?? '', err: r.stderr ?? '' };
  } catch (err) {
    return { code: err.code ?? 1, out: err.stdout ?? '', err: err.stderr ?? '' };
  }
};

const withServer = async (fn) => {
  const stub = await startStubServer();
  const reg = writeRegistry(dir, stub.port, stub.password, { file: path.join(dir, `reg-${n}.json`) });
  try {
    await fn(stub, reg);
  } finally {
    await stub.close();
  }
};

test('a window target spelled window:<id> is the same window id', async () => {
  writeLs([{ id: LANES[0].win, argv: miniArgv(LANES[0].brief) }]);
  writeStore([LANES[0]]);
  writeBeacons([{ sessionId: LANES[0].sid, windowId: LANES[0].win }]);
  await withServer(async (stub, reg) => {
    const r = await send(['--to', `window:${LANES[0].win}`, '--text', 'spelled the launch way'], env(reg));
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(stub.state.prompts.length, 1);
    assert.equal(stub.state.prompts[0].sessionId, LANES[0].sid);
  });
});

test('window:<id> with no reachable consumer is refused in one line naming the mailbox key its process names', async () => {
  const sid = 'ses_resumedNoBeacon0000007';
  // A resumed seat whose beacon is parked with no window id: the window exists,
  // its client argv names the session, but the store does not hold it either.
  writeLs([{ id: 991030, argv: ['/home/x/opencode', '--session', sid] }]);
  writeStore([]);
  writeBeacons([]);
  const r = await send(['--to', 'window:991030', '--text', 'must not vanish'], env(path.join(dir, 'no-registry.json')));
  assert.notEqual(r.code, 0, `${r.out}${r.err}`);
  const refusals = r.err.split('\n').filter((l) => l.startsWith('agent-send: '));
  assert.equal(refusals.length, 1, `one refusal line, got:\n${r.err}`);
  assert.match(r.err, new RegExp(`--to -work-shared-checkout__${sid}`));
  assert.doesNotMatch(r.err, /candidates:|more: agent-send --who/);
});

test('window:<id> with no beacon and no session in its argv says to send by mailbox key', async () => {
  writeLs([{ id: 991031, argv: ['/usr/bin/claude'] }]);
  writeStore([]);
  writeBeacons([]);
  const r = await send(['--to', 'window:991031', '--text', 'must not vanish'], env(path.join(dir, 'no-registry.json')));
  assert.notEqual(r.code, 0, `${r.out}${r.err}`);
  const refusals = r.err.split('\n').filter((l) => l.startsWith('agent-send: '));
  assert.equal(refusals.length, 1, `one refusal line, got:\n${r.err}`);
  assert.match(r.err, /window 991031/);
  assert.match(r.err, /send by mailbox key instead/);
  assert.doesNotMatch(r.err, /candidates:|more: agent-send --who/);
});

test('a window is sent to the session its own client proves, whatever a beacon in that window says', async () => {
  writeLs(LANES.map((l) => ({ id: l.win, argv: miniArgv(l.brief) })));
  writeStore([...LANES, { sid: OTHER_SID, brief: 'Read /notes/brief-newest-lane.md and carry it out.' }]);
  // Each lane's window recorded a beacon naming the newest session: the stale
  // join the old resolver answered with. The second lane has no beacon at all.
  writeBeacons([{ sessionId: OTHER_SID, windowId: LANES[0].win }, { sessionId: OTHER_SID }]);
  for (const lane of LANES) {
    await withServer(async (stub, reg) => {
      const r = await send(['--to', String(lane.win), '--text', `note for ${lane.sid}`], env(reg));
      assert.equal(r.code, 0, `${lane.win}: ${r.out}${r.err}`);
      assert.match(r.err, /through its OpenCode server/);
      assert.equal(stub.state.prompts.length, 1);
      assert.equal(stub.state.prompts[0].sessionId, lane.sid);
      assert.equal(fs.existsSync(kittyLog), false, 'nothing was typed');
    });
  }
});

test('a window whose session cannot be proven is refused, and nothing reaches any session', async () => {
  const twin = { sid: 'ses_laneAlphaTwin00000004', brief: LANES[0].brief };
  writeLs([
    { id: 991020, argv: ['/home/x/opencode'] },
    { id: 991021, argv: miniArgv('Read /notes/brief-delta-lane.md and carry it out in full.') },
    { id: LANES[0].win, argv: miniArgv(LANES[0].brief) },
  ]);
  writeStore([...LANES, twin]);
  writeBeacons([{ sessionId: OTHER_SID, windowId: 991020 }, { sessionId: OTHER_SID }]);
  for (const win of [991020, 991021, LANES[0].win]) {
    await withServer(async (stub, reg) => {
      const r = await send(['--to', String(win), '--text', 'must not land anywhere'], env(reg));
      assert.notEqual(r.code, 0, `${win}: ${r.out}${r.err}`);
      assert.match(r.err, /cannot be proven/);
      assert.match(r.err, /opencode-session-/);
      assert.equal(stub.state.prompts.length, 0);
      assert.equal(fs.existsSync(kittyLog), false, 'nothing was typed');
    });
  }
});

test('a bare ses_ id with no presence beacon is delivered through its server', async () => {
  // A resumed session has no beacon until its first turn; the window and the
  // mailbox key both failed to name it (2026-11-29).
  writeBeacons([{ sessionId: OTHER_SID, windowId: 991011 }, { sessionId: 'ses_laneCharlie00000000003', windowId: 991013 }]);
  writeLs([]);
  await withServer(async (stub, reg) => {
    const r = await send(['--to', BARE_SID, '--text', 'carry on from where you stopped'], env(reg));
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.match(r.err, /through its OpenCode server/);
    assert.equal(stub.state.prompts.length, 1);
    assert.equal(stub.state.prompts[0].sessionId, BARE_SID);
    assert.equal(stub.state.prompts[0].body.text, 'carry on from where you stopped');
    assert.equal(fs.existsSync(kittyLog), false, 'nothing was typed');
  });
});

test('a bare ses_ id that has a beacon is delivered to that session too', async () => {
  writeBeacons([{ sessionId: BARE_SID, windowId: 991011 }]);
  writeLs([]);
  await withServer(async (stub, reg) => {
    const r = await send(['--to', BARE_SID, '--text', 'a seat with a beacon'], env(reg));
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    assert.equal(stub.state.prompts.length, 1);
    assert.equal(stub.state.prompts[0].sessionId, BARE_SID);
  });
});

test('a bare ses_ id whose server does not answer is refused: nothing queued, nothing typed', async () => {
  writeBeacons([]);
  writeLs([]);
  const r = await send(['--to', BARE_SID, '--text', 'no server to take this'], env(path.join(dir, 'no-registry.json')));
  assert.notEqual(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.err, /nothing was sent/);
  assert.match(r.err, new RegExp(BARE_SID));
  assert.equal(fs.existsSync(kittyLog), false, 'nothing was typed');
  const queued = fs.readdirSync(mboxDir).flatMap((f) => readRows(f.replace(/\.jsonl$/, ''), { dir: mboxDir }));
  assert.equal(queued.filter((x) => x && x.text === 'no server to take this').length, 0, 'no mailbox row was left behind');
});
