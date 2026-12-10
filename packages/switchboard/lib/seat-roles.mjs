// Seat roles: a name that stays valid when the session behind it changes.
//
// A role maps to ONE holder session. A later claim takes the role over, so
// `--to role:lead` keeps working after the lead seat moves to a new window.
// Mail for a role with no live holder waits under the mailbox key
// `role:<name>` and is drained by whichever session holds the role next.
//
// These helpers take an open store (lib/store.mjs openStore) so callers
// control the transaction and the db path; withRolesDb opens the default one.

import fs from 'node:fs';
import { defaultStorePath, openStore } from './store.mjs';
import { classifyBeacon, createProbe, hostStartMs, presenceRowToBeacon } from './presence.mjs';

export const ROLE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ROLE_PREFIX = 'role:';

export const validateRoleName = (role) => {
  if (typeof role !== 'string' || !ROLE_NAME_RE.test(role)) {
    throw new Error(`invalid role name '${role}': use [a-z0-9][a-z0-9-]{0,63}`);
  }
  return role;
};

// `role:lead` -> 'lead'; anything else -> null. Does not validate the name.
export const roleFromTarget = (target) =>
  typeof target === 'string' && target.startsWith(ROLE_PREFIX) ? target.slice(ROLE_PREFIX.length) : null;

// The mailbox key mail for a role is stored under.
export const roleMailboxKey = (role) => `${ROLE_PREFIX}${validateRoleName(role)}`;

// How a host process was found, for the proofs that name the process ITSELF: the
// hook running under it (`self`), its own argv (`argv`), or the launcher that
// started it (`launch`). `created` (a window's creation time) names a window,
// not a process, so it is not here.
export const RESUME_PROOFS = new Set(['self', 'argv', 'launch']);

// Is this closed session running again? A proven resume is a beacon of the SAME
// session whose host process is verified to be the one recorded, was found by a
// proof in RESUME_PROOFS, and started strictly after the marker (wall clock, ms:
// the boot time plus the start ticks). A later tick is NOT proof: the process
// that sent the marker keeps ticking. Returns what proved it, or null.
export const resumeProof = (db, { sessionId, closed, probe = createProbe(), now = Date.now() } = {}) => {
  if (sessionId == null || !closed) return null;
  let best = null;
  for (const row of db.all('SELECT * FROM presence_beacons WHERE session_id = ?', String(sessionId))) {
    const b = presenceRowToBeacon(row);
    if (!RESUME_PROOFS.has(b.hostProof)) continue;
    if (!classifyBeacon(b, { now, probe }).verified) continue;
    const startMs = hostStartMs(b, probe);
    if (startMs == null || startMs <= Number(closed.ts)) continue;
    if (best == null || startMs > best.startMs) best = { hostProof: b.hostProof, pid: b.hostPid, startMs, closedTs: Number(closed.ts) };
  }
  return best;
};

// Closed -> Reopened, as a compare-and-set on the marker the proof was judged
// against: true only for the caller that changed the row (a newer marker, or
// another resume that got there first, leaves it unchanged). The refusal latch
// goes with it, so a later close says why again.
export const reopenSeat = (db, { sessionId, proof, now = Date.now() } = {}) => {
  if (sessionId == null || sessionId === '') throw new Error('reopenSeat needs a session id');
  if (!proof) throw new Error('reopenSeat needs the proof of the resume');
  const changed = Number(db.run(
    'UPDATE seat_closed SET reopened_at = ?, reopen_proof = ? WHERE session_id = ? AND ts = ? AND reopened_at IS NULL',
    Number(now), `${proof.hostProof}:${proof.pid}`, String(sessionId), Number(proof.closedTs),
  ).changes ?? 0) === 1;
  if (changed) db.run('DELETE FROM seat_claim_refusals WHERE session_id = ?', String(sessionId));
  return changed;
};

// One phrase for the notice both claim paths print when a claim reopened a seat.
export const describeReopen = (sessionId, reopened) =>
  `${sessionId} reopened after its LOKA-DONE at ${new Date(reopened.closedAt).toISOString()} (resumed process pid ${reopened.pid})`;

