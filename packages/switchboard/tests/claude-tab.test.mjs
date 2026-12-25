// Tests for claude-tab.sh: the argument gate, the kitty gate, and the start
// proof (a new Claude Code transcript in --cwd's projects dir, its model, and
// with --rc its bridge-session row).
//
// Same method as opencode-tab.test.mjs: a PATH stub for `kitty` records launch
// and close-window and serves one live window, `sleep` is a no-op. The stub's
// launch copies $state/session.jsonl into the transcripts dir, the way Claude
// Code writes its first rows after the tab starts.
//
// Run: node --test tests/claude-tab.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import * as BG from './fixtures/claude-background-screens.mjs';

const run = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../bin/claude-tab.sh', import.meta.url));
const WID = 992101;
// A second live window another seat launched: its pid is a real process that
// is not this script's ancestor, so the slot gate counts it.
const OTHER_WID = 992102;

let binDir, stateDir, cwd, brief, projects, tdir, config, other;

before(async () => {
  binDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cltab-bin-'));
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cltab-state-'));
  cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cltab-cwd-')));
  brief = path.join(stateDir, 'brief.md');
  await fs.writeFile(brief, '# Brief\n');
  // The operator's reseat rules, where the launcher's reseat prompt points.
  await fs.mkdir(path.join(stateDir, 'skills', 'fleet', 'references'), { recursive: true });
  await fs.writeFile(path.join(stateDir, 'skills', 'fleet', 'references', 'reseat-one-seat.md'), '# Reseat\n');
  projects = path.join(stateDir, 'projects');
  tdir = path.join(projects, cwd.replace(/[^A-Za-z0-9-]/g, '-'));
  config = path.join(stateDir, 'claude.json');
  other = spawn('/usr/bin/sleep', ['600'], { stdio: 'ignore' });
  const lsJson = `[{"tabs":[{"windows":[{"id":${WID},"pid":${process.pid}},{"id":${OTHER_WID},"pid":${other.pid}}]}]}]`;
  const lsWithoutWid = `[{"tabs":[{"windows":[{"id":${OTHER_WID},"pid":${other.pid}}]}]}]`;
  await fs.writeFile(
    path.join(binDir, 'kitty'),
    [
      '#!/usr/bin/env bash',
      `state=${JSON.stringify(stateDir)}`,
      `tdir=${JSON.stringify(tdir)}`,
      'printf \'%s\\n\' "$*" >> "$state/kitty-calls"',
      'case "$1/$2" in',
      '  @/ls) [ -f "$state/nokitty" ] && exit 1',
      '        [ -f "$state/hang" ] && exec /usr/bin/sleep 30',
      // ls-fail-after-launch holds how many reads after the launch get no
      // answer (a kitty that stops answering once the tab is open).
      '        if [ -f "$state/ls-fail-after-launch" ] && [ -f "$state/launched" ]; then n=$(cat "$state/ls-after-count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$state/ls-after-count"; [ "$n" -le "$(cat "$state/ls-fail-after-launch")" ] && { echo "Error: Failed to connect: Connection refused" >&2; exit 1; }; fi',
      '        if [ -f "$state/ls-fail-after" ]; then n=$(cat "$state/ls-count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n > "$state/ls-count"; [ "$n" -gt "$(cat "$state/ls-fail-after")" ] && exit 1; fi',
      // A close that took effect: the closed window is no longer listed (close-noop: kitty reports
      // success and the window stays, as a close that did not reach it).
      '        if [ -f "$state/closed" ] && [ ! -f "$state/close-noop" ] && grep -q "id:' + WID + '$" "$state/closed"; then printf \'%s\\n\' ' + JSON.stringify(lsWithoutWid) + '; exit 0; fi',
      '        [ -f "$state/ls.json" ] && { cat "$state/ls.json"; exit 0; }',
      '        if [ -f "$state/gone" ]; then echo "[]"; else printf \'%s\\n\' ' + JSON.stringify(lsJson) + '; fi ;;',
      '  @/launch) printf \'%s\\n\' "$@" > "$state/launch-args"; : > "$state/launched"',
      '            [ -f "$state/session.jsonl" ] && mkdir -p "$tdir" && cp "$state/session.jsonl" "$tdir/new-session.jsonl"',
      '            [ -x "$state/on-launch" ] && "$state/on-launch"',
      '            echo ' + WID + ' ;;',
      '  @/close-window) printf \'%s\\n\' "$*" > "$state/closed" ;;',
      '  @/get-text) [ -f "$state/screen" ] && cat "$state/screen" ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  // `sleep` is a no-op; $state/on-sleep, when present, runs in its place (a
  // test kills the window's process from it, during the wait loop).
  await fs.writeFile(path.join(binDir, 'sleep'), `#!/usr/bin/env bash\n[ -x ${JSON.stringify(path.join(stateDir, 'on-sleep'))} ] && ${JSON.stringify(path.join(stateDir, 'on-sleep'))}\nexit 0\n`, { mode: 0o755 });
  await fs.writeFile(path.join(binDir, 'claude'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
});

after(async () => {
  other.kill();
  for (const d of [binDir, stateDir, cwd]) await fs.rm(d, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const f of ['launch-args', 'closed', 'screen', 'ls.json', 'ls-fail-after', 'ls-count', 'ls-fail-after-launch', 'ls-after-count', 'launched', 'claim-calls-launch', 'fake-claim-launch.mjs', 'switchboard.db', 'switchboard.db-wal', 'switchboard.db-shm', 'nokitty', 'gone', 'close-noop', 'session.jsonl', 'on-launch', 'on-sleep', 'hang', 'kitty-calls', 'sessions', 'opencode-tab-launched.' + os.userInfo().uid]) {
    await fs.rm(path.join(stateDir, f), { recursive: true, force: true });
  }
  await fs.rm(projects, { recursive: true, force: true });
  await trust(path.dirname(cwd));
});

// Folder trust as Claude Code keeps it; set on the parent, so the test also
// covers inheritance.
const trust = (dir, accepted = true) =>
  fs.writeFile(config, JSON.stringify({ projects: { [dir]: { hasTrustDialogAccepted: accepted } } }));

// The rows Claude Code writes: a notice on "<synthetic>", then the first real
// assistant turn; `bridge` adds the Remote Control row.
const session = (model, { bridge = false } = {}) => {
  const rows = [
    { type: 'user', cwd, message: { role: 'user', content: 'Read the brief' } },
    { type: 'assistant', cwd, message: { model: '<synthetic>', content: [] } },
    { type: 'assistant', cwd, message: { model, content: [] } },
  ];
  if (bridge) rows.push({ type: 'bridge-session', cwd });
  return fs.writeFile(path.join(stateDir, 'session.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};

const tabEnv = (extraEnv = {}) => isolatedEnv({
        PATH: `${binDir}:${process.env.PATH}`,
        XDG_RUNTIME_DIR: stateDir,
        CLAUDE_SESSION_ID: 'test-launcher',
        CLAUDE_TAB_PROJECTS: projects,
        CLAUDE_TAB_CONFIG: config,
        CLAUDE_SESSIONS_DIR: path.join(stateDir, 'sessions'),
        SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'no-claim-cli.mjs'),
        OPENCODE_TAB_DB: path.join(stateDir, 'no-opencode.db'),
        AGENT_SWITCHBOARD_DB: path.join(stateDir, 'switchboard.db'),
        AGENT_MAILBOX_KITTY: path.join(binDir, 'kitty'),
        // The config root is the fixture dir, never the developer's own config dir:
        // a file found there made the reseat tests pass locally and fail in CI.
        AGENT_CONFIG_HOME: stateDir,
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
const full = (...extra) => ['--title', 'claude: test', '--brief', brief, '--model', 'opus', '--cwd', cwd, ...extra];
const stateRows = () => fs.readFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), 'utf8');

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

test('a model that is not a Claude alias or id is refused', async () => {
  const r = await tab(['--title', 't', '--brief', brief, '--model', 'gpt-5', '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--model takes opus/);
});

test('--snapshot-model stands in for --model when there is none, and an explicit --model wins over it', async () => {
  const alone = await tab(['--title', 't', '--brief', brief, '--snapshot-model', 'gpt-5', '--cwd', cwd]);
  assert.equal(alone.code, 1);
  assert.match(alone.err, /--model takes opus, sonnet, haiku, fable or a full claude-\* id, got: gpt-5/);
  const both = await tab(full('--snapshot-model', 'gpt-5'));
  assert.doesNotMatch(both.err, /unknown argument|--model takes/);
});

test('a relative --brief is refused', async () => {
  const r = await tab(['--title', 't', '--brief', 'brief.md', '--model', 'opus', '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--brief must be absolute/);
});

test('the brief lint runs here too: a trailer or a bare #N placeholder refuses before any launch', async () => {
  const trailer = path.join(stateDir, 'brief-trailer.md');
  await fs.writeFile(trailer, '# Brief\n- End each body with `Co-Authored-By: Claude <noreply@anthropic.com>`.\n');
  const r = await tab(['--title', 't', '--brief', trailer, '--model', 'opus', '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /brief line\(s\) 2 ask for a Co-Authored-By trailer/);
  assert.equal(await exists('launch-args'), false);

  const ph = path.join(stateDir, 'brief-ph.md');
  await fs.writeFile(ph, '# Brief\n- Commit as "fix: retry once (#N)".\n');
  const r2 = await tab(['--title', 't', '--brief', ph, '--model', 'opus', '--cwd', cwd]);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /brief line\(s\) 2 carry a bare #N placeholder/);
  assert.equal(await exists('launch-args'), false);
});

test('an untrusted folder is refused before launch', async () => {
  await trust(cwd, false);
  const r = await tab(full());
  assert.equal(r.code, 1);
  assert.match(r.err, /has not trusted .* nothing launched/s);
  assert.equal(await exists('launch-args'), false);
});

test('no kitty remote control exits 2', async () => {
  await fs.writeFile(path.join(stateDir, 'nokitty'), '');
  const r = await tab(full());
  assert.equal(r.code, 2);
  assert.equal(await exists('launch-args'), false);
});

test('a new session on the asked family: exit 0, SESSION printed, state row written', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^WINDOW_ID=${WID}$`, 'm'));
  assert.match(r.out, new RegExp(`^SESSION=${tdir}/new-session\\.jsonl$`, 'm'));
  assert.match(r.err, /on claude-opus-5-5/);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^claude\n--model\nopus\n/m);
  assert.doesNotMatch(args, /--remote-control/);
  assert.match(args, new RegExp(`^Read ${brief} and carry it out`, 'm'));
  assert.equal(await stateRows(), `${WID} ${process.pid} @test-launcher claude: test\n`);
  assert.equal(await exists('closed'), false);
});

test('a full model id must match exactly, context suffix aside', async () => {
  await session('claude-opus-5-5');
  const ok = await tab(['--title', 't', '--brief', brief, '--model', 'claude-opus-5-5[1m]', '--cwd', cwd]);
  assert.equal(ok.code, 0, ok.err);
  await fs.rm(projects, { recursive: true, force: true });
  const bad = await tab(['--title', 't', '--brief', brief, '--model', 'claude-opus-5', '--cwd', cwd]);
  assert.equal(bad.code, 3);
});

// Claude Code 2.1.309 writes api-request rows before the first assistant turn,
// and their tool list names the advisor's model (measured 2026-10-23): a haiku
// tab was closed as "on claude-opus-5-5". Only an assistant row's model counts.
test('a model named in an api-request row is not the session\'s model', async () => {
  const rows = [
    { type: 'user', cwd, message: { role: 'user', content: 'Read the brief' } },
    { type: 'api-request-blob', tools: [{ type: 'advisor_20260301', name: 'advisor', model: 'claude-opus-5-5' }] },
    { type: 'api-request', params: { model: 'claude-haiku-5-5' } },
    { type: 'assistant', cwd, message: { model: 'claude-haiku-5-5', content: [] } },
  ];
  await fs.writeFile(path.join(stateDir, 'session.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const r = await tab(['--title', 't', '--brief', brief, '--model', 'haiku', '--cwd', cwd]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /on claude-haiku-5-5/);
});

test('a session on another model closes the window and exits 3', async () => {
  await session('claude-sonnet-5-5');
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.match(r.err, /is on model claude-sonnet-5-5 but was launched as opus/);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
  assert.equal(await stateRows(), '');
});

test('--rc passes --remote-control and needs the bridge-session row', async () => {
  await session('claude-opus-5-5', { bridge: true });
  const r = await tab(full('--rc', 'xj 1567'));
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /^--remote-control\nxj 1567$/m);
  assert.match(r.err, /Remote Control "xj 1567"/);
});

test('--rc with no name uses the title', async () => {
  await session('claude-opus-5-5', { bridge: true });
  const r = await tab(full('--rc'));
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /^--remote-control\nclaude: test$/m);
});

test('--rc without a bridge-session row is not proven: exit 3, window left open', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full('--rc', 'x'));
  assert.equal(r.code, 3);
  assert.match(r.err, /not proven within 90 s .*bridge=0/);
  assert.equal(await exists('closed'), false);
});

test('a transcript that was there before the launch is not taken as proof', async () => {
  await fs.mkdir(tdir, { recursive: true });
  await session('claude-opus-5-5');
  await fs.copyFile(path.join(stateDir, 'session.jsonl'), path.join(tdir, 'old.jsonl'));
  await fs.rm(path.join(stateDir, 'session.jsonl'));
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.match(r.err, /session=none/);
});

test('a window that dies at launch exits 3 and writes no state row', async () => {
  await fs.writeFile(path.join(stateDir, 'gone'), '');
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.match(r.err, /exited immediately after launch/);
  assert.equal(await exists('opencode-tab-launched.' + os.userInfo().uid), false);
});

test('--brief is required for a package tab', async () => {
  const r = await tab(['--title', 't', '--model', 'opus', '--cwd', cwd]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--brief is required/);
  assert.equal(await exists('launch-args'), false);
});

const holdSlot = () =>
  fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${OTHER_WID} ${other.pid} @other-seat opencode: other\n`);

test('a package tab is refused while another seat holds the slot', async () => {
  await holdSlot();
  await session('claude-opus-5-5');
  const r = await tab(full());
  assert.equal(r.code, 1);
  assert.match(r.err, /holds the package-tab slot/);
  assert.equal(await exists('launch-args'), false);
});

const seat = (...extra) => ['--seat', '--title', 'claude: fedora', '--model', 'opus', '--cwd', cwd, ...extra];

test('--seat needs no brief: it sends the fixed greeting and proves the start', async () => {
  await session('claude-opus-5-5', { bridge: true });
  const r = await tab(seat('--rc', 'fedora'));
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^--remote-control\nfedora$/m);
  assert.match(args, /opened as an overseer seat/);
  assert.doesNotMatch(args, /^Read .* and carry it out/m);
  assert.match(r.err, /Remote Control "fedora"/);
  assert.match(r.out, new RegExp(`^CLOSE_WITH=kitty @ close-window --match id:${WID}$`, 'm'));
});

test('--seat writes no state row, so the seat never holds the package-tab slot', async () => {
  await session('claude-opus-5-5');
  const r = await tab(seat('--brief', brief));
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), new RegExp(`^Read ${brief} and carry it out`, 'm'));
  assert.equal(await exists('opencode-tab-launched.' + os.userInfo().uid), false);
});

test('--seat launches while another seat holds the package-tab slot', async () => {
  await holdSlot();
  await session('claude-opus-5-5');
  const r = await tab(seat());
  assert.equal(r.code, 0, r.err);
  assert.equal(await stateRows(), `${OTHER_WID} ${other.pid} @other-seat opencode: other\n`);
});

// The synthetic auth rejection Claude Code writes when the subscription or
// organization behind the login is not allowed (#5500): an assistant row on
// "<synthetic>" carrying the oauth error, and no real turn after it.
const authRejectRows = (extra = []) => [
  { type: 'user', cwd, message: { role: 'user', content: 'Read the brief' } },
  {
    type: 'assistant',
    cwd,
    error: 'oauth_org_not_allowed',
    apiErrorCode: 'oauth_not_allowed_for_organization',
    message: {
      model: '<synthetic>',
      content: [{ type: 'text', text: "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due" }],
    },
  },
  ...extra,
];
const writeSessionRows = (rows) =>
  fs.writeFile(path.join(stateDir, 'session.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

test('a first turn rejected oauth_org_not_allowed is NAMED at the 90 s timeout: exit 3, window left open, row retained, CLOSE_WITH printed', async () => {
  await writeSessionRows(authRejectRows());
  const r = await tab(full());
  assert.equal(r.code, 3);
  assert.match(r.err, /oauth_org_not_allowed/);
  assert.match(r.err, /new-session\.jsonl/);
  assert.match(r.out, /^SESSION=.*new-session\.jsonl$/m);
  assert.match(r.out, new RegExp(`^CLOSE_WITH=.*--close ${WID}$`, 'm'));
  assert.equal(await exists('closed'), false, 'the window is left open showing the error');
  assert.match(await stateRows(), new RegExp(`^${WID} `, 'm'), 'the ledger row is retained for --close');
});

test('--seat form unproven at the timeout prints CLOSE_WITH=kitty @ close-window, so the seat window is launcher-closable', async () => {
  await writeSessionRows(authRejectRows());
  const r = await tab(seat());
  assert.equal(r.code, 3);
  assert.match(r.err, /oauth_org_not_allowed/);
  assert.match(r.out, new RegExp(`^CLOSE_WITH=kitty @ close-window --match id:${WID}$`, 'm'));
  assert.equal(await exists('closed'), false, 'the window is left open');
});

test('a process that dies after an oauth_org_not_allowed first turn exits 3 NAMING it, not the generic exited message', async () => {
  // The pid-death shape (#5500 cold boot): the window is gone with its pid, so
  // the named failure plus the transcript path is the deliverable.
  await writeSessionRows(authRejectRows());
  const victim = spawn('/usr/bin/sleep', ['600'], { stdio: 'ignore' });
  try {
    await fs.writeFile(path.join(stateDir, 'ls.json'), `[{"tabs":[{"windows":[{"id":${WID},"pid":${victim.pid}},{"id":${OTHER_WID},"pid":${other.pid}}]}]}]`);
    await fs.writeFile(path.join(stateDir, 'on-sleep'), `#!/usr/bin/env bash\nkill ${victim.pid} 2>/dev/null; exit 0\n`, { mode: 0o755 });
    const r = await tab(full());
    assert.equal(r.code, 3, r.err);
    assert.match(r.err, /oauth_org_not_allowed/);
    assert.match(r.err, /new-session\.jsonl/);
    assert.doesNotMatch(r.err, /by hand to see why/);
  } finally {
    victim.kill();
  }
});

test('a synthetic oauth row followed by a real turn on the asked model still proves', async () => {
  // The naming must only fire on failure paths: a rejection-shaped notice
  // before a successful turn proves normally.
  await writeSessionRows(authRejectRows([{ type: 'assistant', cwd, message: { model: 'claude-opus-5-5', content: [] } }]));
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
});

// --resume: the transcript is there before the launch, so the proof reads only
// rows written after it; liveness is the registry's pid plus procStart.
const SID = '0b5e1c2a-7d4f-4e9a-9c3b-1f2e3d4c5b6a';
const sessionsDir = () => path.join(stateDir, 'sessions');
const procStart = async (pid) => {
  const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
};
// The old transcript, ending on an assistant turn on `model`.
const oldTranscript = (model = 'claude-opus-5-5') =>
  fs.mkdir(tdir, { recursive: true }).then(() =>
    fs.writeFile(
      path.join(tdir, `${SID}.jsonl`),
      [
        { type: 'user', cwd, sessionId: SID, message: { role: 'user', content: 'old' } },
        { type: 'assistant', cwd, sessionId: SID, message: { model, content: [] } },
      ].map((r) => JSON.stringify(r)).join('\n') + '\n',
    ),
  );
// A registry row for SID: a live pid (the `other` sleep) with its real or a
// wrong procStart, optionally holding a bridge id.
const registryRow = async ({ start, bridge } = {}) => ({
  pid: other.pid,
  sessionId: SID,
  cwd,
  procStart: start ?? (await procStart(other.pid)),
  kind: 'interactive',
  ...(bridge ? { bridgeSessionId: 'session_01Test' } : {}),
});
const writeRegistry = async (row) => {
  await fs.mkdir(sessionsDir(), { recursive: true });
  await fs.writeFile(path.join(sessionsDir(), `${row.pid}.json`), JSON.stringify(row));
};
// What the resumed process writes after the launch: rows appended to the same
// transcript, and (with `registry`) its own registry record.
const onLaunch = async ({ model, registry } = {}) => {
  const lines = ['#!/usr/bin/env bash'];
  if (model) {
    const row = JSON.stringify({ type: 'assistant', cwd, sessionId: SID, message: { model, content: [] } });
    lines.push(`printf '%s\\n' ${JSON.stringify(row)} >> ${JSON.stringify(path.join(tdir, `${SID}.jsonl`))}`);
  }
  if (registry) {
    const f = path.join(sessionsDir(), `${registry.pid}.json`);
    lines.push(`mkdir -p ${JSON.stringify(sessionsDir())}`, `printf '%s' ${JSON.stringify(JSON.stringify(registry))} > ${JSON.stringify(f)}`);
  }
  await fs.writeFile(path.join(stateDir, 'on-launch'), lines.join('\n') + '\n', { mode: 0o755 });
};
const resume = (...extra) => ['--resume', SID, '--title', 'claude: resumed', '--model', 'opus', ...extra];

test('--resume of an id with no transcript is refused before launch', async () => {
  const r = await tab(resume());
  assert.equal(r.code, 1);
  assert.match(r.err, /no transcript for session/);
  assert.equal(await exists('launch-args'), false);
});

test('--resume refuses an id that is not a session id', async () => {
  const r = await tab(['--resume', '../x', '--title', 't', '--model', 'opus']);
  assert.equal(r.code, 1);
  assert.match(r.err, /--resume takes a session id/);
});

test('--resume refuses a session that is live in another process', async () => {
  await oldTranscript();
  await writeRegistry(await registryRow());
  const r = await tab(resume());
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`is live in pid ${other.pid}`));
  assert.equal(await exists('launch-args'), false);
});

test('--resume takes the cwd from the transcript and launches claude --resume with the greeting', async () => {
  await oldTranscript();
  // A recycled pid: same pid, another start time, so the session is not live.
  await writeRegistry(await registryRow({ start: '1' }));
  await onLaunch({ model: 'claude-opus-5-5' });
  const r = await tab(resume());
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, new RegExp(`^SESSION=${tdir}/${SID}\\.jsonl$`, 'm'));
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, new RegExp(`^--cwd\n${cwd}$`, 'm'));
  assert.match(args, new RegExp(`^--resume\n${SID}$`, 'm'));
  assert.match(args, /resumed by claude-tab.sh --resume/);
  // A resumed session is a seat: no state row, no slot held.
  assert.equal(await exists('opencode-tab-launched.' + os.userInfo().uid), false);
});

test('--resume with a --cwd that is not the session\'s is refused', async () => {
  await oldTranscript();
  const r = await tab(resume('--cwd', path.dirname(cwd)));
  assert.equal(r.code, 1);
  assert.match(r.err, /ran in .* not in/);
});

test('--resume ignores the rows that were there before the launch', async () => {
  await oldTranscript();
  const r = await tab(resume());
  assert.equal(r.code, 3);
  assert.match(r.err, /not proven within 90 s .*model=none/);
});

test('--resume that comes back on another model closes the window and exits 3', async () => {
  await oldTranscript();
  await onLaunch({ model: 'claude-sonnet-5-5' });
  const r = await tab(resume());
  assert.equal(r.code, 3);
  assert.match(r.err, /is on model claude-sonnet-5-5 but was launched as opus/);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`));
});

test('--resume --rc is proven by the live registry record holding a bridge id', async () => {
  await oldTranscript();
  await onLaunch({ model: 'claude-opus-5-5', registry: await registryRow({ bridge: true }) });
  const r = await tab(resume('--rc', 'fedora'));
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /^--remote-control\nfedora$/m);
  assert.match(r.err, /Remote Control "fedora"/);
});

test('--resume --rc without a bridge id in the registry is not proven', async () => {
  await oldTranscript();
  await onLaunch({ model: 'claude-opus-5-5', registry: await registryRow() });
  const r = await tab(resume('--rc', 'fedora'));
  assert.equal(r.code, 3);
  assert.match(r.err, /bridge=0/);
});

test('--resume with --brief sends the brief instead of the greeting', async () => {
  await oldTranscript();
  await onLaunch({ model: 'claude-opus-5-5' });
  const r = await tab(resume('--brief', brief));
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), new RegExp(`^Read ${brief} and carry it out`, 'm'));
});

test('the session is named after the tab title, so the window title is not the first prompt', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /^--name\nclaude: test$/m);
});

test('--role puts AGENT_SEAT_ROLE in the launched window environment', async () => {
  await session('claude-opus-5-5');
  await firstPrompt();
  const r = await tab(full('--role', 'lead'));
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^--env\nAGENT_SEAT_ROLE=lead$/m);
});

test('the launcher\'s numeric KITTY_WINDOW_ID goes in as AGENT_DISPATCHED_BY, for a package tab and a seat', async () => {
  await session('claude-opus-5-5');
  await firstPrompt();
  let r = await tab(full('--role', 'lead'), { KITTY_WINDOW_ID: '4' });
  assert.equal(r.code, 0, r.err);
  let args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^--env\nAGENT_DISPATCHED_BY=4$/m);
  assert.match(args, /^--env\nAGENT_SEAT_ROLE=lead$/m);
  await fs.rm(path.join(stateDir, 'launch-args'));
  await fs.rm(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), { force: true });
  await fs.rm(tdir, { recursive: true, force: true });
  await session('claude-opus-5-5');
  r = await tab(['--seat', '--title', 'claude: seat', '--model', 'opus', '--cwd', cwd], { KITTY_WINDOW_ID: '4' });
  assert.equal(r.code, 0, r.err);
  args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^AGENT_DISPATCHED_BY=4$/m);
});

test('a store pin in the launcher env goes in with --env, so a seat started through an ambient kitty uses the same store', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full(), { AGENT_SWITCHBOARD_DIR: '/tmp/drill-store', AGENT_SWITCHBOARD_DB: '/tmp/drill-store/state.db' });
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, /^--env\nAGENT_SWITCHBOARD_DIR=\/tmp\/drill-store$/m);
  assert.match(args, /^--env\nAGENT_SWITCHBOARD_DB=\/tmp\/drill-store\/state.db$/m);
});

test('no dir pin in the launcher env: none passed', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /AGENT_SWITCHBOARD_DIR/);
});

test('no AGENT_DISPATCHED_BY when the launcher has no numeric KITTY_WINDOW_ID', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full(), { KITTY_WINDOW_ID: 'x1' });
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8'), /AGENT_DISPATCHED_BY/);
});

test('a role name outside [a-z0-9][a-z0-9-]{0,63} is refused and nothing is launched', async () => {
  const r = await tab(full('--role', 'Lead Seat'));
  assert.equal(r.code, 1);
  assert.match(r.err, /--role must match/);
  assert.equal(await exists('launch-args'), false);
});

// --retire and --reseat: closing the window a takeover displaced.
//
// The displaced seat is OTHER_WID (pid: the `other` sleep). `ls.json` replaces
// the stub's window table so that window can look like a Claude Code tab
// (foreground `claude`, a session record whose status is the test's choice).
const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
const OLD_SESSION = 'old-seat-session';
const NEW_SESSION = 'new-session';
const dbFile = () => path.join(stateDir, 'switchboard.db');
const withStore = async (fn) => {
  const { openStore } = await import('../lib/store.mjs');
  const db = openStore(dbFile());
  try { return await fn(db); } finally { db.close(); }
};
const handoverRows = () => withStore((db) => db.all('SELECT * FROM seat_handovers ORDER BY id'));
// A handover row as agent-send --take-over writes it.
const handover = async (over = {}) => {
  const { recordHandover } = await import('../lib/seat-handover.mjs');
  return withStore((db) => recordHandover(db, {
    role: 'lead', displacedSession: OLD_SESSION, displacedWindow: OTHER_WID, displacedPid: other.pid, takerSession: NEW_SESSION, ...over,
  }));
};
// The window table: the caller's window plus the displaced one running `claude`.
const windows = async ({ status = 'idle', pid = other.pid, sessionId = OLD_SESSION } = {}) => {
  await fs.mkdir(sessionsDir(), { recursive: true });
  if (status) {
    await fs.writeFile(path.join(sessionsDir(), `${pid}.json`), JSON.stringify({
      pid, sessionId, cwd, startedAt: Date.now() - 60_000, statusUpdatedAt: Date.now() - 30_000, status,
    }));
  }
  const fg = JSON.stringify([{ pid, cmdline: ['/usr/bin/claude'] }]);
  await fs.writeFile(path.join(stateDir, 'ls.json'), `[{"tabs":[{"windows":[{"id":${WID},"pid":${process.pid}},{"id":${OTHER_WID},"pid":${pid},"foreground_processes":${fg}}]}]}]`);
};
const retire = (id = OTHER_WID, env = {}) => tab(['--retire', String(id)], { CLAUDE_CODE_SESSION_ID: NEW_SESSION, KITTY_WINDOW_ID: String(WID), ...env });

// What a plain --role seat does in its first prompt: the real UserPromptSubmit script
// (hooks/claude/mailbox-inject.mjs) runs with AGENT_SEAT_ROLE in its environment and claims,
// or refuses, the role in the launcher's store.
const INJECT = fileURLToPath(new URL('../hooks/claude/mailbox-inject.mjs', import.meta.url));
const firstPrompt = async ({ role = 'lead', session: sid = NEW_SESSION } = {}) => {
  const lines = [
    '#!/usr/bin/env bash',
    `export AGENT_SEAT_ROLE=${JSON.stringify(role)} KITTY_WINDOW_ID=${WID} AGENT_SWITCHBOARD_DB=${JSON.stringify(dbFile())}`,
    `printf '%s' ${JSON.stringify(JSON.stringify({ cwd, session_id: sid }))} | node ${JSON.stringify(INJECT)} >/dev/null 2>&1`,
  ];
  await fs.writeFile(path.join(stateDir, 'on-launch'), lines.join('\n') + '\n', { mode: 0o755 });
};

test('--help documents --retire, --reseat and the retire exit codes', async () => {
  const r = await tab(['--help']);
  assert.match(r.out, /--retire <window-id>/);
  assert.match(r.out, /--reseat <window-id>/);
  for (const code of ['20', '21', '22', '23']) assert.match(r.out, new RegExp(`^#?\\s*${code}  `, 'm'));
});

test('--retire closes a displaced idle seat, marks the row retired and releases its claims', async () => {
  await windows();
  const claims = path.join(stateDir, 'claim-calls');
  await fs.writeFile(path.join(stateDir, 'fake-claim.mjs'), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(claims)}, process.argv.slice(2).join(' ') + '\\n');\n`);
  await handover();
  const r = await retire(OTHER_WID, { SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'fake-claim.mjs') });
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${OTHER_WID}`));
  assert.match(await fs.readFile(claims, 'utf8'), new RegExp(`--release-owner kitty:${OTHER_WID}`));
  const [row] = await handoverRows();
  assert.ok(Number(row.retired_at) > 0, 'retired_at is set');
  // A second retire has nothing left to retire.
  await fs.rm(path.join(stateDir, 'closed'));
  const again = await retire();
  assert.equal(again.code, 20, again.err);
  assert.equal(await exists('closed'), false);
});

test('--retire with no handover row refuses with exit 20 and closes nothing', async () => {
  await windows();
  const r = await retire();
  assert.equal(r.code, 20);
  assert.match(r.err, /no handover/);
  assert.equal(await exists('closed'), false);
});

test('--retire refuses when the handover names a different taker', async () => {
  await windows();
  await handover({ takerSession: 'someone-else' });
  const r = await retire();
  assert.equal(r.code, 20);
  assert.match(r.err, /different session/);
  assert.equal(await exists('closed'), false);
});

test('--retire refuses a window whose pid is not the one recorded (id reuse) with exit 21', async () => {
  await windows();
  await handover({ displacedPid: process.pid });
  const r = await retire();
  assert.equal(r.code, 21);
  assert.match(r.err, /id reused|recycled/i);
  assert.equal(await exists('closed'), false);
  assert.equal((await handoverRows())[0].retired_at, null);
});

test('--retire refuses the caller\'s own window with exit 22, even with a valid row', async () => {
  await windows();
  await handover({ displacedWindow: WID, displacedPid: process.pid });
  const r = await retire(WID);
  assert.equal(r.code, 22);
  assert.match(r.err, /own window/);
  assert.equal(await exists('closed'), false);
});

// Idle for delivery is not idle for closing: the window's background agents die with it.
test('--retire refuses a seat at its prompt while its background agents still run, with exit 23', async () => {
  await handover();
  await windows({ status: 'busy' });
  await fs.writeFile(path.join(stateDir, 'screen'), BG.BACKGROUND_AT_PROMPT);
  const r = await retire();
  assert.equal(r.code, 23, r.err);
  assert.match(r.err, /background agents or tasks/);
  assert.equal(await exists('closed'), false);
  assert.equal((await handoverRows())[0].retired_at, null);
});

test('--list names why a seat with live background work reads idle', async () => {
  await handover();
  await windows({ status: 'busy' });
  await fs.writeFile(path.join(stateDir, 'screen'), BG.BACKGROUND_AT_PROMPT);
  await fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${OTHER_WID} ${other.pid} @other-seat claude: background seat\n`);
  const r = await tab(['--list']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /state=idle [^\n]*reason=claude-background/);
});

for (const [name, screen] of [
  ['compacting', BG.COMPACTING_CLIPPED],
  ['holding a draft', BG.ONLY_DRAFT['a draft']],
]) {
  test(`--retire refuses a seat ${name} over background agents, with exit 23`, async () => {
    await handover();
    await windows({ status: 'busy' });
    await fs.writeFile(path.join(stateDir, 'screen'), screen);
    const r = await retire();
    assert.equal(r.code, 23, r.err);
    assert.equal(await exists('closed'), false);
  });
  test(`--close --after-loka refuses a seat ${name} over background agents, with exit 23`, async () => {
    await windows({ status: 'busy' });
    await fs.writeFile(path.join(stateDir, 'screen'), screen);
    await seatTranscript();
    await lokaDone();
    const r = await closeFinished();
    assert.equal(r.code, 23, r.err);
    assert.equal(await exists('closed'), false);
  });
}

test('--retire refuses a busy seat with exit 23, and a seat whose state is unknown', async () => {
  await handover();
  await windows({ status: 'busy' });
  let r = await retire();
  assert.equal(r.code, 23);
  assert.match(r.err, /state=busy/);
  await windows({ status: '' });
  r = await retire();
  assert.equal(r.code, 23);
  assert.equal(await exists('closed'), false);
  assert.equal((await handoverRows())[0].retired_at, null);
});

test('--retire needs a numeric window id and a calling session', async () => {
  await windows();
  await handover();
  let r = await tab(['--retire', 'abc'], { CLAUDE_CODE_SESSION_ID: NEW_SESSION });
  assert.equal(r.code, 1);
  r = await tab(['--retire', String(OTHER_WID)], { CLAUDE_CODE_SESSION_ID: '' });
  assert.equal(r.code, 1);
  assert.match(r.err, /session id/);
  assert.equal(await exists('closed'), false);
});

test('--retire of a displaced window that is already gone marks the row retired and exits 0', async () => {
  await handover({ displacedWindow: 999999 });
  await windows();
  const r = await retire(999999);
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /already gone/);
  assert.equal(await exists('closed'), false);
  assert.ok(Number((await handoverRows())[0].retired_at) > 0);
});

for (const [name, garbage] of [['text', 'not json at all'], ['an object', '{"tabs":[]}'], ['null', 'null']]) {
  test(`--retire refuses a kitty listing that is ${name}, not a JSON array: exit 1, row not retired, claims kept`, async () => {
    await handover({ displacedWindow: 999999 });
    await windows();
    await fs.writeFile(path.join(stateDir, 'ls.json'), garbage);
    const claims = path.join(stateDir, 'claims-unparseable.log');
    await fs.rm(claims, { force: true });
    await fs.writeFile(path.join(stateDir, 'fake-claim-unparseable.mjs'), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(claims)}, process.argv.slice(2).join(' ') + '\\n');\n`);
    const r = await retire(999999, { SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'fake-claim-unparseable.mjs') });
    assert.equal(r.code, 1, r.err);
    assert.doesNotMatch(r.err, /already gone/);
    assert.equal(await exists('closed'), false);
    assert.equal(await exists('claims-unparseable.log'), false, 'no claims released');
    assert.equal((await handoverRows())[0].retired_at, null);
  });
}

test('--reseat needs --role and a numeric window id, and nothing is launched without them', async () => {
  let r = await tab(['--seat', '--title', 't', '--model', 'opus', '--cwd', cwd, '--reseat', String(OTHER_WID)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /--reseat needs --role/);
  r = await tab(['--seat', '--title', 't', '--model', 'opus', '--cwd', cwd, '--role', 'lead', '--reseat', 'x1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /--reseat takes a numeric window id/);
  assert.equal(await exists('launch-args'), false);
});

// What the new seat's first prompt makes it do: claim the role with --take-over, then --retire the old window.
const seatActs = async ({ claim = true, retireIt = true } = {}) => {
  const lines = [
    '#!/usr/bin/env bash',
    `export CLAUDE_CODE_SESSION_ID=${NEW_SESSION} KITTY_WINDOW_ID=${WID}`,
    claim ? `node ${JSON.stringify(SEND)} --claim-role lead --take-over --expect-holder ${OLD_SESSION} >/dev/null 2>&1` : ':',
    retireIt ? `bash ${JSON.stringify(SCRIPT)} --retire ${OTHER_WID} >/dev/null 2>&1` : ':',
  ];
  await fs.writeFile(path.join(stateDir, 'on-launch'), lines.join('\n') + '\n', { mode: 0o755 });
};
const oldHolder = async () => {
  const { recordPresence } = await import('../lib/presence.mjs');
  const { claimRole } = await import('../lib/seat-roles.mjs');
  process.env.AGENT_SWITCHBOARD_DB = dbFile();
  try {
    recordPresence({ sessionId: OLD_SESSION, cwd, windowId: OTHER_WID, mailbox: true });
    await withStore((db) => claimRole(db, { role: 'lead', sessionId: OLD_SESSION, cwd, windowId: OTHER_WID }));
  } finally {
    delete process.env.AGENT_SWITCHBOARD_DB;
  }
};
const reseatArgs = () => ['--seat', '--title', 'claude: new lead', '--model', 'opus', '--cwd', cwd, '--role', 'lead', '--reseat', String(OTHER_WID)];
// The transcript file name is the new seat's session id.
const newSeatTranscript = async () => {
  await session('claude-opus-5-5');
  await fs.mkdir(tdir, { recursive: true });
};

test('--reseat end to end: the prompt claims then retires, the launcher verifies both', async () => {
  await windows();
  await oldHolder();
  await newSeatTranscript();
  await seatActs();
  const r = await tab(reseatArgs());
  assert.equal(r.code, 0, r.err);
  const args = await fs.readFile(path.join(stateDir, 'launch-args'), 'utf8');
  assert.match(args, new RegExp(`--claim-role lead --take-over --expect-holder ${OLD_SESSION}`));
  assert.match(args, new RegExp(`--retire ${OTHER_WID}`));
  assert.ok(
    args.includes(path.join(stateDir, 'skills', 'fleet', 'references', 'reseat-one-seat.md')),
    'the reseat brief names the operator seat-reseat rules, under the config root',
  );
  assert.doesNotMatch(args, /AGENT_SEAT_ROLE/, 'the explicit takeover replaces the env claim');
  assert.match(r.err, /reseat verified: role lead claimed, window \d+ retired/);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${OTHER_WID}`));
  const [row] = await handoverRows();
  assert.equal(row.taker_session, NEW_SESSION);
});

// A plain --role launch is proven only when the store shows the session holding the role.
test('--role: the seat claims the role in its first prompt, the launcher reads it from the store and exits 0', async () => {
  await session('claude-opus-5-5');
  await firstPrompt();
  const r = await tab(full('--role', 'lead'));
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /role lead claimed by session new-session/);
  assert.equal(await exists('closed'), false, 'a seat that holds its role keeps its window');
  const held = await withStore((db) => db.get('SELECT session_id FROM seat_roles WHERE role = ?', 'lead'));
  assert.equal(held.session_id, NEW_SESSION);
});

test('--role: a live seat holds the role, so the launch fails with the holder named and the window is closed', async () => {
  await windows();
  await oldHolder();
  await session('claude-opus-5-5');
  await firstPrompt();
  const r = await tab(full('--role', 'lead'));
  assert.equal(r.code, 4, r.err);
  assert.match(r.err, new RegExp(`did not get role lead: role lead is held by live window ${OTHER_WID} \\(session ${OLD_SESSION}\\)`));
  assert.match(r.err, /window was closed/);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${WID}`), 'no session is left running behind the refused launch');
  const held = await withStore((db) => db.get('SELECT session_id FROM seat_roles WHERE role = ?', 'lead'));
  assert.equal(held.session_id, OLD_SESSION, 'the live holder keeps its role');
});

test('--role: a role store that stays unreadable is the unproven exit 3 with the read error named, and the window stays open', async () => {
  await session('claude-opus-5-5');
  await fs.writeFile(dbFile(), 'this is not a database, so no claim can be read from it\n'.repeat(200));
  const r = await tab(full('--role', 'lead'), { AGENT_ROLE_CLAIM_TRIES: '3' });
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /role lead not proven: the role store could not be read \(.+\)/);
  assert.match(r.err, new RegExp(`Window ${WID} is left open`));
  assert.equal(await exists('closed'), false, 'a seat that may hold its role is never closed on a read error');
});

// One failed read (a busy store) must not kill a seat that holds its role: the read is retried.
test('--role: one failed store read is retried, and the claim that landed in the meantime proves the launch', async () => {
  await session('claude-opus-5-5');
  await fs.writeFile(dbFile(), 'this is not a database, so no claim can be read from it\n'.repeat(200));
  // The store heals between the first read and the second: a launcher sleep is the tick the
  // test uses (sleep is a no-op in the harness). The wait loop sleeps once before the read.
  const heal = path.join(stateDir, 'heal-store.mjs');
  await fs.writeFile(heal, [
    "import fs from 'node:fs';",
    "import { claimRole } from " + JSON.stringify(new URL('../lib/seat-roles.mjs', import.meta.url).href) + ';',
    "import { openStore } from " + JSON.stringify(new URL('../lib/store.mjs', import.meta.url).href) + ';',
    `const f = ${JSON.stringify(dbFile())};`,
    "for (const x of [f, f + '-wal', f + '-shm']) fs.rmSync(x, { force: true });",
    'const db = openStore(f);',
    `claimRole(db, { role: 'lead', sessionId: ${JSON.stringify(NEW_SESSION)}, cwd: ${JSON.stringify(cwd)}, windowId: ${WID} });`,
    'db.close();',
    '',
  ].join('\n'));
  const counter = path.join(stateDir, 'sleep-count');
  await fs.rm(counter, { force: true });
  await fs.writeFile(path.join(stateDir, 'on-sleep'), [
    '#!/usr/bin/env bash',
    `n=$(cat ${JSON.stringify(counter)} 2>/dev/null || echo 0); n=$((n + 1)); echo $n > ${JSON.stringify(counter)}`,
    `[ "$n" = 2 ] && node ${JSON.stringify(heal)}`,
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  const r = await tab(full('--role', 'lead'), { AGENT_ROLE_CLAIM_TRIES: '4' });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /role lead claimed by session new-session/);
  assert.equal(await exists('closed'), false);
});

test('--role: a refused launch whose window did not actually close is the unproven exit 3 naming the window, not "nothing is running"', async () => {
  await windows();
  await oldHolder();
  await session('claude-opus-5-5');
  await firstPrompt();
  await fs.writeFile(path.join(stateDir, 'close-noop'), '');
  const r = await tab(full('--role', 'lead'));
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, new RegExp(`window ${WID} is still open`));
  assert.doesNotMatch(r.err, /nothing is running/);
  assert.match(r.err, /role lead is held by live window/);
});

test('--role on a --resume: a refused claim never closes the resumed seat; exit 3 with the window open and the reason named', async () => {
  await windows();
  await oldHolder();
  await oldTranscript();
  await writeRegistry(await registryRow({ start: '1' }));
  const row = JSON.stringify({ type: 'assistant', cwd, sessionId: SID, message: { model: 'claude-opus-5-5', content: [] } });
  await fs.writeFile(path.join(stateDir, 'on-launch'), [
    '#!/usr/bin/env bash',
    `printf '%s\n' ${JSON.stringify(row)} >> ${JSON.stringify(path.join(tdir, `${SID}.jsonl`))}`,
    `export AGENT_SEAT_ROLE=lead KITTY_WINDOW_ID=${WID} AGENT_SWITCHBOARD_DB=${JSON.stringify(dbFile())}`,
    `printf '%s' ${JSON.stringify(JSON.stringify({ cwd, session_id: SID }))} | node ${JSON.stringify(INJECT)} >/dev/null 2>&1`,
    '',
  ].join('\n'), { mode: 0o755 });
  const r = await tab(resume('--role', 'lead'));
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /role lead is held by live window/);
  assert.match(r.err, new RegExp(`Window ${WID} is left open`));
  assert.equal(await exists('closed'), false, 'a resumed seat is never closed by a refused claim');
});

