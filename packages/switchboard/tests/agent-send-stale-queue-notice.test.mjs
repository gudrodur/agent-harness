// The stale-queue notice (#65): a sender whose queued row has waited longer than the bound is told so when it
// runs agent-send again, as long as the recipient seat stands at its prompt — the state a seat that reads busy
// although its screen shows the prompt leaves behind. stderr only; the exit code is unchanged.
//
// Run: node --test tests/agent-send-stale-queue-notice.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { recipientKey } from '../lib/agent-mailbox.mjs';
import * as BG from './fixtures/claude-background-screens.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
const WIN = 771001;
const PID = 424299;
let dir, mboxDir, presFile, kittyStub, screenFile, sessionsDir, senderCwd;
const TARGET_CWD = '/repo/at-prompt';
const SENDER = 'sender-session';
const keyOf = (cwd, sessionId) => recipientKey({ cwd, sessionId });

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-queue-'));
  mboxDir = path.join(dir, 'mbox');
  fs.mkdirSync(mboxDir);
  sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir);
  senderCwd = path.join(dir, 'sender-cwd');
  fs.mkdirSync(senderCwd);
  presFile = path.join(dir, 'presence.json');
  screenFile = path.join(dir, 'screen');
  fs.writeFileSync(path.join(dir, 'title'), '◐ claude: seat');
  fs.writeFileSync(screenFile, BG.BACKGROUND_AT_PROMPT);
  const ls = path.join(dir, 'ls.json');
  fs.writeFileSync(ls, JSON.stringify([{ tabs: [{ title: 't', windows: [{ id: WIN, title: fs.readFileSync(path.join(dir, 'title'), 'utf8'), foreground_processes: [{ pid: PID, cmdline: ['claude'] }] }] }] }]));
  kittyStub = path.join(dir, 'kitty');
  fs.writeFileSync(kittyStub, `#!/usr/bin/env bash\nif [ "$2" = "get-text" ]; then cat ${JSON.stringify(screenFile)}; exit 0; fi\ncat ${JSON.stringify(ls)}\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(sessionsDir, `${PID}.json`), JSON.stringify({ sessionId: 'x', status: 'busy' }));
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

// A seat that reads busy — its record says busy and its title keeps a spinner — while its screen is at the prompt.
const seat = ({ title = '◐ claude: seat', screen = BG.BACKGROUND_AT_PROMPT, status = 'busy' } = {}) => {
  fs.writeFileSync(path.join(dir, 'title'), title);
  fs.writeFileSync(screenFile, screen);
  fs.writeFileSync(path.join(sessionsDir, `${PID}.json`), JSON.stringify({ sessionId: 'x', status }));
  const now = new Date().toISOString();
  fs.writeFileSync(presFile, JSON.stringify({ beacons: [{ sessionId: 's1', cwd: TARGET_CWD, mailbox: true, windowId: WIN, pid: process.pid, firstTick: now, lastTick: now }] }));
};
const targetKey = () => keyOf(TARGET_CWD, 's1');

// A row the sender left queued `minutes` ago, from `from`.
const queued = ({ minutes = 40, from = keyOf(senderCwd, SENDER), id = 'row-old' } = {}) => {
  for (const f of fs.readdirSync(mboxDir)) fs.rmSync(path.join(mboxDir, f), { force: true });
  const ts = new Date(Date.now() - minutes * 60_000).toISOString();
  fs.writeFileSync(path.join(mboxDir, `${targetKey()}.jsonl`), `${JSON.stringify({ id, ts, from, to: targetKey(), priority: 'normal', text: 'status?' })}\n`);
  return id;
};
const run = (args) => new Promise((resolve) => {
  const env = isolatedEnv({
    AGENT_MAILBOX_DIR: mboxDir,
    AGENT_MAILBOX_PRESENCE_FILE: presFile,
    AGENT_MAILBOX_KITTY: kittyStub,
    KITTY_SEND_CLAUDE_SESSIONS_DIR: sessionsDir,
    CLAUDE_CODE_SESSION_ID: SENDER,
  });
  const child = spawn('node', [SEND, ...args], { cwd: senderCwd, env });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => resolve({ code, stderr }));
});

test('a row waited on a seat at its prompt is reported to the sender, exit code unchanged', async () => {
  seat();
  const id = queued();
  const r = await run(['--status', '--id', id]);
  assert.equal(r.code, 3, `still pending: ${r.stderr}`);
  assert.match(r.stderr, new RegExp(`your row ${id}`));
  assert.match(r.stderr, /has waited [34]\d min/);
  assert.match(r.stderr, /stands at its prompt/);
  assert.match(r.stderr, /--cancel --id/);
  // The advice must withdraw before it re-sends: --now on its own leaves the old row queued, and the
  // recipient's UserPromptSubmit drain acks it on the very prompt the typed text submits, so the seat
  // receives the text twice. The row id is the one the sender has to withdraw.
  assert.match(r.stderr, new RegExp(`withdraw it first \\(--cancel --id ${id}\\), then send again with --now`));
  assert.doesNotMatch(r.stderr, /send again with --now, or withdraw/);
});

test('a seat whose turn really runs is not reported', async () => {
  seat({ screen: BG.ONLY_ESC_HINT['esc on the first line'] });
  const id = queued();
  const r = await run(['--status', '--id', id]);
  assert.doesNotMatch(r.stderr, /stands at its prompt/);
});

test('a row under the bound, and a row already answered, are not reported', async () => {
  seat();
  queued({ minutes: 5 });
  assert.doesNotMatch((await run(['--status', '--id', 'row-old'])).stderr, /stands at its prompt/);
  const id = queued();
  fs.appendFileSync(path.join(mboxDir, `${targetKey()}.jsonl`), `${JSON.stringify({ ack: id, ts: new Date().toISOString(), deliveredAs: 'typed' })}\n`);
  assert.doesNotMatch((await run(['--status', '--id', id])).stderr, /stands at its prompt/);
});