// A closed session's claim is refused unless a resume is proven; a proven one
// reopens the seat first, and the claim then goes through the same rules as any
// other. The returned holder carries `reopened` (the proof) when this claim did it.
//
// The whole claim is ONE write transaction (BEGIN IMMEDIATE): the reopen and the
// role row land together, so a marker recorded by another process cannot slip in
// between and leave a closed seat holding a role. The marker's own write waits
// for the claim, and then closes the seat and releases the role. A caller must
// not already be inside a transaction.
export const claimRole = (db, { role, sessionId, cwd = null, windowId = null, now = Date.now() } = {}) => {
  validateRoleName(role);
  if (sessionId == null || sessionId === '') throw new Error('claimRole needs a session id');
  return db.transaction(() => {
    let reopened = null;
    const closed = seatClosed(db, sessionId);
    if (closed) {
      const proof = resumeProof(db, { sessionId, closed, now });
      if (proof && reopenSeat(db, { sessionId, proof, now })) {
        reopened = { ...proof, closedAt: closed.ts };
      } else if (!(proof && seatClosed(db, sessionId) == null)) {
        // (A lost update that left the seat open is another resume of this session getting there first.)
        // The marker time is read from the row again: it is the row's, not the first read's.
        const marker = seatCloseRecord(db, sessionId) ?? closed;
        const e = new Error(`session ${sessionId} sent its LOKA-DONE marker at ${new Date(marker.ts).toISOString()} and is finished; it cannot claim role ${role} again; no process of this session that started after the marker is live, so a resume is not proven`);
        e.code = SEAT_CLOSED;
        e.closed = marker;
        throw e;
      }
    }
    db.run(
      `INSERT INTO seat_roles (role, session_id, cwd, window_id, claimed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (role) DO UPDATE SET
         session_id = excluded.session_id, cwd = excluded.cwd,
         window_id = excluded.window_id, claimed_at = excluded.claimed_at`,
      role, String(sessionId), cwd, windowId == null ? null : String(windowId), now,
    );
    return { ...roleHolder(db, role), ...(reopened ? { reopened } : {}) };
  });
};

// Give up a role. Only its holder may: returns {released: true} when this
// session held it, {released: false} when nobody did, and {holder} without
// changing anything when another session does.
export const releaseRole = (db, { role, sessionId } = {}) => {
  validateRoleName(role);
  if (sessionId == null || sessionId === '') throw new Error('releaseRole needs a session id');
  const held = roleHolder(db, role);
  if (held == null) return { released: false };
  if (held.session_id !== String(sessionId)) return { released: false, holder: held };
  db.run('DELETE FROM seat_roles WHERE role = ? AND session_id = ?', role, String(sessionId));
  return { released: true };
};

// The holder row {role, session_id, cwd, window_id, claimed_at}, or null.
export const roleHolder = (db, role) => db.get('SELECT * FROM seat_roles WHERE role = ?', role) ?? null;

export const rolesForSession = (db, sessionId) =>
  sessionId == null
    ? []
    : db.all('SELECT role FROM seat_roles WHERE session_id = ? ORDER BY role', String(sessionId)).map((r) => r.role);

// The roles a session holds, with their claim times: a close needs to tell a
// claim made before the LOKA-DONE marker (ended by it) from one made after
// (the seat working again).
export const roleClaimsForSession = (db, sessionId) =>
  sessionId == null
    ? []
    : db.all('SELECT role, cwd, window_id, claimed_at FROM seat_roles WHERE session_id = ? ORDER BY claimed_at, role', String(sessionId));

