import { isOpencodeSessionId } from './opencode-server.mjs';

// The session-id half of a mailbox key, kept in one place because two libs
// need it and neither may import the other (agent-mailbox imports the seat
// close, so a seat helper that imported agent-mailbox would be a cycle).
//
// A session id is used as a filesystem name and as a key suffix, so unsafe
// characters collapse to '_' the same way in every caller. `anon` when there
// is nothing to keep, so a key is never empty.
export const sanitizeSessionId = (sessionId) =>
  String(sessionId ?? 'anon').replace(/[^A-Za-z0-9._-]+/g, '_') || 'anon';

// Who the process running a send is, from its environment alone.
//
// A Claude Code seat's shell carries CLAUDE_CODE_SESSION_ID. An OpenCode seat's
// shell tool carries OPENCODE_SESSION_ID instead (the host sets it per command,
// so one server serving many sessions still gives each command its own). The
// Claude variable wins whenever it is set, so a Claude seat's identity never
// depends on the other one. The OpenCode value is taken only when it has the
// shape of an OpenCode session id, so a stray or hostile value cannot become
// part of a mailbox key. Like CLAUDE_CODE_SESSION_ID it is self-asserted: it
// names a sender in a row, it proves nothing, and no delivery or role decision
// rests on it. Null when neither names a session.
export const senderSessionIdFromEnv = (env = process.env) =>
  env.CLAUDE_CODE_SESSION_ID ?? (isOpencodeSessionId(env.OPENCODE_SESSION_ID) ? env.OPENCODE_SESSION_ID : null);
