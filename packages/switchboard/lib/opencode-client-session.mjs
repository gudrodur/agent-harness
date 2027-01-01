// Which OpenCode session does a kitty window run?
//
// Several `opencode mini` clients can share one server and one checkout, each
// started as `opencode mini --server <url> --prompt "<brief>"`. Nothing but the
// client's own argv ties such a window to its session: the server lists
// sessions but not who is attached to them, and the directory is shared by
// every lane. The directory rule this module replaces ("the newest top-level
// session in the window's cwd") sent notes for two windows to the newest lane's
// session, and the sender was told they were delivered.
//
// The proofs, best first:
//   1. the client's argv names the session: `--session <id>`, `--session=<id>`
//      or `-s <id>`, and the store holds that top-level session;
//   2. the client's `--prompt` is the first user message of exactly one
//      top-level session that began no earlier than the client process (5 s of
//      slack for the two clocks) and no later than PROMPT_START_WINDOW_MS after
//      it. The client's own start time (/proc) bounds the range, not its
//      window's birth: a client started an hour into a window's life opens its
//      session then. Where the client's start time cannot be read the window's
//      birth is the lower bound only, and with neither the range is unbounded
//      (more candidate sessions can only make the answer "ambiguous", a refusal).
//
// Prompts are compared in JS after one normaliser (promptKey: runs of
// whitespace collapse to one space, the ends are trimmed), the same one
// other harness tools use to tie a `--prompt` to a session, so a brief with a
// trailing newline or doubled spaces is still that brief.
//
// Anything else is unproven, and an unproven window is reported with a reason,
// never given a session by its neighbours: sending to the wrong agent is worse
// than not sending.
//
// Known limits:
//   - A client that switches session inside the TUI (`/new`, the session list,
//     a `/resume`) keeps the argv it was started with. The proof then names the
//     session it STARTED on, not the one on screen. Nothing outside the client
//     says which session it shows now (the server lists sessions, not who is
//     attached), so this is written down here, not coded around.
//   - A prompt shorter than MIN_PROMPT_CHARS, or one that two sessions opened
//     with inside the range, is refused, never guessed.
//   - Helper processes in the foreground (`opencode serve`, `opencode session
//     ...`) name no session; they never override a client that does, but two
//     processes that name different sessions are ambiguous.
//   - An unreadable store means "cannot tell": the caller keeps its older
//     directory-based behaviour, and one stderr line says so (warnDegraded).
//     A store that another process is only writing is not unreadable: the read
//     waits for its lock (busyTimeoutMs, lib/store.mjs) before it is called so.
//
// Library: resolveWindowSession(win, opts). CLI (used by tab-state.sh):
//   opencode-client-session.mjs --db <file> --window <id> [--wpid N] [--proc-dir D]
// reads a `kitty @ ls` answer on stdin and prints one JSON object, always
// exit 0. Shapes:
//   {"client":false}                               no OpenCode client in the window
//   {"client":true,"id":"ses_...","by":"argv|prompt"}
//   {"client":true,"reason":"opencode-session-...","why":"..."}
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { isMainModule } from './cli-entry.mjs';
import { bootTimeMs, procStat, processStartMs } from './presence.mjs';
import { busyTimeoutMs } from './store.mjs';

const require = createRequire(import.meta.url);
const isBun = typeof process !== 'undefined' && !!process.versions?.bun;

// A prompt shorter than this proves nothing: "continue" opens many sessions.
export const MIN_PROMPT_CHARS = 20;
// A client creates its session as it starts, so a matching session far past the
// window's own birth is some later run of the same brief, not this window's.
export const PROMPT_START_WINDOW_MS = 300_000;
const CLOCK_SLACK_MS = 5000;

export const SESSION_REASONS = {
  unnamed: 'opencode-session-unnamed',
  short: 'opencode-session-prompt-short',
  unmatched: 'opencode-session-unmatched',
  ambiguous: 'opencode-session-ambiguous',
  missing: 'opencode-session-missing',
  unreadable: 'opencode-session-unreadable',
};

const base = (p) => path.basename(String(p ?? ''));