// The marker's rule, in the store: a finished session holds no role and cannot
// take one back until a resume is proven (resumeProof). Every role row for the
// session is deleted, whatever location it was claimed in, and the closure is
// recorded so claimRole refuses later. Returns what it ended.
//
// The close is monotonic in the marker's time. A marker at or before the row's
// own marker (record.ts) is that marker, or an older one, seen again (a replayed
// row, a close check on the marker that ended an earlier run): it ends nothing
// and leaves the row alone, reopened or not, so it can never rewind ts and let
// the process that sent a newer marker prove a resume against an older one. A
// later marker closes the seat (again) and clears reopened_at, even one stamped
// before the reopen but recorded after it: it is the row's marker that counts,
// not the reopen. The guard runs before the roles are deleted, and the upsert
// keeps the higher ts, so two closers that read the row before either wrote
// cannot rewind it either.
//
// Like claimRole, the whole close is ONE write transaction (BEGIN IMMEDIATE): the
// role delete and the closure land together, so a claim from the same session
// that another process commits between them (the first close of a session has no
// row to refuse it yet) waits for the close and is then judged against it. Inside a
// caller's transaction it joins that one (lib/store.mjs transaction), so a marker row
// and its close can commit together.
export const closeSeat = (db, { sessionId, markerId = null, now = Date.now() } = {}) => {
  if (sessionId == null || sessionId === '') throw new Error('closeSeat needs a session id');
  return db.transaction(() => {
    const record = seatCloseRecord(db, sessionId);
    if (record != null && Number(now) <= Number(record.ts)) {
      return { sessionId: String(sessionId), ended: [], ignored: true };
    }
    const ended = rolesForSession(db, sessionId);
    db.run('DELETE FROM seat_roles WHERE session_id = ?', String(sessionId));
    // (Every right-hand side reads the row as it was before this statement.)
    db.run(
      `INSERT INTO seat_closed (session_id, ts, marker_id, reopened_at, reopen_proof) VALUES (?, ?, ?, NULL, NULL)
       ON CONFLICT (session_id) DO UPDATE SET
         marker_id = CASE WHEN excluded.ts > seat_closed.ts THEN excluded.marker_id ELSE seat_closed.marker_id END,
         reopened_at = CASE WHEN excluded.ts > seat_closed.ts THEN NULL ELSE seat_closed.reopened_at END,
         reopen_proof = CASE WHEN excluded.ts > seat_closed.ts THEN NULL ELSE seat_closed.reopen_proof END,
         ts = MAX(seat_closed.ts, excluded.ts)`,
      String(sessionId), Number(now), markerId,
    );
    return { sessionId: String(sessionId), ended };
  });
};

// The raw closure row {session_id, ts, marker_id, reopened_at, reopen_proof}, or
// null: reopened or not.
export const seatCloseRecord = (db, sessionId) =>
  sessionId == null ? null : db.get('SELECT * FROM seat_closed WHERE session_id = ?', String(sessionId)) ?? null;

// The row of a seat that is closed now, or null: none, or one a resume reopened.
export const seatClosed = (db, sessionId) => {
  const row = seatCloseRecord(db, sessionId);
  return row && row.reopened_at == null ? row : null;
};

export const SEAT_CLOSED = 'SEAT_CLOSED';

// Record a refused AGENT_SEAT_ROLE claim. True only when this refusal is news:
// the prompt script for one prompt runs more than once (and every later prompt
// runs it again), so a repeat of the same role and reason must stay silent. A
// different role or reason replaces the row and is news again: the row is keyed
// by session, and a first refusal that stayed forever would hide the current
// holder from a launcher that reads it, and the seat's closure from the seat.
export const markClaimRefusal = (db, sessionId, { role, detail, now = Date.now() } = {}) =>
  Number(db.run(
    `INSERT INTO seat_claim_refusals (session_id, role, ts, detail) VALUES (?, ?, ?, ?)
     ON CONFLICT (session_id) DO UPDATE SET role = excluded.role, ts = excluded.ts, detail = excluded.detail
     WHERE seat_claim_refusals.role IS NOT excluded.role OR seat_claim_refusals.detail IS NOT excluded.detail`,
    String(sessionId), String(role), Number(now), String(detail),
  ).changes ?? 0) === 1;

// The same, newest claim first (ties by name): the role a session took last is the one it runs as.
export const rolesForSessionLatest = (db, sessionId) =>
  sessionId == null
    ? []
    : db.all('SELECT role FROM seat_roles WHERE session_id = ? ORDER BY claimed_at DESC, role', String(sessionId)).map((r) => r.role);

// Record that this session was shown the claim-role nudge. True only for the
// first caller: INSERT OR IGNORE is atomic, so hooks racing on one prompt
// cannot both nudge.
export const markNudged = (db, sessionId, now = Date.now()) =>
  Number(db.run('INSERT OR IGNORE INTO seat_nudges (session_id, nudged_at) VALUES (?, ?)', String(sessionId), now).changes ?? 0) === 1;

export const allRoleHolders = (db) => db.all('SELECT * FROM seat_roles ORDER BY role');

// Open the default store, run fn(db), close.
export const withRolesDb = (fn, dbPath = defaultStorePath()) => {
  const db = openStore(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
};

// Read-only variant: a store that does not exist yet has no roles, and a
// read must not create it (a session that never uses roles leaves no file).
export const readRolesDb = (fn, fallback, dbPath = defaultStorePath()) =>
  fs.existsSync(dbPath) ? withRolesDb(fn, dbPath) : fallback;