test('--role: stderr noise from the claim reader does not hide a claim that landed', async () => {
  await session('claude-opus-5-5');
  await firstPrompt();
  const noise = path.join(stateDir, 'stderr-noise.cjs');
  await fs.writeFile(noise, "process.stderr.write('(node:1) ExperimentalWarning: a warning the reader printed on stderr\\n');\n");
  const r = await tab(full('--role', 'lead'), { NODE_OPTIONS: `--require=${noise}` });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /role lead claimed by session new-session/);
});

test('--role: AGENT_ROLE_CLAIM_TRIES must be a positive integer; 0 is not "do not wait"', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full('--role', 'lead'), { AGENT_ROLE_CLAIM_TRIES: '0' });
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /recorded no refusal in 30 s/, 'the default wait applies');
});

test('--role: a claim that recorded nothing is the unproven exit 3, and the window is left open to look at', async () => {
  await session('claude-opus-5-5');
  const r = await tab(full('--role', 'lead'), { AGENT_ROLE_CLAIM_TRIES: '3' });
  assert.equal(r.code, 3, r.err);
  assert.match(r.err, /role lead not proven: session new-session has not claimed role lead and recorded no refusal/);
  assert.match(r.err, new RegExp(`Window ${WID} is left open`));
  assert.equal(await exists('closed'), false);
});

