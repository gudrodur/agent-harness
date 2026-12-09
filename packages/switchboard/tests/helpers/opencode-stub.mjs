// A stub OpenCode server and its service registry, for the API-delivery tests.
//
// The sender and the prompt entry talk to a real HTTP API, so the tests run a
// real (tiny) HTTP server on the loopback: that is what proves the request
// shape — the path, the `directory` query, the JSON body, the basic-auth
// header — and the read-back, instead of a stubbed function agreeing with
// itself. It records every request so a test can assert on it, and its password
// is known to the test so it can assert the value never appears in output.
//
// Usage:
//   const stub = await startStubServer({ password: 'stub-secret' });
//   const reg = writeRegistry(dir, stub.port, 'stub-secret');
//   ... run the sender with AGENT_SWITCHBOARD_OPENCODE_SERVICE=reg ...
//   await stub.close();

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const startStubServer = async ({
  password = 'stub-password',
  promptStatus = 200,
  readBack = 'ok', // ok | missing | different
  active = [],
  sessions = null,
  delayMs = 0,
  readBackDelayMs = 0,
  // The prompt accepted here stays in the session's inbox, the way an attached
  // seat that has not started a run holds it: listed by GET .../inbox, absent
  // from the message log. This is the shape that reported a real delivery as
  // unproven.
  inbox = false,
  // Items the inbox already holds at start (a `queue` backlog), each as the
  // server lists it: {id, type, delivery, time: {created}, payload: {text}}.
  inboxItems = [],
  // An idle seat starts a run on the steer it was just sent, so the item is
  // in the inbox for a moment and then gone (a message). With a number N the
  // prompts this stub accepted are consumed once N inbox reads have happened:
  // read N still lists them, read N + 1 does not.
  consumeAfterInboxReads = null,
  // The answer to a drain's combined POST, so a test can make the drain fail
  // while a plain prompt would succeed.
  drainStatus = 200,
  // The answer to the session-title PATCH: the launcher names the session it
  // just proved, and a refusal there must leave the launch standing.
  patchStatus = 200,
} = {}) => {
  const state = {
    requests: [],
    prompts: [],
    patches: [],
    reads: [],
    inboxReads: [],
    inboxItems: [...inboxItems],
    inboxDeletes: [],
    authFailures: 0,
    // Set by a test that wants the next prompt refused after one success.
    promptStatus,
    readBack,
  };
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
  let created = 0;

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const method = req.method ?? 'GET';
    state.requests.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
    if ((req.headers.authorization ?? '') !== expectedAuth) {
      state.authFailures += 1;
      json(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? (() => { try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; } })() : null;
      if (delayMs) {
        setTimeout(() => respond(method, url, body, res), delayMs);
        return;
      }
      respond(method, url, body, res);
    });
  });

  const respond = (method, url, body, res) => {
    const p = url.pathname;
    if (p === '/api/session/active') {
      json(res, 200, { data: Object.fromEntries(active.map((id) => [id, { type: 'running' }])) });
      return;
    }
    if (p === '/api/session') {
      const rows = sessions ?? [{ id: 'ses_stubStubStub0', location: { directory: '/repo/a' } }];
      json(res, 200, { data: rows });
      return;
    }
    const prompt = /^\/api\/session\/([^/]+)\/prompt$/.exec(p);
    if (prompt && method === 'POST') {
      if (body?.metadata?.switchboardDrain && drainStatus !== 200) {
        json(res, drainStatus, { message: 'the combined note was refused' });
        return;
      }
      if (state.promptStatus !== 200) {
        json(res, state.promptStatus, state.promptStatus === 404 ? { _tag: 'SessionNotFoundError', message: 'no such session' } : { message: 'refused' });
        return;
      }
      created += 1;
      const id = `msg_stub${String(created).padStart(6, '0')}`;
      state.prompts.push({ sessionId: prompt[1], body, query: Object.fromEntries(url.searchParams), messageId: id });
      const item = { id, sessionID: prompt[1], type: 'user', delivery: body?.delivery ?? 'steer', time: { created: Date.now() }, payload: { text: body?.text ?? '' } };
      if (inbox) state.inboxItems.push(item);
      json(res, 200, { data: item });
      return;
    }
    // The session's own record: PATCH /api/session/<id> {title} is how the tab
    // launcher names a session after it proved it started, so the phone's
    // session list reads the seat's name instead of opencode's brief-derived
    // one. Recorded with its body, because the name is the whole point.
    const rename = /^\/api\/session\/([^/]+)$/.exec(p);
    if (rename && method === 'PATCH') {
      state.patches.push({ sessionId: rename[1], body });
      if (patchStatus !== 200) {
        json(res, patchStatus, { message: 'the session could not be renamed' });
        return;
      }
      json(res, 200, { data: { id: rename[1], title: body?.title ?? null } });
      return;
    }
    // The session's inbox: where an accepted prompt lives until the agent
    // consumes it. A real server always has this route.
    const inboxRoute = /^\/api\/session\/([^/]+)\/inbox$/.exec(p);
    if (inboxRoute && method === 'GET') {
      state.inboxReads.push({ sessionId: inboxRoute[1] });
      if (consumeAfterInboxReads != null && state.inboxReads.length > consumeAfterInboxReads) {
        const mine = new Set(state.prompts.map((p) => p.messageId));
        state.inboxItems = state.inboxItems.filter((i) => !mine.has(i.id));
      }
      json(res, 200, { data: state.inboxItems });
      return;
    }
    // One item: DELETE drops a queued item (the drain's coalescing step). A
    // real server answers a no-op when the item is already gone.
    const inboxItem = /^\/api\/session\/([^/]+)\/inbox\/([^/]+)$/.exec(p);
    if (inboxItem && method === 'DELETE') {
      state.inboxDeletes.push({ sessionId: inboxItem[1], id: inboxItem[2] });
      state.inboxItems = state.inboxItems.filter((i) => i.id !== inboxItem[2]);
      json(res, 200, { ok: true });
      return;
    }
    const read = /^\/api\/session\/([^/]+)\/message\/([^/]+)$/.exec(p);
    if (read) {
      state.reads.push({ sessionId: read[1], messageId: read[2] });
      // An item still in the inbox is not a message: the message log does not
      // have it, which is exactly the answer that was read as "unproven".
      if (state.inboxItems.some((i) => i.id === read[2])) {
        json(res, 404, { _tag: 'MessageNotFoundError', message: 'no such message' });
        return;
      }
      const answer = () => {
        if (state.readBack === 'missing') {
          json(res, 404, { _tag: 'NotFoundError', message: 'no such message' });
          return;
        }
        const id = state.readBack === 'different' ? `${read[2]}-other` : read[2];
        json(res, 200, { data: { id, sessionID: read[1], type: 'user' } });
      };
      if (readBackDelayMs) setTimeout(answer, readBackDelayMs);
      else answer();
      return;
    }
    json(res, 404, { _tag: 'NotFoundError', message: `no route ${p}` });
  };

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    state,
    password,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

// The service registry the client would write: {port, password}. The sender
// reads it from the path AGENT_SWITCHBOARD_OPENCODE_SERVICE names.
export const writeRegistry = (dir, port, password, { file = null } = {}) => {
  const target = file ?? path.join(dir, 'service.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ port, password }));
  return target;
};
