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
//      top-level session that began no earlier than the window (5 s of slack
//      for the two clocks) and no later than PROMPT_START_WINDOW_MS after it.
//
// Anything else is unproven, and an unproven window is reported with a reason,
// never given a session by its neighbours: sending to the wrong agent is worse
// than not sending.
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

// The `--prompt` text a client was started with, or null.
export const promptOf = (argv) => {
  const p = flagValue(argv, ['--prompt']);
  return typeof p === 'string' ? p.trim() : null;
};

// The OpenCode clients a window runs: its foreground processes, plus the window
// pid's own cmdline (a client launched straight into the window is the window's
// process, and a test seam feeds it through procDir).
export const clientArgvsOf = (win, { procDir = '/proc' } = {}) => {
  const out = [];
  for (const p of win?.foreground ?? win?.foreground_processes ?? []) {
    if (isOpencodeArgv(p?.cmdline)) out.push(p.cmdline.map(String));
  }
  const pid = Number(win?.pid);
  if (Number.isInteger(pid) && pid > 0) {
    try {
      const argv = fs.readFileSync(path.join(procDir, String(pid), 'cmdline'), 'utf8').split('\0').filter(Boolean);
      if (isOpencodeArgv(argv)) out.push(argv);
    } catch { /* no such process: the foreground list is all there is */ }
  }
  // The same client seen twice (foreground list and /proc) is one client.
  const seen = new Set();
  return out.filter((a) => {
    const k = JSON.stringify(a);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

const openDb = (file) => {
  if (isBun) {
    const { Database } = require('bun:sqlite');
    const d = new Database(file, { readonly: true });
    return { all: (sql, ...p) => d.query(sql).all(...p), close: () => d.close() };
  }
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(file, { readOnly: true });
  return { all: (sql, ...p) => d.prepare(sql).all(...p), close: () => d.close() };
};

const unproven = (reason, why) => ({ client: true, reason, why });

// One client's session against the store.
const resolveOne = (db, argv, createdMs) => {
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
  const since = (Number.isFinite(createdMs) ? createdMs : 0) - CLOCK_SLACK_MS;
  const until = since + CLOCK_SLACK_MS + PROMPT_START_WINDOW_MS;
  const rows = db.all(
    `SELECT s.id AS id FROM session_v2 s
       JOIN session_message m ON m.session_id = s.id AND m.type = 'user'
        AND m.seq = (SELECT MIN(seq) FROM session_message WHERE session_id = s.id AND type = 'user')
      WHERE s.parent_id IS NULL AND s.time_created >= ? AND s.time_created <= ?
        AND trim(json_extract(m.data, '$.text')) = ?
      ORDER BY s.time_created`,
    since,
    until,
    prompt,
  );
  if (rows.length === 1) return { client: true, id: rows[0].id, by: 'prompt' };
  if (rows.length === 0) {
    return unproven(SESSION_REASONS.unmatched, 'no session opened with the client\'s --prompt began after this window did');
  }
  return unproven(SESSION_REASONS.ambiguous, `${rows.length} sessions (${rows.map((r) => r.id).join(', ')}) opened with the client's --prompt after this window began`);
};

// The window's session. `win` carries what `kitty @ ls` lists: `foreground`
// (or `foreground_processes`), `pid` and `createdAtNs` (or `created_at`).
// `{client: false}` when the window runs no OpenCode client at all.
export const resolveWindowSession = (win, { dbPath, procDir = '/proc' } = {}) => {
  const argvs = clientArgvsOf(win, { procDir });
  if (argvs.length === 0) return { client: false };
  // `--session` needs no store to be believed only once the store confirms it,
  // but a store that cannot be read at all is "cannot tell", and the caller
  // keeps its older behaviour for that.
  let db;
  try {
    if (!dbPath || !fs.existsSync(dbPath)) return { client: true, unreadable: true, ...unproven(SESSION_REASONS.unreadable, 'the OpenCode store cannot be read') };
    db = openDb(dbPath);
  } catch {
    return { client: true, unreadable: true, ...unproven(SESSION_REASONS.unreadable, 'the OpenCode store cannot be read') };
  }
  try {
    const createdNs = Number(win?.createdAtNs ?? win?.created_at ?? 0);
    const createdMs = Number.isFinite(createdNs) ? Math.floor(createdNs / 1e6) : 0;
    const answers = argvs.map((a) => resolveOne(db, a, createdMs));
    const ids = new Set(answers.filter((a) => a.id).map((a) => a.id));
    if (answers.every((a) => a.id) && ids.size === 1) return answers[0];
    if (ids.size > 1) {
      return unproven(SESSION_REASONS.ambiguous, `the window runs ${argvs.length} OpenCode clients that resolve to different sessions (${[...ids].join(', ')})`);
    }
    return answers.find((a) => !a.id) ?? answers[0];
  } catch (e) {
    return { client: true, unreadable: true, ...unproven(SESSION_REASONS.unreadable, `the OpenCode store could not be queried: ${e?.message ?? e}`) };
  } finally {
    try { db.close(); } catch { /* already closed */ }
  }
};

export const defaultOpencodeDb = () =>
  process.env.OPENCODE_TAB_DB ?? path.join(process.env.XDG_DATA_HOME ?? path.join(process.env.HOME ?? '', '.local', 'share'), 'opencode', 'opencode.db');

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