test('--role: a refusal the seat recorded for another role is not read as this launch\'s answer', async () => {
  await session('claude-opus-5-5');
  await withStore((db) => db.run('INSERT INTO seat_claim_refusals (session_id, role, ts, detail) VALUES (?, ?, ?, ?)', NEW_SESSION, 'other-role', Date.now(), 'role other-role is held by live window ' + OTHER_WID + ' (session x)'));
  const r = await tab(full('--role', 'lead'), { AGENT_ROLE_CLAIM_TRIES: '2' });
  assert.equal(r.code, 3, r.err);
});

test('seat-handover claim reports the claim, the holder and the refusal the session recorded', async () => {
  const { claimRole, markClaimRefusal } = await import('../lib/seat-roles.mjs');
  const ask = async (role, sid) => JSON.parse((await run('node', [path.join(path.dirname(SCRIPT), 'seat-handover.mjs'), 'claim', role, sid], { env: tabEnv() })).stdout);
  assert.deepEqual(await ask('lead', NEW_SESSION), { claimed: false, holder: null, refusal: null }, 'no store yet is nothing recorded');
  await withStore((db) => {
    claimRole(db, { role: 'lead', sessionId: OLD_SESSION, windowId: OTHER_WID });
    markClaimRefusal(db, NEW_SESSION, { role: 'lead', detail: 'role lead is held by live window ' + OTHER_WID + ' (session old-seat-session)' });
  });
  assert.deepEqual(await ask('lead', NEW_SESSION), { claimed: false, holder: { session: OLD_SESSION, window: String(OTHER_WID) }, refusal: 'role lead is held by live window ' + OTHER_WID + ' (session old-seat-session)' });
  assert.equal((await ask('lead', OLD_SESSION)).claimed, true);
});