// An OpenCode client process: the `opencode` binary itself, or a runtime that
// runs it (`node .../opencode ...`).
export const isOpencodeArgv = (argv) => {
  if (!Array.isArray(argv) || argv.length === 0) return false;
  const exe = base(argv[0]);
  if (/^\.?opencode(\.exe)?$/.test(exe)) return true;
  return /^(node|bun)$/.test(exe) && /^\.?opencode(\.exe|\.js|\.mjs)?$/.test(base(argv[1]));
};

const flagValue = (argv, names) => {
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    for (const n of names) {
      if (a === n) return typeof argv[i + 1] === 'string' ? argv[i + 1] : null;
      if (a.startsWith(`${n}=`)) return a.slice(n.length + 1);
    }
  }
  return null;
};

// The session a client says it hosts, or null.
export const sessionNamedBy = (argv) => {
  const id = flagValue(argv, ['--session', '-s']);
  return typeof id === 'string' && /^ses_[A-Za-z0-9]{4,}$/.test(id) ? id : null;
};

// The one normaliser two prompts are compared through: runs of whitespace
// collapse to one space and the ends are trimmed (a trailing newline, doubled
// spaces and a CRLF are not a different brief). The length floor is
// MIN_PROMPT_CHARS, checked by the caller.
export const promptKey = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

// The `--prompt` text a client was started with (normalised), or null.
export const promptOf = (argv) => {
  const p = flagValue(argv, ['--prompt']);
  return typeof p === 'string' ? promptKey(p) : null;
};

