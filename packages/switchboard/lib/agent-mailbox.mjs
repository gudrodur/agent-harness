// Agent mailbox store: file-backed inter-agent messages.
//
// One append-only JSONL file per recipient under MAILBOX_DIR. A message row is
// {id, ts, from, to, priority, text}; a consumer acknowledges with a delivery
// row {ack, ts, deliveredAs}. Per-recipient files avoid write contention and
// O_APPEND means no locking. Used by scripts/agent-send.mjs (the sender), the
// prompt hooks.
//
// Recipient identity is the presence identity already in presence.json (cwd
// plus session id). Readers find a session's mailbox by session id across ALL
// its keys, so a row addressed to a pre-move key still reaches a session
// whose cwd has since moved; mailbox files whose session is absent from
// presence are pruned by the sender, never read.
//
// Tests only: AGENT_SWITCHBOARD_MAILBOX_DIR (or the older AGENT_MAILBOX_DIR) points the store at a temp dir,
// AGENT_MAILBOX_PRESENCE_FILE points recipient resolution at a temp presence
// file, and AGENT_MAILBOX_KITTY replaces the `kitty` binary on PATH. The
// exported functions also take {dir} / {presenceFile} overrides for
// in-process use.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { AGENT_COMM_NAMES, PRESENCE_FILE, PRESENCE_STALE_MS, classifyBeacons, presenceRowToBeacon, switchboardDir } from './presence.mjs';

export { AGENT_COMM_NAMES };
import { kittyLs, kittyKnownDown, kittyDownMessage } from './kitty-ls.mjs';
import { isOpencodeSessionId } from './opencode-server.mjs';
import { defaultOpencodeDb, resolveWindowSession } from './opencode-client-session.mjs';
import { defaultStorePath, withRetriedStore, pruneRetention } from './store.mjs';
import { markerSessionFor } from './loka-marker.mjs';
import { sanitizeSessionId } from './session-id.mjs';
import {
  ROLE_PREFIX,
  SEAT_CLOSED,
  allRoleHolders,
  claimRole,
  closeSeat,
  describeReopen,
  markClaimRefusal,
  roleFromTarget,
  roleHolder,
  rolesForSession,
  validateRoleName,
  readRolesDb,
  withRolesDb,
  markNudged,
} from './seat-roles.mjs';
// The mailbox's key suffix and the marker's own suffix must agree; both use
// this one sanitizer (lib/session-id.mjs), so a marker row is recognised by
// the same key scan that finds a session's mail.
export { sanitizeSessionId };

export const MAILBOX_DIR =
  process.env.AGENT_SWITCHBOARD_MAILBOX_DIR ?? process.env.AGENT_MAILBOX_DIR ?? path.join(switchboardDir(), 'mailbox');

// Priorities the sender accepts; the consumer maps each to a delivery mode.
// `digest` is the hold-me-until-turn-end priority: a periodic record-only note
// the recipient drains at its turn end instead of mid-turn (partitionForDrain).
export const PRIORITIES = ['now', 'stop', 'idle', 'queue', 'digest'];

// How long a digest row may be held at a mid-turn drain point before it
// releases anyway (AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS, default 30 min; 0
// switches the hold off entirely — every digest row then releases at once).
// Invalid values fall back to the default, the tunable pattern used across
// the store (docs/configuration.md). The hold is a courtesy for seats in long
// turns, never a reason mail waits forever on a seat that never ends one.
export const DIGEST_MAX_HOLD_MS_DEFAULT = 30 * 60_000;
export const digestMaxHoldMs = (env = process.env) => {
  const raw = env?.AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS;
  if (raw == null || raw === '') return DIGEST_MAX_HOLD_MS_DEFAULT;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : DIGEST_MAX_HOLD_MS_DEFAULT;
};

// Drain points a consumer may name. tool/prompt/steer land while the
// recipient is working (mid-turn); stop/idle are its turn-end points.
export const DRAIN_POINTS = Object.freeze(['tool', 'prompt', 'steer', 'stop', 'idle']);

// Split one inbox read into what this drain may deliver now and what it must
// leave queued. `found` is readInbox's [{key, row}] shape (a bare row works
// too). A digest row younger than the max-hold is held only at a mid-turn
// point; turn-end points release everything, and so do an unknown point and
// a row whose timestamp does not parse — fail-open, mail is never lost by
// holding it. Held rows stay ordinary unacked rows: partitioning acks and
// withdraws nothing, so a held row survives a restart and reaches the next
// holder of a role queue like any other. Unlabeled rows are never held.
export const partitionForDrain = (found, point, { now = Date.now(), maxHoldMs = digestMaxHoldMs() } = {}) => {
  const deliver = [];
  const held = [];
  const midTurn = point === 'tool' || point === 'prompt' || point === 'steer';
  for (const entry of found ?? []) {
    const row = entry?.row ?? entry;
    if (!midTurn || row?.priority !== 'digest') {
      deliver.push(entry);
      continue;
    }
    const ts = Date.parse(row.ts ?? '');
    // Clamp at zero: a row stamped ahead of this clock counts as just-arrived
    // (age 0), so a switched-off hold (maxHoldMs 0) releases it at once per
    // the documented contract, and at the default max-hold it stays held
    // until turn end or ts + max-hold rather than expiring for its skew.
    const ageMs = Number.isFinite(ts) ? Math.max(0, now - ts) : Infinity;
    (ageMs < maxHoldMs ? held : deliver).push(entry);
  }
  return { deliver, held };
};

// Delivery labels consumers write in the ack row's deliveredAs. Closed set:
// prompt (mailbox-inject hook), tool (mailbox-tool hook), stop (mailbox-stop hook), mcp (read_inbox), typed (kitty fallback),
// api (the sender's own call to an OpenCode server, proven by reading the
// message back), steer / followUp / nextTurn (kept for rows written by earlier
// consumers; no remaining consumer writes them). ack() stays fail-open: an
// unknown label is still written, so a new consumer can never lose a message by
// naming a label this list does not know yet.
export const DELIVERED_AS = Object.freeze(['prompt', 'tool', 'stop', 'mcp', 'steer', 'followUp', 'nextTurn', 'typed', 'typedUnproven', 'api', 'apiUnproven']);

// SQLite backend (steps 1-2): an explicit {dir} override always means JSONL
// files (the path every existing test exercises). Without one, an explicit
// AGENT_SWITCHBOARD_DB wins and rows live in the store; otherwise the legacy
// pins (AGENT_MAILBOX_DIR, then AGENT_SWITCHBOARD_MAILBOX_DIR — the order the
// file backend always resolved) keep the file backend while set. The store's
// first open imports the legacy mailbox dir and presence file once and leaves
// them in place.
const legacyMailboxDirEnv = () => process.env.AGENT_MAILBOX_DIR ?? process.env.AGENT_SWITCHBOARD_MAILBOX_DIR ?? null;
const resolveMailboxDir = (dir) => dir ?? process.env.AGENT_MAILBOX_DIR ?? MAILBOX_DIR;
const useMailboxDb = (dir) =>
  dir === undefined && (process.env.AGENT_SWITCHBOARD_DB != null || legacyMailboxDirEnv() == null);
const usePresenceDb = (file) =>
  file === undefined && (process.env.AGENT_SWITCHBOARD_DB != null || legacyPresenceEnv() == null);
const legacyPresenceEnv = () =>
  process.env.AGENT_MAILBOX_PRESENCE_FILE ?? process.env.AGENT_SWITCHBOARD_PRESENCE_FILE ?? null;
const resolvePresenceFile = (file) => file ?? process.env.AGENT_MAILBOX_PRESENCE_FILE ?? PRESENCE_FILE;
// Null while the store backs the mailbox (hook seam: pass no {dir} then).
// An explicit AGENT_SWITCHBOARD_DB wins over the legacy pins; otherwise the
// legacy pins win while set, so today's machine keeps its file backend until
// the pins are lifted.
export const mailboxFileDir = () =>
  process.env.AGENT_SWITCHBOARD_DB != null ? null : legacyMailboxDirEnv();
// Import sources resolve at call time (never the import-time constants), so a
// temp HOME / temp pins in tests never read the live store.
const withMailboxDb = (fn) =>
  withRetriedStore(
    () => ({
      mailboxDir: legacyMailboxDirEnv() ?? path.join(switchboardDir(), 'mailbox'),
      presenceFile: legacyPresenceEnv() ?? path.join(switchboardDir(), 'presence.json'),
    }),
    fn,
  );
const dbReadRows = (store, key) =>
  store.all('SELECT row_json FROM mailbox_rows WHERE recipient_key = ? ORDER BY rowid', key).map((r) => JSON.parse(r.row_json));

// The session-id half of a mailbox key, sanitized the same way everywhere so
// the suffix scan below matches what recipientKey builds. Every key ends in
// `__<sanitized session id>`, which is what makes a session's mailbox
// findable after its cwd moves (EnterWorktree changes the cwd half, never
// the session id). The function itself lives in lib/session-id.mjs so the
// seat-close helpers can use it without importing this file (a cycle).

