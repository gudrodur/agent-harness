// `--list` and the slot check read the whole window list, and what is absent
// from it they prune and release. A listing over 64 KiB used to reach them cut
// off (lib/kitty-ls.mjs wrote it and exited at once), the parse failed quietly,
// and every row read as gone: the ledger lost its rows and every kitty:<id>
// claim was released. These tests pin the two halves of the repair:
//   - a listing of any size arrives whole, so every live row and claim stays;
//   - an answer that is not a complete JSON array prunes nothing, releases
//     nothing and exits 2, with the ledger file byte for byte as it was.
//
// Fakes only: a PATH stub for `kitty`, a stub claim CLI, and a ledger under a
// temporary XDG_RUNTIME_DIR. KITTY_LISTEN_ON is removed from the environment,
// and no real socket or ledger is named anywhere.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/tab-ledger-large-listing.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';

const OPENCODE_TAB = fileURLToPath(new URL('../bin/opencode-tab.sh', import.meta.url));
const CLAUDE_TAB = fileURLToPath(new URL('../bin/claude-tab.sh', import.meta.url));
const LEDGER_SH = fileURLToPath(new URL('../lib/tab-ledger.sh', import.meta.url));

const LIVE = 12;
const GONE_IDS = [880001, 880002, 880003];
const livePid = (i) => 5000 + i;
const liveId = (i) => 870000 + i;

let root, binDir, runDir, stateFile, claimLog, shimDir;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'tabledger-big-'));
  binDir = path.join(root, 'bin');
  runDir = path.join(root, 'run');
  shimDir = path.join(root, 'shim');
  claimLog = path.join(root, 'claim-calls');
  for (const d of [binDir, runDir, shimDir]) fs.mkdirSync(d, { recursive: true });
  stateFile = path.join(runDir, `opencode-tab-launched.${process.getuid()}`);
  // kitty: `@ ls` serves ls.json whole (a --match is ignored, the reader filters).
  fs.writeFileSync(path.join(binDir, 'kitty'), [
    '#!/usr/bin/env bash',
    `d=${JSON.stringify(root)}`,
    'case "$1/$2" in',
    '  @/ls) cat "$d/ls.json" ;;',
    '  @/close-window) echo "$*" >> "$d/closed" ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'claim-stub.mjs'), [
    "import fs from 'node:fs';",
    `fs.appendFileSync(${JSON.stringify(claimLog)}, process.argv.slice(2).join(' ') + '\\n');`,
    '',
  ].join('\n'));
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

// 12 live windows and 40 others, each with a 6 KB title: over 300 KB in all.
const wins = () => [
  ...Array.from({ length: LIVE }, (_, i) => ({ id: liveId(i), pid: livePid(i), title: `live ${i} ${'t'.repeat(6000)}` })),
  ...Array.from({ length: 40 }, (_, i) => ({ id: 860000 + i, pid: 7000 + i, title: `other ${i} ${'t'.repeat(6000)}` })),
];
const listingOf = (windows) => JSON.stringify([{ id: 1, tabs: [{ id: 1, windows }] }]);
const rows = () => [
  ...Array.from({ length: LIVE }, (_, i) => `${liveId(i)} ${livePid(i)} @seat${i} opencode: live ${i}`),
  ...GONE_IDS.map((id) => `${id} 99999 @seatX opencode: closed by hand ${id}`),
];

beforeEach(() => {
  for (const f of ['ls.json', 'closed']) fs.rmSync(path.join(root, f), { force: true });
  fs.rmSync(claimLog, { force: true });
  fs.rmSync(path.join(root, 'ls-cache'), { recursive: true, force: true });
  fs.writeFileSync(stateFile, `${rows().join('\n')}\n`);
  fs.writeFileSync(path.join(root, 'ls.json'), listingOf(wins()));
});