test('--reseat refuses before launching when the reseat rules file is missing', async () => {
  await windows();
  await oldHolder();
  const rules = path.join(stateDir, 'skills', 'fleet', 'references', 'reseat-one-seat.md');
  const saved = await fs.readFile(rules, 'utf8');
  await fs.rm(rules);
  await fs.rm(path.join(stateDir, 'launch-args'), { force: true });
  try {
    const r = await tab(reseatArgs());
    assert.equal(r.code, 2, r.err);
    assert.ok(r.err.includes(rules), `the refusal names the missing file: ${r.err}`);
    await assert.rejects(fs.access(path.join(stateDir, 'launch-args')), 'no window was launched');
  } finally {
    await fs.writeFile(rules, saved);
  }
});

test('--reseat exits 3 when the new seat never claims the role', async () => {
  await windows();
  await oldHolder();
  await newSeatTranscript();
  await seatActs({ claim: false, retireIt: false });
  const r = await tab(reseatArgs());
  assert.equal(r.code, 3);
  assert.match(r.err, /reseat not proven.*not claimed/);
  assert.equal(await exists('closed'), false);
});

test('--reseat exits 3 when the role is claimed but the old window is not retired', async () => {
  await windows({ status: 'busy' });
  await oldHolder();
  await newSeatTranscript();
  await seatActs();
  const r = await tab(reseatArgs());
  assert.equal(r.code, 3);
  assert.match(r.err, /reseat not proven.*not retired/);
  assert.equal(await exists('closed'), false);
});