// Filesystem-safe and deterministic: the same session always maps to the same
// key from any caller. Leading '/' becomes '-', every other unsafe run '_'.
export const recipientKey = ({ cwd, sessionId }) => {
  const dir = String(cwd ?? '').replace(/\//g, '-').replace(/[^A-Za-z0-9._-]+/g, '_') || 'root';
  const sid = sanitizeSessionId(sessionId);
  return `${dir}__${sid}`;
};

// Every mailbox key belonging to one session — its pre-move key as well as
// any post-move ones. A directory scan per call is cheap (a handful of small
// files) and keeps the reader correct whatever the session's cwd does.
export const mailboxKeysForSession = (sessionId, { dir } = {}) => {
  if (useMailboxDb(dir)) {
    const suffix = `__${sanitizeSessionId(sessionId)}`;
    return withMailboxDb((store) =>
      store
        .all('SELECT DISTINCT recipient_key FROM mailbox_rows')
        .map((r) => r.recipient_key)
        .filter((k) => k.endsWith(suffix)),
    );
  }
  const suffix = `__${sanitizeSessionId(sessionId)}.jsonl`;
  let files = [];
  try {
    files = fs.readdirSync(resolveMailboxDir(dir)).filter((f) => f.endsWith(suffix));
  } catch {
    return [];
  }
  return files.map((f) => f.slice(0, -'.jsonl'.length));
};
// Every unacked row addressed to any of this session's keys, each tagged with
// the key file it came from so the consumer acks in the right file. This is
// why a sender addressing the pre-move key still reaches a moved session.
export const readUnackedBySession = (sessionId, { dir } = {}) => {
  const out = [];
  for (const key of mailboxKeysForSession(sessionId, { dir })) {
    for (const row of readUnacked(key, { dir })) out.push({ key, row });
  }
  return out;
};
export const mailboxPath = (key, { dir } = {}) => {
  if (useMailboxDb(dir)) return defaultStorePath();
  return path.join(resolveMailboxDir(dir), `${key}.jsonl`);
};

// Where readPresenceBeacons reads: the store, or the file a legacy pin names.
export const presenceSource = ({ presenceFile: file } = {}) =>
  (usePresenceDb(file) ? defaultStorePath() : resolvePresenceFile(file));

// A fresh row, or one that lost its window to a newer occupant but is still
// inside the TTL: both stay reachable by their own mailbox key.
const isFreshRow = (b) => b.state === 'fresh' || (b.state === 'superseded' && b.base === 'fresh');

// Presence beacons with the liveness verdict the reader needs on each row
// (`state`, `verified`, `unknown`, `consumer`; see classifyBeacon in
// presence.mjs). Raw rows keep the `mailbox` consumer flag the hooks set and
// the sessionId the key needs. Without includeStale only fresh rows come
// back; with it every row does, dead ones included, so a resolver can tell
// "no beacon ever" from "its beacon aged out" (a supervisor idle past the
// presence window is parked, not gone).
export const readPresenceBeacons = ({ presenceFile: file, now = Date.now(), includeStale = false } = {}) => {
  let raw;
  if (usePresenceDb(file)) {
    raw = withMailboxDb((store) => store.all('SELECT * FROM presence_beacons').map(presenceRowToBeacon));
  } else {
    try {
      const parsed = JSON.parse(fs.readFileSync(resolvePresenceFile(file), 'utf-8'));
      raw = parsed && Array.isArray(parsed.beacons) ? parsed.beacons : [];
    } catch {
      return [];
    }
  }
  const all = classifyBeacons(raw, { now });
  return includeStale ? all : all.filter(isFreshRow);
};
// kitty's created_at is nanoseconds past 2^53, which lib/kitty-ls.mjs keeps as
// an exact-text JSON object; a rounded double is plenty for comparing instants.
const nsNumber = (v) => {
  try {
    return Number(v !== null && typeof v === 'object' ? JSON.stringify(v) : v) || 0;
  } catch {
    return 0;
  }
};
// .tabs[].windows[] only — tab ids and window ids share one number space
// (see lib/kitty-ls.mjs), so a whole-JSON grep would match a tab. `match`
// (`id:N`) reads that one window; `fresh` refuses a cached listing.
export const kittyWindows = ({ fresh = false, match } = {}) => {
  const parsed = kittyLs({ fresh, match });
  if (parsed == null) return [];
  const wins = [];
  for (const osEntry of parsed ?? []) {
    for (const tab of osEntry?.tabs ?? []) {
      for (const w of tab?.windows ?? []) {
        if (typeof w?.id !== 'number') continue;
        wins.push({ id: w.id, title: w.title ?? '', tabTitle: tab?.title ?? '', pid: w.pid ?? null, cwd: w.cwd ?? null, foreground: w.foreground_processes ?? [], createdAtNs: nsNumber(w.created_at) });
      }
    }
  }
  return wins;
};

// The command names that count as an agent live in presence.mjs (the host
// probe uses them too).

// ONE /proc scan: the set of kitty window ids that run an agent process (comm
// is one of AGENT_COMM_NAMES and its environ holds KITTY_WINDOW_ID=<id>).
// Mirrors the companion repo's kittyWindowLive check, but for every window at once.
// AGENT_MAILBOX_PROC_DIR replaces /proc (tests only).
// null when procDir cannot be read: "could not tell" is not "running".
export const agentWindowIds = ({ procDir = process.env.AGENT_MAILBOX_PROC_DIR ?? '/proc', names = AGENT_COMM_NAMES } = {}) => {
  let entries;
  try {
    entries = fs.readdirSync(procDir);
  } catch {
    return null;
  }
  const ids = new Set();
  for (const ent of entries) {
    if (!/^\d+$/.test(ent)) continue;
    try {
      if (!names.includes(fs.readFileSync(path.join(procDir, ent, 'comm'), 'utf-8').trim())) continue;
      for (const kv of fs.readFileSync(path.join(procDir, ent, 'environ'), 'utf-8').split('\0')) {
        const m = /^KITTY_WINDOW_ID=(\d+)$/.exec(kv);
        if (m) ids.add(Number(m[1]));
      }
    } catch {
      // Exited, or another user's process: not evidence either way.
    }
  }
  return ids;
};

// Idle seats: a row past the presence TTL that is parked, not gone, so it stays
// listed and addressable. Two kinds:
//   idle-live    its host identity matched a live process (verified); no window
//                or /proc scan is needed, the identity is the proof;
//   legacy-idle  a row written before host identities, with no pid: kept only
//                while its kitty window still exists, still runs an agent, and
//                names the same cwd (a window whose agent exited leaves a bare
//                shell; typing into it is the unsafe direction). A closed
//                window, a shell-only window, an unreadable /proc or a window
//                on another tree is not an idle seat.
// A row that lost its window to a newer or verified occupant is superseded and
// never idle. Each result carries idleMs. `wins` and `agentWindows` (Set of
// window ids, or null for "unreadable") are injectable; each is read only when
// a legacy row is a candidate, and /proc is scanned once per call.
const idleOf = (all, { now = Date.now(), wins = null, agentWindows = undefined } = {}) => {
  const cands = all.filter((b) =>
    b.state === 'idle-live' ||
    (b.state === 'legacy-idle' && b.windowId != null) ||
    // A modern writer with no host bound: the row is past the freshness TTL,
    // but the process that drains its mailbox still runs. Its key must reach
    // it (#3476). It has no verifiable window, so seatedBeacons keeps it out
    // of window resolution.
    (b.state === 'stale' && b.writerLive === true));
  if (cands.length === 0) return [];
  let parked = null;
  if (cands.some((b) => b.state === 'legacy-idle')) {
    const running = agentWindows === undefined ? agentWindowIds() : agentWindows;
    if (running != null) {
      const byId = new Map((wins ?? kittyWindows()).map((w) => [w.id, w.cwd ?? null]));
      // A legacy-idle row names no host identity, so its window claim is the
      // only evidence it has; the window must at least agree on the tree. A
      // row whose cwd is not the window's cwd is another tab's seat, or a row
      // whose window an older writer froze, and never this window's (#3476:
      // four rows from 2026-11-23 answered one window that way, with a session
      // id no harness mints).
      parked = (b) =>
        byId.has(Number(b.windowId)) &&
        running.has(Number(b.windowId)) &&
        byId.get(Number(b.windowId)) === b.cwd;
    }
  }
  return cands
    .filter((b) => b.state === 'idle-live' || b.state === 'stale' || (parked != null && parked(b)))
    .map((b) => ({ ...b, idleMs: now - Date.parse(b.lastTick) }));
};
export const idleBeacons = ({ presenceFile, now = Date.now(), wins = null, agentWindows = undefined } = {}) =>
  idleOf(readPresenceBeacons({ presenceFile, now, includeStale: true }), { now, wins, agentWindows });
const idleMinutes = (b) => Math.max(1, Math.round(b.idleMs / 60_000));

// Every row a sender can reach: the fresh ones (a fresh row that lost its
// window stays reachable by its own key) and the parked ones, each parked row
// carrying idleMs. Dead, stale and unparked rows are not reachable. The
// verified idle-live rows need no window or /proc check, so `base` is free;
// the legacy parked rows need one (kitty ls plus a /proc scan), so `full()`
// pays for it only when a target could be one of them, and only once.
const reachableBeacons = ({ presenceFile, now = Date.now() } = {}) => {
  const all = readPresenceBeacons({ presenceFile, now, includeStale: true });
  const base = [...all.filter(isFreshRow), ...idleOf(all.filter((b) => b.state !== 'legacy-idle'), { now })];
  let full = null;
  return {
    base,
    full: () => (full ??= [...base, ...idleOf(all.filter((b) => b.state === 'legacy-idle'), { now })]),
  };
};
// The rows that hold a window: the superseded lost it to another occupant,
// and a stale row has no verifiable claim left (only its mailbox key answers).
const seatedBeacons = (beacons) => beacons.filter((b) => b.state !== 'superseded' && b.state !== 'stale');

// Live beacons sharing a window's cwd — the fallback candidates for a window
// id or title target when no beacon recorded the window's own id (see
// beaconsForWindowId). A shared cwd means candidates, never an answer. A
// beacon that recorded a different window id lives in that window and is no
// candidate here: when this window's own beacon had aged out, the cwd join
// delivered to the seat next door (seen 2026-10-27).
const beaconsForWindow = (beacons, win) =>
  beacons.filter((b) => b.cwd === win.cwd && (b.windowId == null || Number(b.windowId) === win.id));

// Beacons whose session recorded this window's id (mailbox-inject stores
// KITTY_WINDOW_ID in the beacon each turn). An exact window-id join beats the
// cwd join below: two sessions sharing one cwd live in different windows, so
// the window id names the recipient and the cwd cannot. Beacons that predate
// the windowId field (older sessions) carry none and fall through
// to the cwd join.
const beaconsForWindowId = (beacons, win) =>
  beacons.filter((b) => b.windowId != null && Number(b.windowId) === win.id);

// The session an OpenCode client's argv names, when neither a beacon nor a store
// row answers for it: `opencode --session ses_...` survives a reboot's parked
// beacon, so it can still name the mailbox key a sender should use. It never
// makes the window addressable by itself.
const sessionFromWindowArgv = (win) => {
  const procs = [
    ...(Array.isArray(win?.foreground_processes) ? win.foreground_processes : []),
    ...(Array.isArray(win?.foreground) ? win.foreground : []),
  ];
  for (const p of procs) {
    const argv = Array.isArray(p?.cmdline)
      ? p.cmdline
      : typeof p?.cmdline === 'string' ? p.cmdline.trim().split(/\s+/) : [];
    for (let i = 0; i < argv.length; i += 1) {
      if (isOpencodeSessionId(argv[i])) return argv[i];
      if ((argv[i] === '--session' || argv[i] === '-s') && isOpencodeSessionId(argv[i + 1])) return argv[i + 1];
    }
  }
  return null;
};

// A `window:N` target names a window that exists but holds no reachable
// consumer. Refuse it in ONE line that says where the message can go: the
// mailbox key its process names, else the mailbox-key route. A resumed seat's
// beacon carries no window id, so the candidate listing is no help there.
const windowNoConsumerRefusal = (win, err) => {
  let proven = null;
  try {
    proven = resolveWindowSession(win, { dbPath: defaultOpencodeDb() })?.id ?? null;
  } catch { /* an unreadable store proves nothing, but the argv may still name the session */ }
  const sessionId = proven ?? sessionFromWindowArgv(win);
  const key = sessionId ? recipientKey({ cwd: win.cwd, sessionId }) : null;
  const why = err?.code === 'mailbox-stale'
    ? 'its presence beacon is stale (the consumer is parked or gone)'
    : err?.code === 'opencode-session-unproven'
      ? 'its session cannot be proven'
      : 'it has no live presence beacon';
  return resErr(
    // A distinct code: this refusal is the answer for `window:N`, so agent-send
    // prints it rather than falling through to typing into the window.
    'window-no-consumer',
    `window ${win.id} cannot take the message: ${why}; ${key
      ? `send by mailbox key instead: --to ${key}`
      : 'send by mailbox key instead (agent-send --who --json lists them)'}`,
  );
};

// A beacon is the sender's own when the session id matches. The cwd is
// deliberately NOT part of the comparison: after EnterWorktree the sender's
// cwd has moved but its session id has not. A null sender session id (a
// caller that does not know who it is) excludes nothing. The sender's kitty
// window id excludes too, so targeting the sender's own window never delivers
// to the cwd-sharer next door.
const isSenderBeacon = (b, sender) =>
  (sender?.sessionId != null && b.sessionId === sender.sessionId) ||
  (sender?.windowId != null && b.windowId != null && Number(b.windowId) === sender.windowId);

// Collapse candidates that share one sessionId into one. A worktree subagent
// writes a second beacon under its own cwd with the parent's sessionId, which
// is still ONE recipient: every consumer drains by session id
// (readUnackedBySession), so a row addressed to any of that session's keys is
// delivered and acked. The kept beacon is one with a live consumer (the
// classifier's verdict: the flag and, for an out-of-band writer, that writer
// still running; its hasConsumer decides queue vs kitty fallback), then the
// newest lastTick.
// Beacons with no session id never collapse: 'anon' is not an identity. Two
// DIFFERENT session ids stay separate candidates and stay ambiguous.
const liveConsumer = (b) => (b.consumer ?? b.mailbox === true) === true;
const beaconRank = (b) => [liveConsumer(b) ? 1 : 0, String(b.lastTick ?? '')];
// Every consumer drains by session id, so one row with a live consumer makes
// each of that session's keys reachable, whichever row a pick landed on.
const sessionHasConsumer = (beacon, pool) =>
  liveConsumer(beacon) || (beacon.sessionId != null && pool.some((b) => b.sessionId === beacon.sessionId && liveConsumer(b)));
const outranks = (a, b) => {
  const [ma, ta] = beaconRank(a);
  const [mb, tb] = beaconRank(b);
  return ma !== mb ? ma > mb : ta > tb;
};
const collapseSameSession = (list) => {
  if (list.length <= 1) return list;
  const kept = new Map();
  const loose = [];
  for (const b of list) {
    if (b.sessionId == null || b.sessionId === '') { loose.push(b); continue; }
    const sid = sanitizeSessionId(b.sessionId);
    const cur = kept.get(sid);
    if (!cur || outranks(b, cur)) kept.set(sid, b);
  }
  return [...kept.values(), ...loose];
};

const recipientOf = (beacon, windowId) => ({
  key: recipientKey({ cwd: beacon.cwd, sessionId: beacon.sessionId }),
  cwd: beacon.cwd,
  sessionId: beacon.sessionId ?? null,
  windowId,
  beaconWindowId: beacon.windowId != null ? Number(beacon.windowId) : null,
  // The seat's own client process when its beacon names one: a `--standalone`
  // tab runs a private server, and this is where that server's port is found
  // from (lib/opencode-server.mjs discoverServerUrls). The host identity is
  // the client an OpenCode seat records; a legacy row may name only `pid`.
  pid: [beacon.hostPid, beacon.pid].map(Number).find((p) => Number.isInteger(p) && p > 0) ?? null,
  // The classifier's verdict: the mailbox flag AND, where the row names an
  // out-of-band writer, that writer still being the recorded process.
  hasConsumer: liveConsumer(beacon),
  // A poller with no composer: agent-send queues for it and never types.
  mailboxOnly: beacon.mailboxOnly === true,
  // A parked seat: agent-send says so and types to wake it.
  ...(beacon.idleMs != null ? { idleMinutes: idleMinutes(beacon) } : {}),
});

const resErr = (code, msg) => Object.assign(new Error(msg), { code });

// A session addressed by its OpenCode id: its beacon when one is live, else a
// recipient made of the id alone. The mailbox key of a beaconless session is
// only a name for the closed delivery row; nothing reads it.
const recipientForOpencodeSession = (beacons, sessionId, { windowId = null, cwd = null, sender = null } = {}) => {
  const own = collapseSameSession(beacons.filter((b) => b.sessionId === sessionId));
  if (own.length === 1) {
    if (isSenderBeacon(own[0], sender)) {
      throw resErr('mailbox-self', `session ${sessionId} is the sender itself — pass the recipient's mailbox key, or use kitty-send.sh for windows without a mailbox consumer`);
    }
    return recipientOf(own[0], windowId);
  }
  if (own.length > 1) {
    const keys = own.map((b) => recipientKey({ cwd: b.cwd, sessionId: b.sessionId })).join(', ');
    throw resErr('mailbox-ambiguous', `session ${sessionId} matches ${own.length} live beacons (${keys}) — pass the recipient's mailbox key instead`);
  }
  if (sender?.sessionId != null && sender.sessionId === sessionId) {
    throw resErr('mailbox-self', `session ${sessionId} is the sender itself`);
  }
  return {
    key: recipientKey({ cwd, sessionId }),
    cwd,
    sessionId,
    windowId,
    beaconWindowId: null,
    pid: null,
    hasConsumer: false,
    mailboxOnly: false,
    // No beacon, so no mailbox consumer and no seat to type into by this id:
    // only its server can deliver (a window target keeps its typed fallback).
    beaconless: true,
  };
};

const resolveWindowRecipient = (beacons, win, sender, { presenceFile: file } = {}) => {
  // The window's own OpenCode client is the proof of its session. Several
  // clients can share one server and one directory, so neither a beacon joined
  // by directory nor the newest session there says which one this window runs
  // (2026-11-29: notes for two windows were posted to a third's session). A
  // client whose session cannot be proven is refused here, never guessed.
  const proof = resolveWindowSession(win, { dbPath: defaultOpencodeDb() });
  if (proof.client && !proof.unreadable) {
    if (!proof.id) {
      throw resErr(
        'opencode-session-unproven',
        `window ${win.id} runs an OpenCode client whose session cannot be proven (${proof.reason}: ${proof.why}); nothing was sent — ` +
        `address the session by its id (--to ses_...) or restart the client with --session`,
      );
    }
    return recipientForOpencodeSession(beacons, proof.id, { windowId: win.id, cwd: win.cwd, sender });
  }
  // Exact join first: the beacon recorded in this window. Exactly one other
  // session there delivers even when the cwd is shared (a window
  // matched 2 live sessions on one cwd and was unaddressable by window id).
  const exactAll = beaconsForWindowId(beacons, win).filter((b) => !isSenderBeacon(b, sender));
  const exact = collapseSameSession(exactAll);
  if (exact.length === 1) return recipientOf(exact[0], win.id);
  if (exact.length > 1) {
    const keys = exact.map((b) => recipientKey({ cwd: b.cwd, sessionId: b.sessionId })).join(', ');
    throw resErr(
      'mailbox-ambiguous',
      `window ${win.id} matches ${exact.length} live sessions (${keys}) — pass the recipient's mailbox key instead`,
    );
  }
  if (beaconsForWindowId(beacons, win).length > 0) {
    throw resErr(
      'mailbox-self',
      `window ${win.id} resolves to the sender itself — pass the recipient's mailbox key, ` +
      `or use kitty-send.sh for windows without a mailbox consumer`,
    );
  }
  const same = beaconsForWindow(beacons, win);
  if (same.length === 0) {
    // No candidate. Before giving up, ask whether a beacon aged out: a seat
    // past the presence window with no proof of its host is stale, and the
    // sender should hear that. A row that lost its window to another
    // occupant is not a candidate; a row whose host is gone is reported the
    // same way, with its own reason.
    const raw = readPresenceBeacons({ presenceFile: file, includeStale: true });
    const aged = raw.filter((b) => !isSenderBeacon(b, sender) && b.state !== 'superseded' &&
      (beaconsForWindowId([b], win).length > 0 || beaconsForWindow([b], win).length > 0));
    if (aged.length > 0) {
      const tick = Date.parse(aged[0].lastTick);
      const ago = Number.isFinite(tick) ? `${Math.round((Date.now() - tick) / 1000)}s ago` : 'at an unreadable time';
      const why = Number.isFinite(tick) && Date.now() - tick < PRESENCE_STALE_MS ? 'its host process is gone' : 'past the presence window';
      throw Object.assign(resErr(
        'mailbox-stale',
        `window ${win.id} has no LIVE presence beacon (last tick ${aged[0].lastTick ?? 'unknown'}, ${ago} — ${why}); its consumer is parked or gone`,
      ), { mailboxOnly: aged[0].mailboxOnly === true, key: recipientKey({ cwd: aged[0].cwd, sessionId: aged[0].sessionId }) });
    }
    throw resErr('mailbox-no-beacon', `window ${win.id} has no live presence beacon`);
  }
  const othersAll = same.filter((b) => !isSenderBeacon(b, sender));
  const others = collapseSameSession(othersAll);
  if (others.length === 1) return recipientOf(others[0], win.id);
  if (others.length === 0) {
    throw resErr(
      'mailbox-self',
      `window ${win.id} resolves to the sender itself — pass the recipient's mailbox key, ` +
      `or use kitty-send.sh for windows without a mailbox consumer`,
    );
  }
  const keys = others.map((b) => recipientKey({ cwd: b.cwd, sessionId: b.sessionId })).join(', ');
  throw resErr(
    'mailbox-ambiguous',
    `window ${win.id} matches ${others.length} live sessions (${keys}) — pass the recipient's mailbox key instead`,
  );
};
// Resolve a --to target to a recipient. Accepts `role:<name>` (a seat role:
// the live holder's mailbox, else the role's own queue; see
// resolveRoleRecipient), a mailbox key, a kitty window
// id, or a title substring matching exactly one window (window or tab title,
// mirroring kitty-send.sh). A window id resolves by the window id the
// recipient session recorded in its beacon (KITTY_WINDOW_ID); only beacons
// that predate the field fall back to the cwd join. A mailbox key is an
// explicit address: it resolves even when it names the sender itself — and
// even when the key is STALE, i.e. its cwd half predates an EnterWorktree
// move: the session id never moves, so a key whose `__<sid>` suffix matches
// exactly one live beacon resolves to that beacon's CURRENT key. A window id
// or title that cannot be mapped to exactly one OTHER session is an error
// that lists the candidates, never a guess — sending to the wrong agent is
// worse than not sending.
// Pass the sender ({senderSessionId, senderCwd, senderWindowId}) whenever the
// caller knows who it is; without it no exclusion is possible and a shared cwd
// stays ambiguous-or-wrong. senderWindowId is the sender's KITTY_WINDOW_ID.
export const resolveRecipient = (target, { presenceFile: file, senderSessionId = null, senderCwd = null, senderWindowId = null } = {}) => {
  const sender = senderSessionId != null || senderWindowId != null ? { sessionId: senderSessionId, cwd: senderCwd, windowId: senderWindowId } : null;
  const reach = reachableBeacons({ presenceFile: file });
  // `window:N` is how a seat's launch is described and what a person types.
  // Accept it as the window id, and remember it was explicit: a miss is a
  // refusal that names the mailbox key, not a candidate listing.
  const windowTarget = /^window:(\d+)$/i.exec(String(target));
  const explicitWindow = windowTarget ? Number(windowTarget[1]) : null;
  if (explicitWindow != null) target = String(explicitWindow);
  const roleName = roleFromTarget(target);
  if (roleName != null) return resolveRoleRecipient(roleName, reach);
  // A bare OpenCode session id addresses that session whether or not it has a
  // presence beacon (a resumed session has none until its first turn).
  if (isOpencodeSessionId(target)) return recipientForOpencodeSession(reach.full(), target, { sender });
  // A mailbox key never needs the window check unless no verified or fresh
  // row answers it: only then is a legacy parked row a candidate.
  const keyHit = reach.base.find((b) => recipientKey({ cwd: b.cwd, sessionId: b.sessionId }) === target);
  if (keyHit) return { ...recipientOf(keyHit, null), hasConsumer: sessionHasConsumer(keyHit, reach.base) };

  if (typeof target === 'string' && target.includes('__')) {
    const sid = target.slice(target.lastIndexOf('__') + 2);
    const ofSession = (list) => collapseSameSession(list.filter((b) => sanitizeSessionId(b.sessionId) === sid));
    let sameSession = ofSession(reach.base);
    if (sameSession.length === 0) sameSession = ofSession(reach.full());
    if (sameSession.length === 1) return recipientOf(sameSession[0], null);
    if (sameSession.length > 1) {
      const keys = sameSession.map((b) => recipientKey({ cwd: b.cwd, sessionId: b.sessionId })).join(', ');
      throw resErr(
        'mailbox-ambiguous',
        `mailbox key '${target}' matches ${sameSession.length} live sessions (${keys}) — pass the recipient's current mailbox key instead`,
      );
    }
    throw new Error(`no live session for mailbox key '${target}' — its presence beacon is stale or gone`);
  }

  const beacons = reach.full();
  // A numeric target reads only that window, a cached answer allowed (a gone
  // window is never served from cache); a title is matched against a fresh
  // listing of every window.
  const numeric = /^\d+$/.test(String(target));
  const wins = numeric ? kittyWindows({ match: `id:${target}` }) : kittyWindows({ fresh: true });
  // An unreadable window list is not "no such window": say which, so the
  // sender can reach for another channel instead of reporting a missing seat.
  if (wins.length === 0 && kittyKnownDown()) {
    throw resErr('kitty-unreachable', `kitty remote control is not answering, so window '${target}' cannot be looked up: ${kittyDownMessage()}`);
  }
  if (numeric) {
    const win = wins.find((w) => w.id === Number(target));
    // The hint names the live seats, so it needs every window, not the one read.
    if (!win) throw new Error(`no kitty window with id ${target}${seatHint(beacons, kittyWindows(), sender)}`);
    if (explicitWindow != null) {
      try {
        return resolveWindowRecipient(seatedBeacons(beacons), win, sender, { presenceFile: file });
      } catch (err) {
        // An ambiguous window already lists its keys; the no-consumer cases
        // become one line naming where the message can go.
        if (err?.code === 'mailbox-ambiguous' || err?.code === 'mailbox-self') throw err;
        throw windowNoConsumerRefusal(win, err);
      }
    }
    return resolveWindowRecipient(seatedBeacons(beacons), win, sender, { presenceFile: file });
  }

  let matches = wins.filter((w) => w.title.includes(target) || w.tabTitle.includes(target));
  // A slot name (`w<N>`) is the whole `w<N>:` token a seat's title starts with, so it
  // must not also match a longer slot with the same leading digits (#2831): an exact slot match wins.
  if (/^w\d+$/.test(target)) {
    const slot = matches.filter((w) => w.title.startsWith(`${target}:`) || w.tabTitle.startsWith(`${target}:`));
    if (slot.length) matches = slot;
  }
  if (matches.length === 0) throw new Error(`no kitty window matches '${target}'${seatHint(beacons, wins, sender)}`);
  if (new Set(matches.map((w) => w.id)).size > 1) {
    const ids = matches.map((w) => w.id).join(', ');
    throw new Error(`ambiguous target '${target}' matches windows ${ids} — pass the window id instead`);
  }
  return resolveWindowRecipient(seatedBeacons(beacons), matches[0], sender, { presenceFile: file });
};

// ---- Seat roles -----------------------------------------------------------

// Holder lookup that never throws: an unreadable store reads as "no roles",
// the way presence reads as "nobody here".
const readRoleHolders = () => {
  try {
    return readRolesDb((db) => allRoleHolders(db), []);
  } catch {
    return [];
  }
};

// role:<name> -> the holder's current mailbox, or the role's own queue. A
// live holder (non-stale beacon for its session id) resolves exactly as that
// session's mailbox key would. No holder, or a holder whose beacon is gone,
// resolves to the key `role:<name>` with queuedForRole set: the row waits
// there for the next session to claim the role. That is a queue, not an error.
const resolveRoleRecipient = (name, reach) => {
  validateRoleName(name);
  const key = `${ROLE_PREFIX}${name}`;
  let holder = null;
  try {
    holder = readRolesDb((db) => roleHolder(db, name), null);
  } catch {
    holder = null;
  }
  // The holder's fresh and verified rows first; a legacy parked row only
  // when nothing else of the holder's answers.
  const ofHolder = (list) => (holder ? list.filter((b) => b.sessionId === holder.session_id) : []);
  let mine = ofHolder(reach.base);
  if (mine.length === 0) mine = ofHolder(reach.full());
  if (mine.length > 0) {
    // A fresh row beats a parked one. A holder parked past the TTL with its
    // host still there is idle, not gone: it resolves to its own mailbox with
    // idleMinutes set (a kitty wake, or a drain when its writer still lives)
    // instead of queueing for a next holder.
    const fresh = mine.filter((b) => b.idleMs == null);
    const pool = fresh.length > 0 ? fresh : mine;
    // A row with a live consumer first (the claimed cwd's, else the newest):
    // a plugin seat's tool hooks write a newer row per tree without one, and
    // picking that one bounced every send while the seat drained fine.
    const newest = (list) => [...list].sort((a, b) => String(b.lastTick).localeCompare(String(a.lastTick)))[0];
    const live = pool.filter(liveConsumer);
    const best =
      live.find((b) => b.cwd === holder.cwd) ?? newest(live) ??
      pool.find((b) => b.cwd === holder.cwd) ?? newest(pool);
    return { ...recipientOf(best, null), role: name };
  }
  return {
    key,
    cwd: null,
    sessionId: null,
    windowId: null,
    beaconWindowId: null,
    hasConsumer: true,
    role: name,
    queuedForRole: true,
    holderSessionId: holder?.session_id ?? null,
  };
};

// Unacked rows queued under role:<name> for each given role, tagged with the
// key they came from so the consumer acks in the right place.
export const readUnackedByRoles = (roles, { dir } = {}) => {
  const out = [];
  for (const role of roles) {
    const key = `${ROLE_PREFIX}${role}`;
    for (const row of readUnacked(key, { dir })) out.push({ key, row });
  }
  return out;
};

// The ONE inbox reader every consumer uses (Claude hook, Codex hook, --read,
// opencode, MCP read_inbox): the session's own keys plus the queues of the
// roles it holds, so role-queued mail reaches the holder whatever its runtime.
export const readInbox = (sessionId, opts = {}) => [
  ...readUnackedBySession(sessionId, opts),
  ...readUnackedByRoles(rolesHeldBy(sessionId), opts),
];

export const rolesHeldBy = (sessionId) => {
  if (sessionId == null) return [];
  try {
    return readRolesDb((db) => rolesForSession(db, sessionId), []);
  } catch {
    return [];
  }
};

// AGENT_SEAT_ROLE names the role a launcher wants this session to hold. The
// claim happens on the first prompt and only when the role is free or its
// holder is not live: a session that was replaced keeps the variable in its
// environment, and must not take the role back from its successor on every
// prompt. Taking a LIVE holder's role is a deliberate `--claim-role`.
// Returns the role claimed, or null.
// The ONE live-holder check: the role's holder row when its session has a live
// beacon and is not `sessionId`, else null. A dead or absent holder reads as
// free. Shared by claimRoleFromEnv (declines) and agent-send --claim-role
// (refuses unless --take-over).
// `includeIdle` also counts a parked holder whose host identity was VERIFIED
// (idle-live); a legacy or unknown row never counts, so a notice is never
// parked in a role queue on weak evidence. Claim paths keep the default: an
// idle holder's role can be taken.
export const liveRoleHolder = (db, role, { sessionId = null, presenceFile, includeIdle = false } = {}) => {
  const held = roleHolder(db, role);
  if (!held || held.session_id === String(sessionId)) return null;
  const beacons = readPresenceBeacons({ presenceFile, includeStale: includeIdle })
    .filter((b) => b.sessionId === held.session_id)
    .filter((b) => isFreshRow(b) || (includeIdle && b.state === 'idle-live' && b.verified === true));
  return beacons.length > 0 ? { ...held, beacon: beacons.find((b) => b.windowId != null) ?? beacons[0] } : null;
};

// Claim the role this session was launched with (AGENT_SEAT_ROLE) on its first
// prompt, and say what became of it. `outcome` is one of:
//   claimed       the role is now this session's
//   already-held  it already was
//   held-by-other a live seat holds it; nothing changed (`holder` names its
//                 session and window)
//   invalid-name  the role name is not a role name
//   seat-closed   the session sent its LOKA-DONE marker and no resume is proven
//   store-error   the store could not be read or written (`detail` is its message)
//   no-role       no role was asked for, or there is no session to claim for
// Every outcome that leaves the session without its role carries a `detail`
// line and prints it once on stderr (`[mailbox] AGENT_SEAT_ROLE <role> was not
// claimed: ...`). The refusals are also recorded per session
// (seat_claim_refusals), so a launcher can read why a seat it started has no
// role; a store error cannot be recorded in the store that failed, so it
// prints every time. A claim that lands clears an earlier refusal.
export const claimRoleOutcomeFromEnv = ({ sessionId, cwd = null, windowId = null, role = process.env.AGENT_SEAT_ROLE, presenceFile, stderr = process.stderr } = {}) => {
  if (!role || sessionId == null) return { outcome: 'no-role', role: role || null };
  const say = (detail) => stderr.write(`[mailbox] AGENT_SEAT_ROLE ${role} was not claimed: ${detail}\n`);
  // The refusal the session has not been told about yet is printed; a repeat of the same prompt is not.
  const refuse = (db, outcome, detail, extra = {}) => {
    if (markClaimRefusal(db, sessionId, { role, detail })) say(detail);
    return { outcome, role, detail, ...extra };
  };
  try {
    validateRoleName(role);
  } catch (e) {
    try {
      return withRolesDb((db) => refuse(db, 'invalid-name', e.message));
    } catch {
      say(e.message);
      return { outcome: 'invalid-name', role, detail: e.message };
    }
  }
  try {
    return withRolesDb((db) => {
      if (roleHolder(db, role)?.session_id === String(sessionId)) return { outcome: 'already-held', role };
      const live = liveRoleHolder(db, role, { sessionId, presenceFile });
      if (live) {
        const window = live.window_id ?? live.beacon?.windowId ?? null;
        return refuse(db, 'held-by-other', `role ${role} is held by live window ${window ?? '(unknown)'} (session ${live.session_id})`, { holder: { session: live.session_id, window } });
      }
      try {
        const held = claimRole(db, { role, sessionId, cwd, windowId });
        db.run('DELETE FROM seat_claim_refusals WHERE session_id = ?', String(sessionId));
        if (held.reopened) stderr.write(`[mailbox] AGENT_SEAT_ROLE ${role} claimed: ${describeReopen(sessionId, held.reopened)}\n`);
      } catch (e) {
        if (e?.code !== SEAT_CLOSED) throw e;
        return refuse(db, 'seat-closed', e.message);
      }
      return { outcome: 'claimed', role };
    });
  } catch (e) {
    const detail = `the role store failed: ${e?.message ?? e}`;
    say(detail);
    return { outcome: 'store-error', role, detail };
  }
};

// The role claimed, or null when nothing was claimed (already held included).
// The reason is in claimRoleOutcomeFromEnv's `outcome`, and on stderr.
export const claimRoleFromEnv = (opts = {}) => {
  const r = claimRoleOutcomeFromEnv(opts);
  return r.outcome === 'claimed' ? r.role : null;
};

// A word as the shell reads it: unchanged when it is plain, single-quoted otherwise.
const shellQuote = (word) => (/^[A-Za-z0-9_./=:@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

// The one-line prompt for a session that holds no seat role while
// AGENT_SEAT_ROLE is unset (that case claims instead). It checks only the role
// state; claimNudgeOnce below decides that a session sees it once.
export const claimNudge = ({ sessionId, cwd = null, role = process.env.AGENT_SEAT_ROLE } = {}) => {
  if (sessionId == null || role) return null;
  try {
    if (rolesHeldBy(sessionId).length) return null;
  } catch {
    return null;
  }
  const send = fileURLToPath(new URL('../bin/agent-send.mjs', import.meta.url));
  // The command carries the store this hook read. A delegator pins
  // AGENT_SWITCHBOARD_DB in the hook's env, and the shell the agent runs the
  // command in does not inherit it, so without the prefix the claim lands in the
  // default store, which no one reads.
  const store = `AGENT_SWITCHBOARD_DB=${shellQuote(defaultStorePath())}`;
  const repo = (gitRepoName(cwd) ?? 'seat').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'seat';
  return `[mailbox] This seat holds no role, and mail addressed by window id is lost when the window closes. Claim a stable address named <repo>-<purpose>, where purpose names the job (e.g. lead, ship, history-scrub); a seat may hold several roles, and mail goes to the role naming the job: ${store} node ${shellQuote(send)} --claim-role ${repo}-<purpose>`;
};

// True once the session has touched the switchboard: a message was addressed
// to one of its keys (delivered, or waiting for this prompt) or it sent one
// (a row whose `from` is one of its keys). An address only matters from then
// on; a seat that never sends or receives has nothing to be reached at.
export const sessionHasTraffic = (sessionId, { dir } = {}) => {
  if (sessionId == null) return false;
  const suffix = `__${sanitizeSessionId(sessionId)}`;
  if (mailboxKeysForSession(sessionId, { dir }).length > 0) return true;
  if (useMailboxDb(dir)) {
    return withMailboxDb((store) =>
      store.all("SELECT json_extract(row_json, '$.from') AS f FROM mailbox_rows WHERE kind = 'message'").some((r) => r.f?.endsWith(suffix)),
    );
  }
  try {
    const base = resolveMailboxDir(dir);
    return fs.readdirSync(base).filter((f) => f.endsWith('.jsonl')).some((f) =>
      fs.readFileSync(path.join(base, f), 'utf-8').split('\n').some((l) => {
        if (!l.includes('"from"')) return false;
        try { return String(JSON.parse(l).from ?? '').endsWith(suffix); } catch { return false; }
      }));
  } catch {
    return false;
  }
};

// The nudge, at most once per session id: the first caller records the
// session in seat_nudges and gets the line, every later one gets null. Hooks
// call it on every prompt, since "no beacon yet" cannot mean "first prompt"
// when another hook records presence for the same prompt. It stays silent
// until the session has sent or received a message (sessionHasTraffic): a
// seat that never uses the switchboard never sees it, and is not marked, so
// the first prompt after its first message carries it.
export const claimNudgeOnce = ({ sessionId, cwd = null, role = process.env.AGENT_SEAT_ROLE, dir } = {}) => {
  const line = claimNudge({ sessionId, cwd, role });
  if (!line) return null;
  try {
    if (!sessionHasTraffic(sessionId, { dir })) return null;
  } catch {
    return null;
  }
  try {
    return withRolesDb((db) => markNudged(db, sessionId)) ? line : null;
  } catch {
    return null;
  }
};

const repoCache = new Map();
// Beacons from hooks that pass no repo get one from git: the directory that
// holds the common git dir, so a worktree reports its main checkout's name.
const gitRepoName = (cwd) => {
  if (!cwd) return null;
  if (repoCache.has(cwd)) return repoCache.get(cwd);
  let name = null;
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
      encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    name = path.basename(path.dirname(common)) || null;
  } catch {
    name = null;
  }
  repoCache.set(cwd, name);
  return name;
};
const repoOf = (b) => b.repo ?? gitRepoName(b.cwd);
const gitOut = (cwd, args) => {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
};
const branchOf = (b) => {
  if (b.branch) return b.branch;
  try {
    return execFileSync('git', ['-C', b.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
};

// The sessions an OpenCode server is running right now, asked at most once per
// few seconds per process (a listing names a seat once, but a hook may list
// twice in a turn). Empty when there is no server to ask: the beacon and the
// window stay the only word then.
const OPENCODE_ACTIVE_TTL_MS = 5000;
let opencodeActive = { at: 0, ids: new Set() };
export const resetOpencodeLivenessCache = () => { opencodeActive = { at: 0, ids: new Set() }; };
const opencodeRunningIds = () => {
  if (Date.now() - opencodeActive.at < OPENCODE_ACTIVE_TTL_MS) return opencodeActive.ids;
  const ids = new Set();
  let at = Date.now();
  try {
    const helper = fileURLToPath(new URL('../bin/opencode-prompt.mjs', import.meta.url));
    const text = execFileSync(process.execPath, [helper, 'active'], {
      encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = JSON.parse(text);
    if (parsed?.ok === true && Array.isArray(parsed.running)) for (const id of parsed.running) ids.add(id);
  } catch {
    // No server (or it did not answer): nothing to add, and the answer is
    // cached for the TTL too, so a call per seat does not become a call storm.
    at = Date.now();
  }
  opencodeActive = { at, ids };
  return ids;
};

// Live seats: one entry per live presence beacon, joined with the roles it
// holds and its kitty window title (tolerates kitty being absent). Built from
// the classified rows: dead and superseded rows never appear, and each seat
// carries `state` (fresh | idle-live | legacy-idle) and `verified`.
//
// An OpenCode seat's liveness is its server's word, not its window's or its
// beacon's: a session the server reports running is alive and is listed as
// live, however stale the beacon is or however long its client has been
// unable to redraw. Its `serverRunning` flag says the server answered.
export const listSeats = ({ presenceFile, wins = kittyWindows(), agentWindows = undefined } = {}) => {
  const all = readPresenceBeacons({ presenceFile, includeStale: true });
  const beacons = [
    ...all.filter((b) => b.state === 'fresh'),
    ...idleOf(all, { wins, agentWindows }),
  ];
  const holders = readRoleHolders();
  let opencodeIds = null;
  const serverRunning = (sessionId) => {
    if (!isOpencodeSessionId(sessionId)) return false;
    if (opencodeIds == null) opencodeIds = opencodeRunningIds();
    return opencodeIds.has(sessionId);
  };
  // One row per seat: a beacon recorded in a subdirectory of a checkout is the
  // same seat as one at its root, so rows with the same session id and git
  // toplevel collapse into one, keeping the freshest fields.
  const seats = new Map();
  const byTick = [...beacons].sort((x, y) => String(x.lastTick ?? '').localeCompare(String(y.lastTick ?? '')));
  for (const b of byTick) {
    const root = gitOut(b.cwd, ['rev-parse', '--show-toplevel']) ?? b.cwd;
    const id = `${b.sessionId ?? `anon:${b.cwd}`}\0${root}`;
    const prev = seats.get(id);
    if (!prev) seats.set(id, { b, root, beacons: [b] });
    else {
      prev.beacons.push(b);
      // Oldest first, so later (fresher) non-null fields win.
      prev.b = { ...prev.b, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v != null)) };
    }
  }
  // A beacon left behind by a removed worktree names a directory that is gone,
  // and a branch that is usually gone with it. Drop that row when the session
  // has a row in a directory that exists; a session whose only row is gone
  // stays listed, since its window is still real.
  const exists = new Map([...seats.values()].map((s) => [s, fs.existsSync(s.root)]));
  const housed = new Set([...seats.values()].filter((s) => exists.get(s) && s.b.sessionId).map((s) => s.b.sessionId));
  const shown = [...seats.values()].filter((s) => exists.get(s) || !housed.has(s.b.sessionId));
  return shown.map(({ b, root, beacons: group }) => {
    const winId = b.windowId ?? group.map((x) => x.windowId).find((w) => w != null) ?? null;
    const win = winId != null ? wins.find((w) => w.id === Number(winId)) : null;
    let branch = branchOf(b);
    if (branch === 'HEAD') {
      const sha = gitOut(root, ['rev-parse', '--short', 'HEAD']);
      if (sha) branch = `HEAD@${sha}`;
    }
    const running = serverRunning(b.sessionId);
    return {
      windowId: winId != null ? Number(winId) : null,
      sessionId: b.sessionId ?? null,
      cwd: root,
      repo: repoOf(b),
      branch,
      roles: holders.filter((h) => h.session_id === b.sessionId).map((h) => h.role),
      title: win ? (win.title || win.tabTitle || '') : null,
      mailbox: group.some((x) => x.mailbox === true),
      state: running ? 'fresh' : group.some((x) => x.state === 'fresh') ? 'fresh' : b.state,
      verified: group.some((x) => x.verified === true),
      ...(running ? { serverRunning: true } : {}),
      ...(!running && group.every((x) => x.idleMs != null) ? { idleMinutes: idleMinutes({ idleMs: Math.min(...group.map((x) => x.idleMs)) }) } : {}),
      key: recipientKey({ cwd: b.cwd, sessionId: b.sessionId }),
    };
  });
};

// The tail appended to a "no such window" error: same-repo live seats and
// every role holder, each with the exact --to to use. At most 8 lines.
const HINT_MAX_LINES = 8;
const seatHint = (beacons, wins, sender) => {
  try {
    const holders = readRoleHolders();
    const self = sender
      ? beacons.find((b) => isSenderBeacon(b, sender)) ?? beacons.find((b) => b.cwd === sender.cwd)
      : null;
    const myRepo = self ? repoOf(self) : gitRepoName(sender?.cwd);
    const entries = [];
    const shown = new Set();
    const seatLine = (b, roles) => {
      const win = b.windowId != null ? wins.find((w) => w.id === Number(b.windowId)) : null;
      const via = roles.length ? `role:${roles[0]}` : b.windowId != null ? String(b.windowId) : recipientKey({ cwd: b.cwd, sessionId: b.sessionId });
      const label = (win?.title || win?.tabTitle || path.basename(b.cwd || '')) ?? '';
      return `  ${label} (${repoOf(b) ?? 'no repo'}${roles.length ? `, ${roles.map((r) => `role:${r}`).join(' ')}` : ''}) -> --to ${via}`;
    };
    for (const b of beacons) {
      if (isSenderBeacon(b, sender)) continue;
      if (!myRepo || repoOf(b) !== myRepo) continue;
      const roles = holders.filter((h) => h.session_id === b.sessionId).map((h) => h.role);
      roles.forEach((r) => shown.add(r));
      entries.push(seatLine(b, roles));
    }
    for (const h of holders) {
      if (shown.has(h.role)) continue;
      const live = beacons.find((b) => b.sessionId === h.session_id);
      entries.push(live
        ? seatLine(live, holders.filter((x) => x.session_id === h.session_id).map((x) => x.role))
        : `  role:${h.role} (no live holder; a send queues) -> --to role:${h.role}`);
    }
    if (entries.length === 0) return '';
    const room = HINT_MAX_LINES - 1;
    const body = entries.length > room ? [...entries.slice(0, room - 1), `  ... ${entries.length - room + 1} more: agent-send --who`] : entries;
    return `\ncandidates:\n${body.join('\n')}`;
  } catch {
    return '';
  }
};

// Append a row; priority is one of PRIORITIES. Returns the row with its id
// and ts (date -u style ISO, from new Date().toISOString()).
// A topic names a broadcast whose earlier copies are noise once a newer one
// exists (RESUME, a round's question): one delivery per topic per recipient.
// Rendered after a row's text by every consumer and by --read.
export const supersedesNote = (row) => (row?.supersedes > 0 ? ` (supersedes ${row.supersedes})` : '');

// The lines a Claude Code hook shows for found rows ([{key,row}]), shared by
// the UserPromptSubmit, PostToolUse and Stop hooks so all render a row identically.
export const formatInboxLines = (found) =>
  found.map(({ row }) => `[mailbox] from ${row.from} (${row.priority}, ${row.ts}): ${row.text}${supersedesNote(row)}`);

export const TOPIC_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const appendMessage = ({ to, from, priority, text, topic, via, id, replaces, roleEvent, now = Date.now(), dir, extra = null } = {}) => {
  if (!PRIORITIES.includes(priority)) throw new Error(`priority must be one of ${PRIORITIES.join('|')}, got '${priority}'`);
  if (topic != null && !TOPIC_RE.test(topic)) throw new Error(`topic must match ${TOPIC_RE}, got '${topic}'`);
  const row = {
    id: id ?? randomUUID(),
    ts: new Date(now).toISOString(),
    from: from ?? null,
    to,
    priority,
    text,
  };
  if (via != null) row.via = via;
  // A row an agent wrote about the role store (a takeover notice) is a role
  // event, not mail: it is delivered, but it is not the recipient "working
  // again" after its LOKA-DONE marker (bin/seat-finished.mjs).
  if (roleEvent === true) row.roleEvent = true;
  // Sender-specific facts a reader may want (the delivery mode and message id
  // of an API send). Not interpreted by the store.
  if (extra != null && typeof extra === 'object') Object.assign(row, extra);
  // The row this one stands in for after the sender withdrew it (a re-queue or
  // the typed fallback), so --status on the old id can follow to the live row.
  if (replaces != null) row.replaces = replaces;
  if (topic != null) {
    row.topic = topic;
    // Withdraw every earlier unacked row of this topic for this recipient, from
    // any sender; the count rides on the new row so the reader can say so.
    const earlier = readUnacked(to, { dir }).filter((m) => m.topic === topic);
    if (earlier.length > 0) row.supersedes = earlier.reduce((n, m) => n + 1 + (m.supersedes ?? 0), 0);
    appendRow(to, 'message', row, dir);
    for (const m of earlier) cancelQueued({ key: to, id: m.id, now, dir });
    return row;
  }
  if (useMailboxDb(dir)) {
    // One transaction: a busy close makes withRetriedStore run the callback again, and an
    // insert that had already committed would be written a second time.
    withMailboxDb((store) => store.transaction(() => {
      store.run(
        'INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)',
        to, 'message', row.id, row.ts, JSON.stringify(row),
      );
      closeSeatOnMarker(store, row);
    }));
    return row;
  }
  fs.mkdirSync(resolveMailboxDir(dir), { recursive: true });
  fs.appendFileSync(mailboxPath(to, { dir }), `${JSON.stringify(row)}\n`);
  const sessionId = markerSessionFor(row);
  if (sessionId != null) withRolesDb((db) => closeSeat(db, { sessionId, markerId: row.id, now: Date.parse(row.ts) }));
  return row;
};

// A LOKA-DONE marker is the seat's own end, so recording it ends the seat's
// claims in the same transaction: every role it holds goes, and its session id
// cannot claim one again (lib/seat-roles.mjs closeSeat). This is the marker's
// rule wherever the row is written, so a fresh marker never leaves a seat that
// "took its role back". A marker recorded before this rule is still handled by
// the close itself (bin/seat-finished.mjs ends the claims on a finished verdict).
const closeSeatOnMarker = (store, row) => {
  const sessionId = markerSessionFor(row);
  if (sessionId != null) closeSeat(store, { sessionId, markerId: row.id, now: Date.parse(row.ts) });
};

const appendRow = (key, kind, row, dir) => {
  if (useMailboxDb(dir)) {
    withMailboxDb((store) =>
      store.run(
        'INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)',
        key, kind, row.id, row.ts, JSON.stringify(row),
      ),
    );
    return;
  }
  fs.mkdirSync(resolveMailboxDir(dir), { recursive: true });
  fs.appendFileSync(mailboxPath(key, { dir }), `${JSON.stringify(row)}\n`);
};

// Every row for a mailbox key, message rows and acks in the order written: the
// read view a status or a test needs (the store's own name for it).
export const readRows = (key, { dir } = {}) => {
  if (useMailboxDb(dir)) return withMailboxDb((store) => dbReadRows(store, key));
  let text;
  try {
    text = fs.readFileSync(mailboxPath(key, { dir }), 'utf-8');
  } catch {
    return [];
  }
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A torn final line from a concurrent O_APPEND — skip, don't fail the read.
    }
  }
  return rows;
};

// Message rows with no matching ack row. A withdrawn row (see cancelQueued)
// is not unacked: the sender fell through to kitty-send after the ack wait,
// so the mailbox copy must not deliver later and double-deliver the steer.
export const readUnacked = (key, { dir } = {}) => {
  const acked = new Set();
  const withdrawn = new Set();
  const messages = [];
  for (const row of readRows(key, { dir })) {
    if (row && typeof row.ack === 'string') acked.add(row.ack);
    else if (row && typeof row.withdraw === 'string') withdrawn.add(row.withdraw);
    else if (row && typeof row.id === 'string') messages.push(row);
  }
  const live = messages.filter((m) => !withdrawn.has(m.id));
  // One delivery per topic: only the newest live row of a topic survives, even
  // when an older one is still unacked (a send race), and an older row never
  // resurfaces once the survivor is acked. The survivor's supersedes counts
  // the older rows it hid that had not been delivered.
  const newest = new Map();
  for (const m of live) {
    if (m.topic == null) continue;
    const cur = newest.get(m.topic);
    if (!cur || m.ts >= cur.ts) newest.set(m.topic, m);
  }
  const out = [];
  for (const m of live) {
    if (acked.has(m.id)) continue;
    if (m.topic != null) {
      const top = newest.get(m.topic);
      if (top !== m) continue;
      const hidden = live.filter((o) => o !== m && o.topic === m.topic && !acked.has(o.id));
      if (hidden.length > 0) out.push({ ...m, supersedes: (m.supersedes ?? 0) + hidden.length });
      else out.push(m);
    } else out.push(m);
  }
  return out;
};

// The consumer's proof of delivery: {ack: id, ts, deliveredAs}.
export const ack = ({ key, id, deliveredAs, now = Date.now(), dir } = {}) => {
  const row = { ack: id, ts: new Date(now).toISOString(), deliveredAs };
  if (useMailboxDb(dir)) {
    withMailboxDb((store) =>
      store.run(
        'INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)',
        key, 'ack', id, row.ts, JSON.stringify(row),
      ),
    );
    return row;
  }
  fs.mkdirSync(resolveMailboxDir(dir), { recursive: true });
  fs.appendFileSync(mailboxPath(key, { dir }), `${JSON.stringify(row)}\n`);
  return row;
};
// Where one message id stands: {key, state, ackTs, deliveredAs, withdrawTs},
// state queued | delivered | withdrawn | missing. `key` is the recipient key
// the MESSAGE row was stored under — for a role-addressed send that is the
// holder's session key, never the `role:<name>` the sender typed. An ack or
// withdraw row counts only under that same key, because that is the only place
// a drain reads it (a withdraw written under a wrong key withdraws nothing).
// Entries are {key, row} pairs from either backend.
const classifyRows = (id, entries) => {
  const msg = entries.find((e) => e.row?.id === id);
  if (!msg) return { key: null, state: 'missing', ts: null, ackTs: null, deliveredAs: null, withdrawTs: null };
  const own = entries.filter((e) => e.key === msg.key);
  const ackRow = own.find((e) => e.row?.ack === id)?.row;
  const wdRow = own.find((e) => e.row?.withdraw === id)?.row;
  // A drain that read the ack first delivered it; a withdraw that landed first
  // won. Whichever row was appended earlier decides, as in readUnacked's order.
  let state = 'queued';
  if (ackRow && wdRow) state = own.findIndex((e) => e.row === ackRow) < own.findIndex((e) => e.row === wdRow) ? 'delivered' : 'withdrawn';
  else if (ackRow) state = 'delivered';
  else if (wdRow) state = 'withdrawn';
  return { key: msg.key, state, ts: msg.row.ts ?? null, ackTs: ackRow?.ts ?? null, deliveredAs: ackRow?.deliveredAs ?? null, withdrawTs: wdRow?.ts ?? null };
};
const dbEntries = (store, id) =>
  store
    .all('SELECT recipient_key, row_json FROM mailbox_rows WHERE msg_id = ? ORDER BY rowid', id)
    .map((r) => ({ key: r.recipient_key, row: JSON.parse(r.row_json) }));
const fileEntries = (id, dir) => {
  const dirPath = resolveMailboxDir(dir);
  let files = [];
  try {
    files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of files) {
    const key = f.slice(0, -'.jsonl'.length);
    for (const row of readRows(key, { dir })) {
      if (row && (row.id === id || row.ack === id || row.withdraw === id)) out.push({ key, row });
    }
  }
  return out;
};
export const findRow = ({ id, dir } = {}) => {
  if (useMailboxDb(dir)) return withMailboxDb((store) => classifyRows(id, dbEntries(store, id)));
  return classifyRows(id, fileEntries(id, dir));
};

// What became of a row for a caller that asks later (--status): the row's own
// state, and when it was withdrawn and replaced (a re-queue or the typed
// fallback names the row it replaces), the state of its live successor with
// that row's id. Reads only: with the store backing the mailbox and no store
// file yet, nothing is opened, so asking never creates one.
export const followRow = ({ id, dir } = {}) => {
  const db = useMailboxDb(dir);
  if (db && !fs.existsSync(defaultStorePath())) return classifyRows(id, []);
  const find = (rid) => (db ? withMailboxDb((store) => classifyRows(rid, dbEntries(store, rid))) : classifyRows(rid, fileEntries(rid, dir)));
  const successor = (rid) => {
    if (db) {
      return withMailboxDb((store) => store
        .all("SELECT row_json FROM mailbox_rows WHERE kind = 'message' AND instr(row_json, ?) > 0 ORDER BY rowid", `"replaces":${JSON.stringify(rid)}`)
        .map((r) => JSON.parse(r.row_json))
        .find((r) => r.replaces === rid)?.id ?? null);
    }
    let files = [];
    try {
      files = fs.readdirSync(resolveMailboxDir(dir)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      return null;
    }
    for (const f of files) {
      const hit = readRows(f.slice(0, -'.jsonl'.length), { dir }).find((r) => r && r.replaces === rid);
      if (hit) return hit.id;
    }
    return null;
  };
  let cur = id;
  let found = find(cur);
  // A pruned original reads as missing, yet its replacement's own `replaces`
  // link still names it, so a missing row is followed too.
  for (let hops = 0; (found.state === 'withdrawn' || found.state === 'missing') && hops < 8; hops += 1) {
    const next = successor(cur);
    if (next == null) break;
    cur = next;
    found = find(cur);
  }
  return { ...found, id: cur };
};

/**
 * The rows one sender left queued and nothing has drained, older than `olderThanMs` (#65). A sender's id is
 * not a recipient key, so every mailbox is read; a recipient with no file contributes nothing. Best effort:
 * an unreadable mailbox yields what could be read, never a throw. Newest last, so a caller reports the oldest.
 */
export const pendingFrom = ({ from, olderThanMs = 0, now = Date.now(), dir } = {}) => {
  /** @type {Map<string, any[]>} */
  const perKey = new Map();
  if (useMailboxDb(dir)) {
    if (!fs.existsSync(defaultStorePath())) return [];
    for (const r of withMailboxDb((store) => store.all('SELECT recipient_key, row_json FROM mailbox_rows ORDER BY rowid'))) {
      if (!perKey.has(r.recipient_key)) perKey.set(r.recipient_key, []);
      perKey.get(r.recipient_key).push(JSON.parse(r.row_json));
    }
  } else {
    let files = [];
    try {
      files = fs.readdirSync(resolveMailboxDir(dir)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      return [];
    }
    for (const f of files) {
      const key = f.slice(0, -'.jsonl'.length);
      perKey.set(key, readRows(key, { dir }));
    }
  }
  /** @type {{ id: string, key: string, to: string, ts: string, ageMs: number }[]} */
  const out = [];
  for (const [key, rows] of perKey) {
    const answered = new Set(rows.flatMap((r) => [r?.ack, r?.withdraw]).filter(Boolean));
    for (const row of rows) {
      if (!row || row.id == null || row.from !== from) continue;
      if (answered.has(row.id)) continue;
      const ts = Date.parse(row.ts);
      if (!Number.isFinite(ts)) continue;
      const ageMs = now - ts;
      if (ageMs < olderThanMs) continue;
      out.push({ id: row.id, key, to: row.to ?? key, ts: row.ts, ageMs });
    }
  }
  return out.sort((a, b) => b.ageMs - a.ageMs);
};

// Withdraw a queued row by id: {withdraw: id, ts}. The id is looked up and the
// withdraw is written under the row's REAL recipient key, never the caller's —
// a role-addressed send stores its row under the holder's session key, and a
// withdraw filed under `role:<name>` is read by no drain.
// The caller's `key` is only a hint; keyCorrected reports when it was wrong.
// A row that is already delivered, already withdrawn or unknown writes
// NOTHING and comes back {withdrawn: false, state, ...} so the caller can say
// why. In store mode the lookup and the insert share one IMMEDIATE
// transaction, so a drain cannot ack the row between them. It is one O_APPEND
// write in file mode, atomic against a concurrent consumer drain — whichever
// row the consumer reads first decides, and readUnacked/readUnackedBySession
// never return a withdrawn row. The sender calls this immediately before
// falling through to kitty-send, so a late mailbox drain cannot double-deliver
// the steer. A consumer that reads the raw file must honor withdraw rows too.
export const cancelQueued = ({ key, id, now = Date.now(), dir } = {}) => {
  const row = { withdraw: id, ts: new Date(now).toISOString() };
  const verdict = (found) =>
    found.state === 'queued'
      ? { withdrawn: true, key: found.key, keyCorrected: key != null && key !== found.key }
      : { withdrawn: false, ...found };
  if (useMailboxDb(dir)) {
    return withMailboxDb((store) =>
      store.transaction(() => {
        const found = classifyRows(id, dbEntries(store, id));
        if (found.state === 'queued') {
          store.run(
            'INSERT INTO mailbox_rows (recipient_key, kind, msg_id, ts, row_json) VALUES (?, ?, ?, ?, ?)',
            found.key, 'withdraw', id, row.ts, JSON.stringify(row),
          );
        }
        return verdict(found);
      }),
    );
  }
  const found = classifyRows(id, fileEntries(id, dir));
  if (found.state === 'queued') {
    fs.mkdirSync(resolveMailboxDir(dir), { recursive: true });
    fs.appendFileSync(mailboxPath(found.key, { dir }), `${JSON.stringify(row)}\n`);
  }
  return verdict(found);
};
// A delivery that bypassed the mailbox (agent-send's typed kitty fallback)
// still leaves a message row, acked at once, so the store sees every delivery
// and a later same-topic send can find it.
export const recordTypedDelivery = ({ to, from, priority, text, topic, id, replaces, unproven = false, now = Date.now(), dir } = {}) => {
  const row = appendMessage({ to, from, priority, text, topic, via: 'typed', id, replaces, now, dir });
  // unproven: typed, but kitty-send could not show it landed. The row is closed
  // all the same (a mailbox copy would deliver it twice); the marker keeps
  // --status from calling it delivered.
  ack({ key: to, id: row.id, deliveredAs: unproven ? 'typedUnproven' : 'typed', now, dir });
  return row;
};

// A delivery the sender made itself through an OpenCode server's API. Same
// shape and the same reason as recordTypedDelivery: the row is closed at once
// so the recipient's mailbox drain does not deliver the text a second time,
// while --status and the same-topic check still see that this delivery
// happened. `unproven` means the server took the prompt but the read-back did
// not find its message: the row is closed anyway (a resend risks a duplicate)
// and the marker keeps --status from calling it delivered.
export const recordApiDelivery = ({ to, from, priority, text, topic, id, replaces, unproven = false, delivery = null, messageId = null, now = Date.now(), dir } = {}) => {
  const extra = {};
  if (delivery != null) extra.delivery = delivery;
  if (messageId != null) extra.messageId = messageId;
  const row = appendMessage({ to, from, priority, text, topic, via: 'api', id, replaces, now, dir, extra });
  ack({ key: to, id: row.id, deliveredAs: unproven ? 'apiUnproven' : 'api', now, dir });
  return row;
};

// The newest message of this topic to this recipient that was delivered (acked)
// within windowMs, or null: {ts (the ack's), from, id}. windowMs <= 0 disables.
export const findRecentTopicDelivery = ({ key, topic, windowMs, now = Date.now(), dir } = {}) => {
  if (!(windowMs > 0)) return null;
  const rows = readRows(key, { dir });
  const msgs = new Map();
  for (const r of rows) if (r && typeof r.id === 'string' && r.topic === topic) msgs.set(r.id, r);
  let best = null;
  for (const r of rows) {
    if (!r || typeof r.ack !== 'string' || !msgs.has(r.ack)) continue;
    const t = Date.parse(r.ts);
    if (!Number.isFinite(t) || now - t > windowMs || t > now + 60_000) continue;
    if (!best || t > best.t) best = { t, ts: r.ts, from: msgs.get(r.ack).from, id: r.ack };
  }
  return best && { ts: best.ts, from: best.from, id: best.id };
};

// Poll for the ack row up to deadlineMs; true on ack, false on timeout.
// deadlineMs null/undefined waits unbounded (the --queue case).
export const waitForAck = ({ key, id, deadlineMs = 20_000, pollMs = 200, dir } = {}) => {
  const start = Date.now();
  for (;;) {
    const rows = readRows(key, { dir });
    if (rows.some((r) => r && r.ack === id)) return true;
    if (deadlineMs != null && Date.now() - start >= deadlineMs) return false;
    const left = deadlineMs == null ? pollMs : Math.min(pollMs, deadlineMs - (Date.now() - start));
    if (left <= 0) return false;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, left);
  }
};

// Remove mailbox files whose recipient has been absent from presence longer
// than PRESENCE_STALE_MS unless its host is verified live (idle-live), or whose host is dead. A moved session's
// pre-move key is kept while the session itself is live under ANY cwd: the
// reader scans by session id, so the file is still reachable, and pruning it
// would lose rows a sender addressed to the pre-move key. Returns removed keys.
export const pruneStale = ({ now = Date.now(), dir, presenceFile: file } = {}) => {
  // SQLite mode keeps no per-recipient files: presence-absence deletes
  // nothing (a closed session's rows survive until retention removes them),
  // so prune here only enforces the retention rule and removes no keys.
  if (useMailboxDb(dir)) {
    withMailboxDb((store) => pruneRetention(store, { now }));
    return [];
  }
  const beacons = readPresenceBeacons({ presenceFile: file, now, includeStale: true })
    .filter((b) => isFreshRow(b) || b.state === 'idle-live');
  const live = new Set(beacons.map((b) => recipientKey({ cwd: b.cwd, sessionId: b.sessionId })));
  const liveSessions = new Set(beacons.map((b) => sanitizeSessionId(b.sessionId)));
  const dirPath = resolveMailboxDir(dir);
  let files = [];
  try {
    files = fs.readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const removed = [];
  for (const f of files) {
    const key = f.slice(0, -'.jsonl'.length);
    if (live.has(key)) continue;
    // A role queue outlives every session: it waits for the next holder.
    if (key.startsWith(ROLE_PREFIX)) continue;
    const sep = key.lastIndexOf('__');
    if (sep !== -1 && liveSessions.has(key.slice(sep + 2))) continue;
    try {
      fs.rmSync(path.join(dirPath, f));
      removed.push(key);
    } catch {
      // Gone or locked between readdir and rm — not an error.
    }
  }
  return removed;
};