const env = (extra = {}) => {
  const e = isolatedEnv({
    PATH: `${binDir}:${process.env.PATH}`,
    XDG_RUNTIME_DIR: runDir,
    CLAUDE_SESSION_ID: 'test-launcher',
    SWITCHBOARD_TASK_CLAIM: path.join(root, 'claim-stub.mjs'),
    AGENT_KITTY_LS_DIR: path.join(root, 'ls-cache'),
    AGENT_KITTY_LS_TTL_MS: '0',
    ...extra,
  });
  // Never a real kitty instance: the stub is the only kitty, and the ledger is the one under runDir.
  delete e.KITTY_LISTEN_ON;
  delete e.KITTY_PID;
  assert.ok(e.XDG_RUNTIME_DIR.startsWith(os.tmpdir()), 'the ledger must be a temporary one');
  return e;
};
const run = (script, args, extra = {}) => {
  const r = spawnSync('bash', [script, ...args], { env: env(extra), encoding: 'utf-8', timeout: 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const claimCalls = () => (fs.existsSync(claimLog) ? fs.readFileSync(claimLog, 'utf-8').trim().split('\n').filter(Boolean) : []);

// What a kitty-ls.mjs that wrote its answer and exited early used to send the shell:
// a listing cut at the pipe size, exit 0. Every other node call runs as node.
const nodeAnswering = (body) => {
  fs.writeFileSync(path.join(shimDir, 'answer'), body);
  fs.writeFileSync(path.join(shimDir, 'node'), [
    '#!/usr/bin/env bash',
    `case "\${1:-}" in *kitty-ls.mjs) cat ${JSON.stringify(path.join(shimDir, 'answer'))}; exit 0 ;; esac`,
    `exec ${JSON.stringify(process.execPath)} "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return { PATH: `${shimDir}:${binDir}:${process.env.PATH}` };
};

for (const [name, script] of [['opencode-tab.sh', OPENCODE_TAB], ['claude-tab.sh', CLAUDE_TAB]]) {
  test(`${name} --list over a listing larger than 200 KB keeps every live row and claim, and prunes only the gone rows`, () => {
    assert.ok(fs.statSync(path.join(root, 'ls.json')).size > 200_000);
    const before = fs.readFileSync(stateFile, 'utf-8');
    const r = run(script, ['--list']);
    assert.equal(r.code, 0, `${r.out}${r.err}`);
    for (let i = 0; i < LIVE; i += 1) assert.match(r.out, new RegExp(`^${liveId(i)}\\s+live\\s+seat${i}\\b`, 'm'), `row ${i} is listed`);
    for (const id of GONE_IDS) assert.doesNotMatch(r.out, new RegExp(String(id)));
    const kept = fs.readFileSync(stateFile, 'utf-8');
    assert.equal(kept, before.split('\n').filter((l) => l !== '' && !GONE_IDS.some((id) => l.startsWith(`${id} `))).join('\n') + '\n');
    assert.deepEqual(claimCalls().sort(), GONE_IDS.map((id) => `--release-owner kitty:${id}`).sort(), 'only the gone windows lose their claims');
    assert.match(r.err, /pruned 3 gone row/);
  });

  for (const [label, body] of [
    ['a listing cut off at 64 KiB', listingOf(wins()).slice(0, 65536)],
    ['an empty answer', ''],
    ['an error object', '{"error":"no"}\n'],
    ['text', 'kitty: something went wrong\n'],
    ['null', 'null\n'],
  ]) {
    test(`${name} --list on ${label} exits 2 and leaves the ledger byte for byte and every claim alone`, () => {
      const before = fs.readFileSync(stateFile);
      const r = run(script, ['--list'], nodeAnswering(body));
      assert.equal(r.code, 2, `${r.out}${r.err}`);
      assert.match(r.err, /nothing pruned/);
      assert.ok(Buffer.compare(fs.readFileSync(stateFile), before) === 0, 'the ledger is unchanged');
      assert.deepEqual(claimCalls(), [], 'no claim was released');
    });
  }
}

test('--list over a valid empty array is a real answer: every row is gone, as before', () => {
  fs.writeFileSync(path.join(root, 'ls.json'), '[]');
  const r = run(OPENCODE_TAB, ['--list']);
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.equal(fs.readFileSync(stateFile, 'utf-8'), '');
  assert.equal(claimCalls().length, LIVE + GONE_IDS.length);
});

// The slot gate: one read grants or refuses the slot. It is run through the
// library with the launcher's own die/note, as the launchers source it.
const slotHolders = (extra = {}) => {
  const script = [
    'die() { printf "%s\\n" "$1" >&2; exit "${2:-1}"; }',
    'note() { printf "%s\\n" "$*" >&2; }',
    'LAUNCHER=other-launcher',
    `. ${JSON.stringify(LEDGER_SH)}`,
    'tab_ledger_slot_holders',
  ].join('\n');
  const r = spawnSync('bash', ['-c', script], { env: env(extra), encoding: 'utf-8', timeout: 120_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

test('the slot check over a listing larger than 200 KB names every live row of another launcher', () => {
  const r = slotHolders();
  assert.equal(r.code, 0, r.err);
  for (let i = 0; i < LIVE; i += 1) assert.ok(r.out.includes(`${liveId(i)} (launcher seat${i})`), `row ${i} holds the slot`);
});

test('the slot check on a cut-off answer stops the launch (2) instead of granting the slot', () => {
  const r = slotHolders(nodeAnswering(listingOf(wins()).slice(0, 65536)));
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /nothing launched/);
  assert.equal(r.out, '');
});