test('--retire refuses a handover row with no recorded pid (exit 21): a missing pid must not skip the id-reuse guard', async () => {
  await windows();
  await handover({ displacedPid: null });
  const r = await retire();
  assert.equal(r.code, 21);
  assert.match(r.err, /no pid/);
  assert.equal(await exists('closed'), false);
  assert.equal((await handoverRows())[0].retired_at, null);
});

test('--retire refuses a window whose session is not the displaced one, even with the right pid (exit 21)', async () => {
  await windows({ sessionId: 'a-stranger' });
  await handover();
  const r = await retire();
  assert.equal(r.code, 21);
  assert.match(r.err, /a-stranger/);
  assert.equal(await exists('closed'), false);
});

test('--retire when kitty ls fails after the first check refuses, and does not read it as "window gone"', async () => {
  await windows();
  await handover();
  await fs.writeFile(path.join(stateDir, 'ls-fail-after'), '1');
  const claims = path.join(stateDir, 'claim-calls-ls');
  await fs.writeFile(path.join(stateDir, 'fake-claim-ls.mjs'), `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(claims)}, 'x\\n');\n`);
  const r = await retire(OTHER_WID, { SWITCHBOARD_TASK_CLAIM: path.join(stateDir, 'fake-claim-ls.mjs') });
  assert.equal(r.code, 2, `no answer from kitty is exit 2, as an open breaker is: ${r.err}`);
  assert.equal(await exists('claim-calls-ls'), false, 'the live seat\'s claims are not released');
  assert.equal((await handoverRows())[0].retired_at, null);
  assert.equal(await exists('closed'), false);
});

