// The three session flags resolve an OpenCode seat's session.
//
// A Claude Code seat's shell carries CLAUDE_CODE_SESSION_ID; an OpenCode seat's
// shell tool carries OPENCODE_SESSION_ID and nothing else. Sends have read both
// through lib/session-id.mjs (senderSessionIdFromEnv) since the sender-identity
// fix; --read, --release-role and --claim-role kept reading Claude's variable
// alone, so an OpenCode seat could not claim a role: it died with
// "needs --as <session-id> outside a host-agent session" (reproduced
// 2026-12-12 with a temp store). The rules under test:
//   - OPENCODE_SESSION_ID, no Claude id: the three flags act on that session.
//   - Both set: Claude's id wins, as it does for a send.
//   - A value that is not an OpenCode session id: still refused.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/claim-session-flags.test.mjs
import './helpers/isolate-setup.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './helpers/isolate-env.mjs';
import { appendMessage, recipientKey } from '../lib/agent-mailbox.mjs';
import { openStore } from '../lib/store.mjs';
import { roleHolder } from '../lib/seat-roles.mjs';
import { recordPresence } from '../lib/presence.mjs';

const SEND = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
const OC_SID = 'ses_ocClaimSeat0000000001';
const CLAUDE_SID = 'claude-claim-seat-1';

let tmp, dbPath;
const withDb = (fn) => {
  const db = openStore(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};
// The child's identity: exactly the variables the case sets, and no others.
const send = (args, identity = {}) => {
  const env = isolatedEnv({ AGENT_SWITCHBOARD_DB: dbPath });
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.OPENCODE_SESSION_ID;
  Object.assign(env, identity);
  return spawnSync(process.execPath, [SEND, ...args], { encoding: 'utf8', cwd: tmp, env, timeout: 30_000 });
};

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'claim-flags-')));
  dbPath = path.join(tmp, 'state.db');
  // In-process helpers (appendMessage, recordPresence) must write the store and
  // presence the children read.
  process.env.AGENT_SWITCHBOARD_DB = dbPath;
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('an OpenCode session claims a role with no --as', () => {
  const r = send(['--claim-role', 'oc-claim'], { OPENCODE_SESSION_ID: OC_SID });
  assert.equal(r.status, 0, r.stderr);
  withDb((db) => assert.equal(roleHolder(db, 'oc-claim').session_id, OC_SID));
});

test('an OpenCode session reads its inbox with no --as', () => {
  appendMessage({ to: recipientKey({ cwd: tmp, sessionId: OC_SID }), from: recipientKey({ cwd: '/r/s', sessionId: 'sss' }), priority: 'queue', text: 'for the opencode seat' });
  const r = send(['--read'], { OPENCODE_SESSION_ID: OC_SID });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /for the opencode seat/);
});

test('an OpenCode session releases a role with no --as', () => {
  const r = send(['--release-role', 'oc-claim'], { OPENCODE_SESSION_ID: OC_SID });
  assert.equal(r.status, 0, r.stderr);
  withDb((db) => assert.equal(roleHolder(db, 'oc-claim'), null));
});

test("Claude's session id wins when both are set", () => {
  const r = send(['--claim-role', 'both-ids'], { OPENCODE_SESSION_ID: OC_SID, CLAUDE_CODE_SESSION_ID: CLAUDE_SID });
  assert.equal(r.status, 0, r.stderr);
  withDb((db) => assert.equal(roleHolder(db, 'both-ids').session_id, CLAUDE_SID));
});

test('a value that is not an OpenCode session id is still refused', () => {
  const r = send(['--claim-role', 'not-an-id'], { OPENCODE_SESSION_ID: 'not-a-session-id' });
  assert.notEqual(r.status, 0, 'a stray OPENCODE_SESSION_ID must not become a claimer');
  assert.match(r.stderr, /needs --as <session-id>/);
  withDb((db) => assert.equal(roleHolder(db, 'not-an-id'), null));
});

test('a live other holder is refused to an OpenCode session too, and the holder keeps it', () => {
  const holderSid = 'ses_ocHolder000000000002';
  // A live beacon for the holder, then its own claim through the sender, so the
  // row is the one claimRole writes (the claim never records a beacon itself).
  recordPresence({ sessionId: holderSid, cwd: '/r/oc-holder', mailbox: true, windowId: 881001 });
  const held = send(['--claim-role', 'oc-held'], { OPENCODE_SESSION_ID: holderSid });
  assert.equal(held.status, 0, held.stderr);
  const r = send(['--claim-role', 'oc-held'], { OPENCODE_SESSION_ID: OC_SID });
  assert.equal(r.status, 11, r.stderr);
  withDb((db) => assert.equal(roleHolder(db, 'oc-held').session_id, holderSid));
});