// The OpenCode processes a window runs, as {argv, pid}: its foreground
// processes, plus the window pid's own cmdline (a client launched straight into
// the window is the window's process, and a test seam feeds it through procDir).
export const clientsOf = (win, { procDir = '/proc' } = {}) => {
  const out = [];
  for (const p of win?.foreground ?? win?.foreground_processes ?? []) {
    if (isOpencodeArgv(p?.cmdline)) out.push({ argv: p.cmdline.map(String), pid: Number(p?.pid) > 0 ? Number(p.pid) : null });
  }
  const pid = Number(win?.pid);
  if (Number.isInteger(pid) && pid > 0) {
    try {
      const argv = fs.readFileSync(path.join(procDir, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean);
      if (isOpencodeArgv(argv)) out.push({ argv, pid });
    } catch { /* no such process: the foreground list is all there is */ }
  }
  // The same client seen twice (foreground list and /proc) is one client.
  const seen = new Map();
  for (const c of out) {
    const k = JSON.stringify(c.argv);
    const had = seen.get(k);
    if (!had) seen.set(k, c);
    else if (had.pid == null && c.pid != null) had.pid = c.pid;
  }
  return [...seen.values()];
};

// The argvs alone.
export const clientArgvsOf = (win, opts) => clientsOf(win, opts).map((c) => c.argv);

// When a process started, in epoch ms, from /proc: the boot time plus the start
// ticks in /proc/<pid>/stat (lib/presence.mjs). null when it cannot be read.
export const startMsOf = (pid, { procDir = '/proc' } = {}) => {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const st = procStat(pid, { procDir });
  const boot = bootTimeMs({ procDir });
  return st && boot != null ? processStartMs(boot, st.start) : null;
};

// The store is opencode's, not ours: it may be writing while we read, so a read
// that meets its lock waits (lib/store.mjs's rule, the same busyTimeoutMs) and
// then answers the store's state. Without it the read threw "database is
// locked" at once, and a caller that read a throw as the tab's state reported a
// change that never happened.
export const openOpencodeDb = (file) => {
  const busyMs = busyTimeoutMs();
  if (isBun) {
    const { Database } = require('bun:sqlite');
    const d = new Database(file, { readonly: true });
    d.run(`PRAGMA busy_timeout = ${busyMs};`);
    return { all: (sql, ...p) => d.query(sql).all(...p), close: () => d.close() };
  }
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(file, { readOnly: true });
  d.exec(`PRAGMA busy_timeout = ${busyMs};`);
  return { all: (sql, ...p) => d.prepare(sql).all(...p), close: () => d.close() };
};

const unproven = (reason, why) => ({ client: true, reason, why });

// The top-level sessions a prompt opened: the session's FIRST user message,
// compared through promptKey, inside the range the client's start time bounds
// (`startMs`, else its window's birth, else unbounded). The one tie both
// callers below use: resolveOne for a window that is already running, and
// sessionsOpenedWith for a launcher that started the client itself. A session
// in another directory is never this client's when `cwd` is known; the
// directory alone proves nothing, though — every lane shares it.
const promptRows = (db, want, { startMs = null, birthMs = null, cwd = null } = {}) => {
  const lower = startMs ?? birthMs;
  const since = lower == null ? -1e18 : lower - CLOCK_SLACK_MS;
  const until = startMs == null ? 1e18 : startMs + CLOCK_SLACK_MS + PROMPT_START_WINDOW_MS;
  // Compared in JS through the one normaliser (SQLite's trim() strips spaces only).
  const rows = db.all(
    `SELECT s.id AS id, s.model AS model, json_extract(m.data, '$.text') AS text FROM session_v2 s
       JOIN session_message m ON m.session_id = s.id AND m.type = 'user'
        AND m.seq = (SELECT MIN(seq) FROM session_message WHERE session_id = s.id AND type = 'user')
      WHERE s.parent_id IS NULL AND s.time_created >= ? AND s.time_created <= ?
        AND (? IS NULL OR s.directory = ?)
      ORDER BY s.time_created`,
    Number.isFinite(since) ? since : -1e18,
    Number.isFinite(until) ? until : 1e18,
    cwd,
    cwd,
  );
  return rows.filter((r) => promptKey(r.text) === want);
};

// One client's session against the store. `startMs` is when the client process
// began, `birthMs` its window's birth (either null when unknown): the first
// bounds the sessions its prompt can have opened on both sides, the second only
// from below, and with neither the range is open.
const resolveOne = (db, argv, { startMs = null, birthMs = null } = {}) => {
  const named = sessionNamedBy(argv);
  if (named) {
    const row = db.all('SELECT id FROM session_v2 WHERE id = ? AND parent_id IS NULL', named)[0];
    return row
      ? { client: true, id: row.id, by: 'argv' }
      : unproven(SESSION_REASONS.missing, `the client names session ${named}, which the store does not hold as a top-level session`);
  }
  const prompt = promptOf(argv);
  if (prompt == null) {
    return unproven(SESSION_REASONS.unnamed, 'the OpenCode client names no session (--session) and carries no --prompt, so nothing ties this window to one');
  }
  if (prompt.length < MIN_PROMPT_CHARS) {
    return unproven(SESSION_REASONS.short, `the client's --prompt is under ${MIN_PROMPT_CHARS} characters, too short to identify one session`);
  }
  const rows = promptRows(db, prompt, { startMs, birthMs });
  if (rows.length === 1) return { client: true, id: rows[0].id, by: 'prompt' };
  if (rows.length === 0) {
    return unproven(SESSION_REASONS.unmatched, 'no session opened with the client\'s --prompt began after this client did');
  }
  return unproven(SESSION_REASONS.ambiguous, `${rows.length} sessions (${rows.map((r) => r.id).join(', ')}) opened with the client's --prompt after this client began`);
};

// One stderr line per process when the degraded path is in use, so a caller
// that fell back to the old directory-based join is not silent about it.
let warned = false;
const warnDegraded = (why) => {
  if (warned) return;
  warned = true;
  process.stderr.write(`opencode-client-session: ${why}; the window's session is not proven, so the older directory-based choice is used\n`);
};
const unreadableStore = (why) => {
  warnDegraded(why);
  return { client: true, unreadable: true, ...unproven(SESSION_REASONS.unreadable, why) };
};

// The window's session. `win` carries what `kitty @ ls` lists: `foreground`
// (or `foreground_processes`), `pid` and `createdAtNs` (or `created_at`).
// `{client: false}` when the window runs no OpenCode client at all.
export const resolveWindowSession = (win, { dbPath, procDir = '/proc' } = {}) => {
  const clients = clientsOf(win, { procDir });
  if (clients.length === 0) return { client: false };
  // `--session` needs no store to be believed only once the store confirms it,
  // but a store that cannot be read at all is "cannot tell", and the caller
  // keeps its older behaviour for that.
  let db;
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return unreadableStore(`the OpenCode store ${dbPath ? `(${dbPath}) ` : ''}cannot be read`);
    db = openOpencodeDb(dbPath);
  } catch {
    return unreadableStore(`the OpenCode store (${dbPath}) cannot be read`);
  }
  try {
    const createdNs = Number(win?.createdAtNs ?? win?.created_at ?? 0);
    const birthMs = Number.isFinite(createdNs) && createdNs > 0 ? Math.floor(createdNs / 1e6) : null;
    const answers = clients.map((c) => resolveOne(db, c.argv, { startMs: startMsOf(c.pid, { procDir }), birthMs }));
    const ids = new Set(answers.filter((a) => a.id).map((a) => a.id));
    // A client that proves a session wins over a process that names nothing at
    // all (a `serve` or `session` helper in the foreground). One that names
    // something it cannot prove (an unmatched or ambiguous prompt, a session
    // the store lacks) still refuses the window.
    const others = answers.filter((a) => !a.id);
    if (ids.size === 1 && others.every((a) => a.reason === SESSION_REASONS.unnamed)) return answers.find((a) => a.id);
    if (ids.size > 1) {
      return unproven(SESSION_REASONS.ambiguous, `the window runs ${clients.length} OpenCode clients that resolve to different sessions (${[...ids].join(', ')})`);
    }
    // Not proven. A process that names nothing at all is the least informative:
    // report what a client that names something could not prove.
    return answers.find((a) => !a.id && a.reason !== SESSION_REASONS.unnamed) ?? answers.find((a) => !a.id) ?? answers[0];
  } catch (e) {
    return unreadableStore(`the OpenCode store could not be queried: ${e?.message ?? e}`);
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
};

export const defaultOpencodeDb = () =>
  process.env.OPENCODE_TAB_DB ?? path.join(process.env.XDG_DATA_HOME ?? path.join(process.env.HOME ?? '', '.local', 'share'), 'opencode', 'opencode.db');

// The sessions a known prompt opened, for a launcher that starts the client
// itself and so knows both the prompt and when it started (opencode-tab.sh):
// the same tie as proof 2, without a /proc read. `startMs` bounds it as the
// client's own start does for a running window; `cwd` drops a session in
// another checkout. Rows carry the model the session ran, so a caller that must
// also prove the model can. An empty array is "none"; null is "cannot tell:
// the store is unreadable", which is never the same answer.
export const sessionsOpenedWith = (prompt, { dbPath = defaultOpencodeDb(), startMs = null, cwd = null } = {}) => {
  const want = promptKey(prompt);
  if (want.length < MIN_PROMPT_CHARS) return [];
  let db;
  try { db = openOpencodeDb(dbPath); } catch { return null; }
  try { return promptRows(db, want, { startMs, cwd }); } finally {
    try { db.close(); } catch { /* already gone */ }
  }
};

// --- CLI -----------------------------------------------------------------------
const main = () => {
  const args = process.argv.slice(2);
  const opt = (n) => {
    const i = args.indexOf(n);
    return i >= 0 ? args[i + 1] : undefined;
  };
  let ls = [];
  try {
    ls = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch { /* an unreadable table finds no window: no client */ }
  const id = Number(opt('--window'));
  let win = null;
  for (const osw of Array.isArray(ls) ? ls : []) {
    for (const tab of osw?.tabs ?? []) {
      for (const w of tab?.windows ?? []) if (w?.id === id) win = w;
    }
  }
  const wpid = opt('--wpid');
  const out = win
    ? resolveWindowSession(
        { foreground: win.foreground_processes ?? [], pid: wpid != null ? Number(wpid) : win.pid, createdAtNs: win.created_at ?? 0 },
        { dbPath: opt('--db'), procDir: opt('--proc-dir') ?? '/proc' },
      )
    : { client: false };
  process.stdout.write(`${JSON.stringify(out)}\n`);
};

if (isMainModule(import.meta.url)) main();