test('--reseat refuses before launch when the role is not held by the seat in the named window', async () => {
  await windows();
  await oldHolder();
  await newSeatTranscript();
  const wrong = reseatArgs().slice(0, -1).concat([String(WID)]);
  const r = await tab(wrong);
  assert.equal(r.code, 1);
  assert.match(r.err, /is held by window/);
  assert.equal(await exists('launch-args'), false);
  // And a role nobody holds.
  const none = reseatArgs().map((a) => (a === 'lead' ? 'nobody-holds-this' : a));
  const r2 = await tab(none);
  assert.equal(r2.code, 1);
  assert.match(r2.err, /nobody holds/);
  assert.equal(await exists('launch-args'), false);
});

test('seat-handover verify counts only the handover for the asked role', async () => {
  const { claimRole } = await import('../lib/seat-roles.mjs');
  await withStore((db) => claimRole(db, { role: 'lead', sessionId: NEW_SESSION, cwd, windowId: WID }));
  await handover({ role: 'other-role' });
  await withStore((db) => db.run('UPDATE seat_handovers SET retired_at = 5'));
  const HANDOVER = fileURLToPath(new URL('../bin/seat-handover.mjs', import.meta.url));
  const out = await run('node', [HANDOVER, 'verify', 'lead', String(OTHER_WID), NEW_SESSION], { env: isolatedEnv({ AGENT_SWITCHBOARD_DB: dbFile() }) });
  assert.deepEqual(JSON.parse(out.stdout), { claimed: true, retired: false });
});

