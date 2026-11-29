// Who a send says it is from, when the sender is an OpenCode seat.
//
// A Claude Code seat's shell carries CLAUDE_CODE_SESSION_ID. An OpenCode seat's
// shell tool carries OPENCODE_SESSION_ID (the host sets it for every command),
// and nothing else names the session. Without a read of that variable every
// message from an OpenCode seat was recorded as from `<cwd>__anon`, and the
// recipient could not tell which seat wrote it or route a reply.
//
// The rules under test:
//   - CLAUDE_CODE_SESSION_ID unset, OPENCODE_SESSION_ID a real `ses_` id: the
//     sender is `<cwd>__<that id>`, the key a beacon for that session carries.
//   - CLAUDE_CODE_SESSION_ID set: it wins, whatever OPENCODE_SESSION_ID says,
//     so a Claude seat's identity does not change.
//   - A value that is not an OpenCode session id is never taken as one.
//   - The key a reply is addressed to resolves to the sending session.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/agent-send-sender-identity.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { readUnacked, recipientKey, resolveRecipient } from '../lib/agent-mailbox.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));

const OC_SID = 'ses_ocSenderSeat0000000001';
const TARGET = recipientKey({ cwd: '/repo/poller', sessionId: 'p1' });

let dir, mboxDir, presFile, kittyStub, typeStub, sendCwd;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sender-identity-'));
  sendCwd = fs.realpathSync(dir);
  mboxDir = path.join(dir, 'mbox');
  fs.mkdirSync(mboxDir);
  presFile = path.join(dir, 'presence.json');
  const ls = path.join(dir, 'ls.json');
  fs.writeFileSync(ls, JSON.stringify([{ tabs: [{ title: 't', windows: [{ id: 771001, title: 'plain shell', pid: 1, cwd: '/repo/poller' }] }] }]));
  kittyStub = path.join(dir, 'kitty');
  fs.writeFileSync(kittyStub, `#!/usr/bin/env bash\nif [ "$2" = "ls" ]; then cat ${JSON.stringify(ls)}; fi\nexit 0\n`, { mode: 0o755 });
  // Stands in for kitty-send.sh so nothing is ever typed into a window.
  typeStub = path.join(dir, 'kitty-send-stub.sh');
  fs.writeFileSync(typeStub, '#!/usr/bin/env bash\nexit 10\n', { mode: 0o755 });
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const writeBeacons = (list) => {
  const now = new Date().toISOString();
  fs.writeFileSync(presFile, JSON.stringify({ beacons: list.map((b) => ({ firstTick: now, lastTick: now, pid: process.pid, ...b })) }));
};
beforeEach(() => {
  for (const f of fs.readdirSync(mboxDir)) fs.rmSync(path.join(mboxDir, f), { force: true });
  // The recipient is a mailbox-only seat, so the row stays queued and the send exits 3 without typing.
  writeBeacons([{ sessionId: 'p1', cwd: '/repo/poller', mailbox: true, mailboxOnly: true, windowId: 771001 }]);
});

// Sends one queued note from a child whose environment carries exactly `identity`.
const sendFrom = (identity) => new Promise((resolve) => {
  const env = isolatedEnv({
    AGENT_MAILBOX_DIR: mboxDir, AGENT_MAILBOX_PRESENCE_FILE: presFile, AGENT_MAILBOX_KITTY: kittyStub,
    AGENT_SEND_KITTY_SEND: typeStub,
  });
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.OPENCODE_SESSION_ID;
  Object.assign(env, identity);
  const child = spawn('node', [SEND, '--to', TARGET, '--text', 'who am I', '--deadline', '1'], { env, cwd: sendCwd });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (code) => resolve({ code, stderr }));
});
const rowFrom = () => {
  const rows = readUnacked(TARGET, { dir: mboxDir });
  assert.equal(rows.length, 1, 'one row queued');
  return rows[0].from;
};

test('an OpenCode seat is the sender: from is <cwd>__<its ses_ id>, not __anon', async () => {
  const { code, stderr } = await sendFrom({ OPENCODE_SESSION_ID: OC_SID });
  assert.equal(code, 3, stderr);
  assert.equal(rowFrom(), recipientKey({ cwd: sendCwd, sessionId: OC_SID }));
});

test('control: a shell with neither id is still __anon', async () => {
  const { code, stderr } = await sendFrom({});
  assert.equal(code, 3, stderr);
  assert.equal(rowFrom(), recipientKey({ cwd: sendCwd, sessionId: null }));
  assert.match(rowFrom(), /__anon$/);
});

test('a Claude seat keeps its identity: CLAUDE_CODE_SESSION_ID wins over OPENCODE_SESSION_ID', async () => {
  const { code, stderr } = await sendFrom({ CLAUDE_CODE_SESSION_ID: 'claude-seat-1', OPENCODE_SESSION_ID: OC_SID });
  assert.equal(code, 3, stderr);
  assert.equal(rowFrom(), recipientKey({ cwd: sendCwd, sessionId: 'claude-seat-1' }));
});

test('a Claude seat with no OpenCode variable is unchanged', async () => {
  const { code, stderr } = await sendFrom({ CLAUDE_CODE_SESSION_ID: 'claude-seat-1' });
  assert.equal(code, 3, stderr);
  assert.equal(rowFrom(), recipientKey({ cwd: sendCwd, sessionId: 'claude-seat-1' }));
});

test('a value that is not an OpenCode session id is not taken as the sender', async () => {
  for (const bad of ['not-a-session', 'ses_', 'ses_ab', '../ses_ocSenderSeat0000000001', 'ses_ok/../x']) {
    for (const f of fs.readdirSync(mboxDir)) fs.rmSync(path.join(mboxDir, f), { force: true });
    const { code, stderr } = await sendFrom({ OPENCODE_SESSION_ID: bad });
    assert.equal(code, 3, `${bad}: ${stderr}`);
    assert.match(rowFrom(), /__anon$/, `${bad} must not name the sender`);
  }
});

test('the recipient can route a reply: the from key resolves to the sending session', async () => {
  const { code, stderr } = await sendFrom({ OPENCODE_SESSION_ID: OC_SID });
  assert.equal(code, 3, stderr);
  const from = rowFrom();
  writeBeacons([
    { sessionId: 'p1', cwd: '/repo/poller', mailbox: true, mailboxOnly: true, windowId: 771001 },
    { sessionId: OC_SID, cwd: sendCwd, mailbox: true, mailboxOnly: true },
  ]);
  const hit = resolveRecipient(from, { presenceFile: presFile });
  assert.equal(hit.key, from);
  assert.equal(hit.sessionId, OC_SID);
});
