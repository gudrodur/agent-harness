// Is the OpenCode session in a window finished? The store half of
// `<launcher> --close <window> --after-loka` for a window that runs an OpenCode
// client (bin/opencode-seat-finished.mjs is its CLI; the launchers call it,
// nobody types it). A Claude Code seat proves it is finished with a LOKA-DONE
// marker (bin/seat-finished.mjs); an OpenCode seat proves it with its archive:
// `session_v2.time_archived` is set when the owner archives the session, and it
// is the session's own record, not a message any process can send.
//
// The verdict is an allow-list. The window is closable only when ALL of these
// hold, judged in this order, and the first that fails is the reason:
//
//   no-window        the listing does not hold the window (the caller handles a gone window)
//   no-client        the window runs no OpenCode client
//   store-unreadable the opencode store cannot be read, or a store it depends on is missing
//   session-unproven the window is not shown to host exactly one top-level session: the
//                    client names none, names one the store lacks, two clients resolve to
//                    different ones, or its prompt matches none or several
//                    (lib/opencode-client-session.mjs, the one resolver every reader uses)
//   not-archived     the session's time_archived is null: the seat is live
//   busy             a turn runs: time_busy is newer than time_idle, or busy and never idle
//   holds-role       the session holds a seat role (role mail would go to a dead window)
//   holds-lease      it holds a live resource lease or waits in a resource queue
//   later-mail       a message row from or to it is newer than the archive (bin/seat-finished.mjs
//                    laterMail: a role-store event and a withdrawn row do not count)
//   later-turn       a session_message row other than `idle`, or an inbox row, is newer than the
//                    archive. An `idle` row is the end of a turn, and a turn that began before the
//                    archive may end after it.
//   newer-session    a live top-level session in the same directory, created after this one and
//                    claimed by no other window in the listing, could be on this window's screen
//
// THE SESSION NOW IN THE WINDOW. The resolver names the session the client process
// STARTED on (its `--session`, or the one session its `--prompt` opened): a remembered
// session is never used, the listing is read again on every call, so a window whose client
// was restarted on a new session is judged on the new one. The one thing no process
// outside the client can say is which session a running client has switched to inside its
// own UI (`/new`, the session list). Such a switch leaves a NEW top-level session in the
// store, in the client's directory, that no window's client names: that is
// `newer-session`, and it refuses. It refuses more than it must (a headless session in the
// same directory blocks the older windows until it is archived); that is the cost of never
// guessing.
//
// A check that cannot run refuses: an unreadable store, a missing roles store, a kitty
// listing without the window, a window no process can be read for. Nothing here closes,
// archives or edits a session (reading the lease table prunes its expired rows, as every
// lease reader does).
import { clientsOf, openOpencodeDb, resolveWindowSession } from './opencode-client-session.mjs';
import { readRolesDb, roleClaimsForSession } from './seat-roles.mjs';
import { heldBy, waitingFor } from './resource-leases.mjs';
import { laterMail } from '../bin/seat-finished.mjs';

const refuse = (reason, extra = {}) => ({ finished: false, reason, ...extra });

// `kitty @ ls` gives {foreground_processes, pid, created_at}; the resolver wants {foreground, pid, createdAtNs}.
const asWindow = (w) => ({ id: w.id, foreground: w.foreground_processes ?? [], pid: w.pid, createdAtNs: w.created_at ?? 0 });

const windowsOf = (ls) => (Array.isArray(ls) ? ls : []).flatMap((osw) => (osw?.tabs ?? []).flatMap((t) => t?.windows ?? []));

// The sessions the OTHER windows of this listing host. A window whose client cannot be
// resolved claims nothing (its session then reads as unclaimed, which refuses); a store
// that cannot be read for one of them is `unreadable`.
const claimedByOthers = (ls, windowId, { dbPath, procDir }) => {
  const claimed = new Set();
  for (const w of windowsOf(ls)) {
    if (w?.id === windowId) continue;
    const win = asWindow(w);
    if (clientsOf(win, { procDir }).length === 0) continue;
    const res = resolveWindowSession(win, { dbPath, procDir });
    if (res.unreadable) return { unreadable: true };
    if (res.id) claimed.add(res.id);
  }
  return { claimed };
};

export const openCodeFinishedVerdict = ({ ls, windowId, dbPath, procDir = '/proc', rolesDbPath = undefined }) => {
  const target = windowsOf(ls).find((w) => w?.id === windowId);
  if (!target) return refuse('no-window');
  const win = asWindow(target);
  const res = resolveWindowSession(win, { dbPath, procDir });
  if (!res.client) return refuse('no-client');
  if (res.unreadable) return refuse('store-unreadable', { why: res.why });
  if (!res.id) return refuse('session-unproven', { why: res.why, proof: res.reason });
  const sessionId = res.id;

  let db;
  try { db = openOpencodeDb(dbPath); } catch (e) { return refuse('store-unreadable', { session: sessionId, why: `the opencode store cannot be opened: ${e?.message ?? e}` }); }
  try {
    const row = db.all('SELECT id, directory, time_created, time_archived, time_idle, time_busy FROM session_v2 WHERE id = ? AND parent_id IS NULL', sessionId)[0];
    if (!row) return refuse('session-unproven', { session: sessionId, why: `the store holds no top-level session ${sessionId}` });
    const archivedAt = Number(row.time_archived);
    if (row.time_archived == null || !Number.isFinite(archivedAt)) return refuse('not-archived', { session: sessionId });
    const busy = row.time_busy != null && (row.time_idle == null || Number(row.time_busy) > Number(row.time_idle));
    if (busy) return refuse('busy', { session: sessionId });

    // The switchboard store: roles, leases, mail. A store that does not exist is "cannot tell", not "no roles".
    const MISSING = Symbol('missing');
    const roles = readRolesDb((rdb) => {
      if (roleClaimsForSession(rdb, sessionId).length) return 'holds-role';
      if (heldBy(rdb, { sessionId }).length || waitingFor(rdb, { sessionId }).length) return 'holds-lease';
      if (laterMail(rdb, { sessionId, afterMs: archivedAt })) return 'later-mail';
      return null;
    }, MISSING, rolesDbPath);
    if (roles === MISSING) return refuse('store-unreadable', { session: sessionId, why: 'the switchboard store does not exist, so roles, leases and mail cannot be read' });
    if (roles) return refuse(roles, { session: sessionId });

    const turn = db.all("SELECT 1 AS hit FROM session_message WHERE session_id = ? AND type != 'idle' AND time_created > ? LIMIT 1", sessionId, archivedAt)[0]
      ?? db.all('SELECT 1 AS hit FROM session_inbox WHERE session_id = ? AND time_created > ? LIMIT 1', sessionId, archivedAt)[0];
    if (turn) return refuse('later-turn', { session: sessionId });

    const others = claimedByOthers(ls, windowId, { dbPath, procDir });
    if (others.unreadable) return refuse('store-unreadable', { session: sessionId, why: 'the opencode store could not be read for another window' });
    const newer = db.all(
      'SELECT id FROM session_v2 WHERE parent_id IS NULL AND directory = ? AND time_created > ? AND time_archived IS NULL AND id != ? ORDER BY time_created',
      row.directory, row.time_created, sessionId,
    ).map((r) => r.id).filter((id) => !others.claimed.has(id));
    if (newer.length) return refuse('newer-session', { session: sessionId, newer });

    return { finished: true, session: sessionId, archivedAt };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
};