// --close <id> --after-loka: closing a finished seat this launcher never started.
//
// The proof is the seat's own end-of-work marker: a message row whose sender
// key ends in the session id of the window's claude process and whose whole text
// is "LOKA-DONE <session-id>", written after that session started, with no role
// held, no mail or prompt after it, and an idle session.
const ledgerFile = () => path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid);
const lokaDone = (over = {}) => withStore((db) => {
  const row = {
    id: `m-${Math.random()}`, ts: new Date(Date.now() - 10_000).toISOString(), from: `-x__${OLD_SESSION}`,
    to: 'role:lead', priority: 'now', text: `LOKA-DONE ${OLD_SESSION}`, ...over,
  };
  db.run('INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)', 'role-lead', 'message', row.id, row.ts, JSON.stringify(row));
});
const closeFinished = (id = OTHER_WID, env = {}, extra = []) => tab(['--close', String(id), '--after-loka', ...extra], { KITTY_WINDOW_ID: String(WID), CLAUDE_PROJECTS_DIR: projects, ...env });
// The seat's own transcript: one prompt 30 s ago, and (with `after`) another 5 s
// ago, which is after the default marker 10 s ago.
const seatTranscript = async ({ after = false } = {}) => {
  const row = (agoMs, content) => JSON.stringify({ type: 'user', timestamp: new Date(Date.now() - agoMs).toISOString(), message: { role: 'user', content } });
  const rows = [row(30_000, 'start the close-out'), JSON.stringify({ type: 'assistant', timestamp: new Date(Date.now() - 9_000).toISOString(), message: { content: [] } }), row(8_000, [{ type: 'tool_result', content: 'sent' }])];
  if (after) rows.push(row(5_000, 'one more thing'));
  await fs.mkdir(tdir, { recursive: true });
  await fs.writeFile(path.join(tdir, `${OLD_SESSION}.jsonl`), rows.join('\n') + '\n');
};
// A ready seat: window, marker, transcript.
const finishedSeat = async (over = {}) => { await windows(); await seatTranscript(); await lokaDone(over); };

test('--help documents --after-loka', async () => {
  const r = await tab(['--help']);
  assert.match(r.out, /--close <window-id> \[--after-loka\]/);
});

test('--close --after-loka closes an idle seat this script did not launch once its LOKA-DONE marker is recorded', async () => {
  await finishedSeat();
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${OTHER_WID}`));
});

test('--close --after-loka refuses a busy seat with exit 23 even with a marker on record', async () => {
  await windows({ status: 'busy' });
  await seatTranscript();
  await lokaDone();
  const r = await closeFinished();
  assert.equal(r.code, 23);
  assert.match(r.err, /not idle/);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka refuses a seat at its prompt while its background agents still run, with exit 23', async () => {
  await windows({ status: 'busy' });
  await fs.writeFile(path.join(stateDir, 'screen'), BG.BACKGROUND_AT_PROMPT);
  await seatTranscript();
  await lokaDone();
  const r = await closeFinished();
  assert.equal(r.code, 23, r.err);
  assert.match(r.err, /background agents or tasks/);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka refuses a seat with no marker on record, naming what is missing (exit 24)', async () => {
  await windows();
  await seatTranscript();
  let r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /no LOKA-DONE marker/);
  assert.equal(await exists('closed'), false);
  // A marker from another session, or one older than this session, is not proof.
  await lokaDone({ from: '-x__someone-else' });
  await lokaDone({ ts: new Date(Date.now() - 3_600_000).toISOString() });
  r = await closeFinished();
  assert.equal(r.code, 24);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka: free text saying "loka done" is not proof, the overseer broadcast included', async () => {
  await windows();
  await seatTranscript();
  for (const text of [
    'loka done',
    'Wind-down: run /loka, then send "loka done" to me.',
    'not loka done yet',
    `LOKA-DONE ${OLD_SESSION} and more`,
    `please send LOKA-DONE ${OLD_SESSION}`,
    'LOKA-DONE some-other-session',
  ]) await lokaDone({ text });
  const r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka refuses a seat that claimed a role after its marker, however finished it looks', async () => {
  const { claimRole } = await import('../lib/seat-roles.mjs');
  await finishedSeat();
  await withStore((db) => claimRole(db, { role: 'overseer', sessionId: OLD_SESSION, cwd, windowId: OTHER_WID }));
  const r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /holds a seat role/);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka releases the role the seat held when it sent its marker', async () => {
  // The marker ends the claims it held (issue #91): a role claimed before it
  // is not a reason to refuse, and the close leaves no finished holder behind.
  const { claimRole, rolesForSession, seatClosed } = await import('../lib/seat-roles.mjs');
  await windows();
  await seatTranscript();
  await withStore((db) => claimRole(db, { role: 'overseer', sessionId: OLD_SESSION, cwd, windowId: OTHER_WID, now: Date.now() - 30_000 }));
  await lokaDone();
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
  const state = await withStore((db) => ({ held: rolesForSession(db, OLD_SESSION), closed: seatClosed(db, OLD_SESSION) }));
  assert.deepEqual(state.held, []);
  assert.ok(state.closed);
});

test('--close --after-loka is not refused by a role-store notice newer than the marker', async () => {
  // A takeover notice is delivered mail, but it is bookkeeping: it does not
  // make the finished seat "working again".
  const { appendMessage, recipientKey } = await import('../lib/agent-mailbox.mjs');
  await finishedSeat();
  // The parent writes through the default store: pin it to the launcher's store
  // for this row, as the other store fixtures in this file do.
  process.env.AGENT_SWITCHBOARD_DB = dbFile();
  try {
    await appendMessage({
      to: recipientKey({ cwd, sessionId: OLD_SESSION }),
      from: 'role:lead',
      priority: 'now',
      roleEvent: true,
      text: 'role lead was taken over by window 7 (session other)',
    });
  } finally {
    delete process.env.AGENT_SWITCHBOARD_DB;
  }
  const r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('--close --after-loka refuses a seat that holds a live resource lease (25), and closes once it is released or expired', async () => {
  const { acquire, release } = await import('../lib/resource-leases.mjs');
  await finishedSeat();
  await withStore((db) => acquire(db, { resource: 'device:s23', sessionId: OLD_SESSION }));
  let r = await closeFinished();
  assert.equal(r.code, 25, r.err);
  assert.match(r.err, /resource lease/);
  assert.equal(await exists('closed'), false);
  // Another session's lease does not block it; an expired one of its own does not either.
  await withStore((db) => release(db, { resource: 'device:s23', sessionId: OLD_SESSION }));
  await withStore((db) => acquire(db, { resource: 'device:other', sessionId: 'someone-else' }));
  await withStore((db) => acquire(db, { resource: 'lane:old', sessionId: OLD_SESSION, ttlMs: 1000, now: Date.now() - 3_600_000 }));
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('--close --after-loka refuses a seat waiting in a resource queue (25)', async () => {
  const { acquire } = await import('../lib/resource-leases.mjs');
  await finishedSeat();
  await withStore((db) => acquire(db, { resource: 'device:s23', sessionId: 'someone-else' }));
  await withStore((db) => acquire(db, { resource: 'device:s23', sessionId: OLD_SESSION }));
  assert.equal((await withStore((db) => db.all('SELECT * FROM resource_queue'))).length, 1, 'the seat is queued');
  const r = await closeFinished();
  assert.equal(r.code, 25, r.err);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka counts a mid-turn steer (a queued_command attachment) after the marker as activity', async () => {
  await finishedSeat();
  const steer = JSON.stringify({ type: 'attachment', timestamp: new Date(Date.now() - 4_000).toISOString(), attachment: { type: 'queued_command', prompt: 'also do this', commandMode: 'prompt' } });
  await fs.appendFile(path.join(tdir, `${OLD_SESSION}.jsonl`), steer + '\n');
  let r = await closeFinished();
  assert.equal(r.code, 24, r.err);
  assert.match(r.err, /prompt in its transcript/);
  assert.equal(await exists('closed'), false);
  // A steer before the marker does not count.
  await seatTranscript();
  const early = JSON.stringify({ type: 'attachment', timestamp: new Date(Date.now() - 20_000).toISOString(), attachment: { type: 'queued_command', prompt: 'earlier' } });
  await fs.appendFile(path.join(tdir, `${OLD_SESSION}.jsonl`), early + '\n');
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('--close --after-loka refuses a seat with mail to or from it after the marker, or a prompt in its transcript after it', async () => {
  await finishedSeat();
  await lokaDone({ id: 'm-later-from', ts: new Date(Date.now() - 2_000).toISOString(), text: 'one more result' });
  let r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /newer than its LOKA-DONE marker/);
  await withStore((db) => db.run('DELETE FROM mailbox_rows WHERE msg_id = ?', 'm-later-from'));
  // Mail TO the session after the marker.
  const to = { id: 'm-later-to', ts: new Date(Date.now() - 2_000).toISOString(), from: '-y__supervisor', text: 'new work' };
  await withStore((db) => db.run('INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)', `-x__${OLD_SESSION}`, 'message', to.id, to.ts, JSON.stringify(to)));
  r = await closeFinished();
  assert.equal(r.code, 24);
  await withStore((db) => db.run('DELETE FROM mailbox_rows WHERE msg_id = ?', 'm-later-to'));
  // A prompt in the transcript after the marker.
  await seatTranscript({ after: true });
  r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /prompt in its transcript/);
  assert.equal(await exists('closed'), false);
  // Back to quiet: closes.
  await seatTranscript();
  r = await closeFinished();
  assert.equal(r.code, 0, r.err);
});

test('--close --after-loka refuses when the transcript cannot be read, and a withdrawn marker does not count', async () => {
  await windows();
  await lokaDone({ id: 'm-marker' });
  let r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /transcript cannot be read/);
  await seatTranscript();
  await withStore((db) => db.run('INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)', 'role-lead', 'withdraw', 'm-marker', new Date().toISOString(), JSON.stringify({ withdraw: 'm-marker' })));
  r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /no LOKA-DONE marker/);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka refuses a session record without startedAt, and an extra argument', async () => {
  await finishedSeat();
  const rec = path.join(sessionsDir(), `${other.pid}.json`);
  const j = JSON.parse(await fs.readFile(rec, 'utf8'));
  delete j.startedAt;
  await fs.writeFile(rec, JSON.stringify(j));
  let r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /no startedAt/);
  await windows();
  r = await closeFinished(OTHER_WID, {}, ['--dry-run']);
  assert.equal(r.code, 1);
  assert.match(r.err, /takes no further argument/);
  assert.equal(await exists('closed'), false);
});

test('--close --after-loka refuses the caller\'s own window (22) and a window with no Claude Code session (24)', async () => {
  await finishedSeat();
  let r = await closeFinished(WID);
  assert.equal(r.code, 22);
  await fs.rm(sessionsDir(), { recursive: true, force: true });
  await windows({ status: null });
  r = await closeFinished();
  assert.equal(r.code, 24);
  assert.match(r.err, /no Claude Code session/);
  assert.equal(await exists('closed'), false);
});

test('plain --close of a window this script did not launch still refuses, and points at --after-loka', async () => {
  await finishedSeat();
  const r = await tab(['--close', String(OTHER_WID)]);
  assert.equal(r.code, 1);
  assert.match(r.err, /was not launched by this script/);
  assert.match(r.err, /--after-loka/);
  assert.equal(await exists('closed'), false);
});

test('plain --close of a launched window is unchanged: closes it and drops its ledger row', async () => {
  await fs.writeFile(ledgerFile(), `${OTHER_WID} ${other.pid} @claude-tab claude: test\n`);
  const r = await tab(['--close', String(OTHER_WID)]);
  assert.equal(r.code, 0, r.err);
  assert.match(await fs.readFile(path.join(stateDir, 'closed'), 'utf8'), new RegExp(`id:${OTHER_WID}`));
  assert.doesNotMatch(await fs.readFile(ledgerFile(), 'utf8'), new RegExp(`^${OTHER_WID} `, 'm'));
});

// Every call the kitty stub took, one argv per line, and the `@ ls` ones.
const kittyCalls = async () => (await fs.readFile(path.join(stateDir, 'kitty-calls'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
const lsCalls = async () => (await kittyCalls()).filter((c) => /^@ (--to \S+ )?ls\b/.test(c));

test('an unproven start asks kitty at most 3 times over the whole 90 s wait', async () => {
  // No transcript ever appears, so the loop runs all 45 passes.
  const r = await tab(full());
  assert.equal(r.code, 3, r.err);
  const n = (await lsCalls()).length;
  assert.ok(n <= 3, `kitty ls was asked ${n} times`);
});

test('a window whose process dies during the wait exits 3 "exited before it was proven started"', async () => {
  // kitty keeps listing the window (its record is stale), but its process is
  // gone: the wait loop's signal-0 check sees it without asking kitty.
  const victim = spawn('/usr/bin/sleep', ['600'], { stdio: 'ignore' });
  try {
    await fs.writeFile(path.join(stateDir, 'ls.json'), `[{"tabs":[{"windows":[{"id":${WID},"pid":${victim.pid}},{"id":${OTHER_WID},"pid":${other.pid}}]}]}]`);
    await fs.writeFile(path.join(stateDir, 'on-sleep'), `#!/usr/bin/env bash\nkill ${victim.pid} 2>/dev/null; exit 0\n`, { mode: 0o755 });
    const r = await tab(full());
    assert.equal(r.code, 3, r.err);
    assert.match(r.err, /exited before it was proven started/);
  } finally {
    victim.kill();
  }
});

test('--retire while the kitty ls breaker is open exits 2 at once and asks kitty nothing', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cltab-kls-'));
  try {
    const env = { AGENT_KITTY_LS_DIR: dir, AGENT_KITTY_LS_TIMEOUT_MS: '300', AGENT_KITTY_LS_BREAKER_BASE_MS: '20000' };
    // Open the breaker the way a hung kitty does: one read that times out.
    await fs.writeFile(path.join(stateDir, 'hang'), '');
    const kls = fileURLToPath(new URL('../lib/kitty-ls.mjs', import.meta.url));
    await run(process.execPath, [kls], { env: tabEnv({ ...env, AGENT_MAILBOX_KITTY: 'kitty' }) }).catch(() => {});
    await fs.rm(path.join(stateDir, 'hang'));
    await windows();
    await handover();
    await fs.rm(path.join(stateDir, 'kitty-calls'), { force: true });
    const t0 = Date.now();
    const r = await retire(OTHER_WID, env);
    const ms = Date.now() - t0;
    assert.equal(r.code, 2, r.err);
    assert.ok(ms < 1000, `took ${ms} ms`);
    assert.deepEqual(await kittyCalls(), [], 'no kitty call while the breaker is open');
    assert.match(r.err, /backing off until/);
    assert.equal((await handoverRows())[0].retired_at, null);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// ---- kitty stops answering after the launch ----
// A tab that opened is never "no remote control": exit 2 tells the caller to
// run the brief headless, and the brief would run twice. The pid read is
// retried; a kitty that still does not answer leaves the tab open with its row
// (pid `?`) and its claim, and exits 3 (launched, not proven).
const launchClaimStub = async () => {
  const p = path.join(stateDir, 'fake-claim-launch.mjs');
  await fs.writeFile(p, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(path.join(stateDir, 'claim-calls-launch'))}, process.argv.slice(2).join(' ') + '\\n');\n`);
  return p;
};
const launchClaims = () => fs.readFile(path.join(stateDir, 'claim-calls-launch'), 'utf8').catch(() => '');

test('kitty that stops answering after the launch: never exit 2; the row and the claim are written and the exit is 3', async () => {
  await session('claude-opus-5-5');
  await fs.writeFile(path.join(stateDir, 'ls-fail-after-launch'), '1000');
  const r = await tab(full(), { SWITCHBOARD_TASK_CLAIM: await launchClaimStub() });
  assert.notEqual(r.code, 2, `exit 2 sends the caller to a headless rerun: ${r.err}`);
  assert.equal(r.code, 3, r.err);
  assert.match(r.out, new RegExp(`^WINDOW_ID=${WID}$`, 'm'));
  assert.match(r.err, /do not relaunch|not fall back/i);
  assert.match(await stateRows(), new RegExp(`^${WID} \\? @test-launcher claude: test$`, 'm'));
  assert.match(await launchClaims(), new RegExp(`^--claim ${cwd} brief:brief\\.md --owner kitty:${WID}`, 'm'));
  assert.equal(await exists('closed'), false, 'the tab is left open');
});

test('kitty that misses one read after the launch: the read is retried and the start is proven', async () => {
  await session('claude-opus-5-5');
  await fs.writeFile(path.join(stateDir, 'ls-fail-after-launch'), '1');
  const r = await tab(full());
  assert.equal(r.code, 0, r.err);
  assert.match(await stateRows(), new RegExp(`^${WID} ${process.pid} @test-launcher claude: test$`, 'm'));
});

// The slot decides whether a launch may run, so it reads kitty fresh: a list
// cached before another seat's tab opened would show the slot free. The suite
// runs with the cache off (TTL 0); this test turns it on.
test('the slot check reads fresh: a cached list from before the holder opened does not free the slot', async () => {
  const ttl = { AGENT_KITTY_LS_TTL_MS: '60000' };
  await fs.writeFile(path.join(stateDir, 'ls.json'), `[{"tabs":[{"windows":[{"id":${WID},"pid":${process.pid}}]}]}]`);
  const KITTY_LS = fileURLToPath(new URL('../lib/kitty-ls.mjs', import.meta.url));
  const primed = await run('node', [KITTY_LS, '--fresh'], { env: tabEnv({ ...ttl, AGENT_MAILBOX_KITTY: 'kitty' }) });
  assert.doesNotMatch(primed.stdout, new RegExp(String(OTHER_WID)), 'the cache holds a list without the holder');
  await fs.rm(path.join(stateDir, 'ls.json'));
  await holdSlot();
  await session('claude-opus-5-5');
  const r = await tab(full(), ttl);
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /holds the package-tab slot/);
  assert.equal(await exists('launch-args'), false);
});

// A row whose pid kitty never gave (`?`) still holds the slot while its
// window is live.
test('a row with an unknown pid holds the slot while its window is live', async () => {
  await fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${OTHER_WID} ? @other-seat opencode: other\n`);
  await session('claude-opus-5-5');
  const r = await tab(full());
  assert.equal(r.code, 1, r.err);
  assert.match(r.err, /holds the package-tab slot/);
});

// The slot read is the gate: a listing kitty did not give must stop the launch,
// not come back empty and free a slot another seat may hold. The probe answers
// (read 1); the slot's own fresh read (read 2) gets no answer.
test('a slot read that gets no answer stops the launch (exit 2), rather than freeing the slot', async () => {
  await fs.writeFile(path.join(stateDir, 'opencode-tab-launched.' + os.userInfo().uid), `${OTHER_WID} ? @other-seat opencode: other\n`);
  await session('claude-opus-5-5');
  await fs.writeFile(path.join(stateDir, 'ls-fail-after'), '1');
  const r = await tab(full());
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /cannot tell who holds the slot/);
  assert.equal(await exists('launch-args'), false);
});
