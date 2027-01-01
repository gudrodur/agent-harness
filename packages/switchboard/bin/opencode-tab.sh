#!/usr/bin/env bash
# Launch the opencode TUI in its OWN titled kitty tab with a brief, and PROVE it started on the asked model.
#
# --help prints everything between HELP-BEGIN and HELP-END below, never from a second copy.
# HELP-BEGIN
# Usage:
#   opencode-tab.sh --title "opencode: <what this is>" --brief /abs/brief.md \
#                   --model PROVIDER/NAME[#VARIANT] [--out /abs/out.md] [--cwd /abs/repo]
#                   (no --model: OPENCODE_DEFAULT_MODEL supplies the fleet default model,
#                    read by the caller from its tunable — this launcher holds no literal)
#                   [--seat-name "<name>"] [--slot-override "<reason>"]
#                   [--server URL] [--no-probe]
#   opencode-tab.sh --list | --close <window-id> [--after-loka]
#                   (lib/tab-ledger.sh, shared with claude-tab.sh; --close also drops that
#                    window's beacon)
#   opencode-tab.sh --help | -h
#
# Options beyond the required ones:
#   --server URL   open the tab on that opencode server (http or https) instead
#                  of a private one (`--standalone`, the default), so a client
#                  attached to the shared background service, such as the phone
#                  app, can see the session. The URL has no default here: say it.
#                  The server is probed once, bounded at
#                  OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS milliseconds
#                  (default 2000), before the tab opens: a server that does
#                  not answer is refused with exit 1 and nothing launched.
#                  Any HTTP answer means alive, 401 included.
#   --no-probe     skip the pre-launch probe: one headless `opencode run` on
#                  --model that must answer, so a provider that returns 402 or
#                  hangs is refused before a tab opens (OPENCODE_TAB_PROBE_TIMEOUT
#                  seconds, default 60). It costs a few tokens and a few seconds.
#   --role NAME    start the session with AGENT_SEAT_ROLE=NAME in its environment:
#                  its first prompt claims the seat role, so mail for `--to
#                  role:NAME` reaches this session (the same contract as
#                  claude-tab.sh --role): the launch is proven only when the
#                  store shows the session holding the role. A refused claim
#                  (a live holder, an unreadable store) stops the session,
#                  closes the window and exits 4 naming why; a claim that
#                  recorded nothing within 30 s exits 3, window left open.
#   --agent NAME   start opencode on that agent (`mini --agent NAME`): the
#                  generated role file a standing seat's system prompt comes
#                  from. The caller resolves the role to an agent id; this
#                  launcher passes it through.
#   --seat-name NAME
#                  the name this tab's OpenCode session carries in a session
#                  list, the phone's included, where opencode otherwise shows
#                  the brief's first line. Defaults to --title with its
#                  `opencode: ` prefix removed, so an existing caller gets the
#                  session named for free; an explicit value wins. The name the
#                  seats use is `wN: deepseek · role · scope`, written here as
#                  given. --title keeps naming the kitty tab, and nothing else.
#                  A rename the server refuses is reported on stderr with the
#                  session id and never fails a launch that is already proven.
#
#   --close ID     close window ID only if this launcher (or claude-tab.sh) recorded it.
#                  A window no launcher recorded is refused and the refusal names
#                  --after-loka.
#   --close ID --after-loka
#                  close window ID, which no launcher recorded, once its seat is shown
#                  to be finished. For a window that runs an OpenCode client: the window
#                  hosts exactly ONE session, read from the client's own process
#                  arguments, and that session is archived, has no turn running, holds no
#                  seat role and no resource lease, and has no mail or turn newer than
#                  the archive. The session now in the window is judged, never a
#                  remembered one, and the window is read again immediately before the
#                  close: a reused id refuses. A window that runs a Claude Code seat is
#                  judged as claude-tab.sh does (its LOKA-DONE marker). Refuses the
#                  caller's own window (22), a seat with a turn running (23), a window
#                  that runs neither client, an unarchived or unproven session, a role,
#                  or later activity (24, naming which), and a lease or queue place (25).
#                  A store or kitty that cannot be read refuses (1, 2): could not check
#                  is never a pass. AGENT_CLOSE_OPENCODE_FINISHED=off switches the
#                  OpenCode half off (unset or "on": enabled; any other value refuses).
#
# Exit codes, the same table as claude-tab.sh:
#   0  launched AND proven: a new opencode session in --cwd on --model, a
#      presence beacon for the window (the session's own if one appeared, else
#      one this launcher records: session, window, client pid), and the session
#      named after --seat-name (a rename the server refuses is reported on
#      stderr and does not change this code: the session runs)
#   1  precondition failed (bad args, relative path, missing file, slot held,
#      the model's probe failed or hung)
#   2  kitty remote control unavailable — CALLER MUST FALL BACK TO HEADLESS AND SAY SO
#   3  launched but not proven (window id still printed; a wrong model closes it;
#      kitty that stops answering after the launch leaves it open, recorded and
#      claimed: never relaunch or fall back to headless on 3; with --role, also:
#      the claim recorded nothing, window left open, look at it)
#   4  with --role: the session started but its role claim was refused or the role
#      store could not be read; the session was stopped and the window closed,
#      nothing is running, relaunch once the role is free
# HELP-END
#
# opencode needs no provider table, key step, readiness poll or send through
# kitty-send.sh:
#
#   * The brief goes in as `--prompt`, so no keystrokes are sent at all, and
#     send-text's two silent failures (no matching window, no \r) cannot happen.
#   * The model is proven from opencode's own store: the `session` row it
#     writes for the new tab names its directory and its model, so the proof is
#     a row, not a status bar read off the screen.
#   * The row is tied to THIS window by the brief: the launcher passes the
#     brief as `--prompt`, so opencode stores it as the session's first user
#     message. A session whose first user message is not this brief belongs to
#     another tab — three launches started within a second all typed
#     different briefs into one cwd, and taking the newest row gave each of
#     them its neighbour's session (agent-harness#110). No tie, no SESSION:
#     the launcher says so and exits 3 rather than print an id it cannot
#     prove.
#   * The Cloudflare MCP tokens come from the companion configuration repo's opencode launcher,
#     which this execs rather than the bare binary.
#   * A tab launched from a kitty window carries that window's id as AGENT_DISPATCHED_BY, as
#     claude-tab.sh does. It lands in the tab's launch env, where the watchdog reads it to see
#     that a dispatched builder is covered by its dispatcher's own ci-inbox-watch.
#
# Shared with claude-tab.sh through lib/tab-ledger.sh, on purpose: the state
# file and its row format (`WID PID @LAUNCHER TITLE`), so `--list` shows both
# launchers' tabs and `--close` refuses a window neither launched; # one-slot gate since a package tab is a package tab whichever agent
# runs in it; and the `brief:<basename>` claim in the companion repo's task-claim CLI.
#
# The probe runs in a throwaway directory, so the session row it leaves in
# opencode's store names that directory and can never be taken for the tab's
# session; it also runs before the launch timestamp is taken.
#
# Test seams: OPENCODE_TAB_LAUNCH (the command the tab execs),
# OPENCODE_TAB_DB (the opencode store), OPENCODE_TAB_PRESENCE (a command that
# prints {"beacons":[...]} in place of the presence lib), SWITCHBOARD_TASK_CLAIM
# (lib/tab-ledger.sh).

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die()  { printf '%s\n' "opencode-tab: $1" >&2; exit "${2:-1}"; }
note() { printf '%s\n' "opencode-tab: $*" >&2; }
# STATE, kitty_up, config_root, claim_cli, win_pid, tab_ledger_list/close.
. "$HERE/../lib/tab-ledger.sh"
LAUNCH="${OPENCODE_TAB_LAUNCH:-$(config_root)/scripts/opencode-launch.sh}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
DB="${OPENCODE_TAB_DB:-$DATA_HOME/opencode/opencode.db}"
# The client's own log, where a launch that died on the way to a server says why.
LOG="$DATA_HOME/opencode/log/opencode.log"
PRESENCE_LIB="$HERE/../lib/presence.mjs"
CLIENT_SESSION_LIB="$HERE/../lib/opencode-client-session.mjs"
SERVER_LIB="$HERE/../lib/opencode-server.mjs"
# The beacons, as {"beacons":[...]}, from this checkout's presence lib: # same store the --close release writes to, whichever AGENT_SWITCHBOARD_DB # caller pinned (the companion repo's delegator pins its own).
presence_json() {
  if [ -n "${OPENCODE_TAB_PRESENCE:-}" ]; then "$OPENCODE_TAB_PRESENCE"; return; fi
  node --input-type=module -e '
    const { readAllPresence } = await import(process.argv[1]);
    console.log(JSON.stringify({ beacons: readAllPresence() }));
  ' "$PRESENCE_LIB"
}
# The tab's own presence beacon. A session on a shared server has no plugin of
# its own in the client (the plugin runs in the server, which cannot see this
# window), so before this the launcher's tabs were invisible to `agent-send
# --who` and to every "another live session works here" warning, and the start
# proof below waited for a beacon that never came. The launcher knows the three
# facts a seat needs — the session, the window, the client process running in
# it — so it records the row itself; a later tick from the session's writer
# merges onto it and keeps the window (recordPresence's merge-only rule).
# `host` is the client, not this script and not the server: it is what keeps a
# parked row reachable.
record_launch_beacon() { # $1 session id, $2 window id, $3 client pid
  [ -n "$1" ] && [ -n "$3" ] || return 1
  node --input-type=module -e '
    const { recordPresence } = await import(process.argv[1]);
    recordPresence({
      cwd: process.argv[2],
      sessionId: process.argv[3],
      mailbox: true,
      windowId: Number(process.argv[4]),
      host: { pid: Number(process.argv[5]) },
      hostProof: "launch",
    });
  ' "$PRESENCE_LIB" "$CWD" "$1" "$2" "$3" 2>/dev/null
}
PROBE_TIMEOUT="${OPENCODE_TAB_PROBE_TIMEOUT:-60}"

case "${1:-}" in
  --help|-h) sed -n '/^# HELP-BEGIN$/,/^# HELP-END$/p' "$0" | sed -e '1d;$d' -e 's/^# \?//'; exit 0 ;;
  --list) tab_ledger_list; exit $? ;;
  --close)
    # tab_ledger_close owns the refusal (a window no launcher recorded, a reused id).
    # After a close it made, drop the beacons naming that window: opencode's
    # plugin never sees the SIGHUP a closed window sends (its exit and signal
    # handlers did not run, measured 2026-09-27), so the beacon would
    # otherwise outlive the tab by the 20-minute presence TTL. A window
    # closed by hand needs no beacon release: the plugin records its pid on
    # the beacon and readers skip a dead one (lib/presence.mjs). Its brief claim is released by tab_ledger_close, on --close
    # or on the --list prune that finds it gone.
    case "${3:-}" in
      "") ( CLOSE_HINT=$'\n        If its seat finished and its OpenCode session is archived, close it with --close <id> --after-loka.' tab_ledger_close "${2:-}" ) || exit $? ;;
      --after-loka) [ $# -le 3 ] || die "--close <id> --after-loka takes no further argument, got: $4"
                    ( tab_ledger_close_finished "${2:-}" ) || exit $? ;;
      *) die "--close takes a window id and optionally --after-loka, got: $3" ;;
    esac
    node --input-type=module -e '
      const { readAllPresence, releasePresence } = await import(process.argv[1]);
      const w = Number(process.argv[2]);
      for (const b of readAllPresence()) if (b.windowId === w && b.sessionId) releasePresence({ sessionId: b.sessionId });
    ' "$PRESENCE_LIB" "${2:-}" 2>/dev/null || note "beacon release for window ${2:-} failed; it ages out in 20 min"
    exit 0 ;;
esac

TITLE=""; BRIEF=""; OUT=""; MODEL=""; CWD="$PWD"; SLOT_OVERRIDE=""; SERVER=""; PROBE=1; ROLE=""; AGENT=""; SEAT_NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --title) TITLE="${2:-}"; shift 2 ;;
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --model|-m) MODEL="${2:-}"; shift 2 ;;
    --cwd) CWD="${2:-}"; shift 2 ;;
    --server) SERVER="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --agent) AGENT="${2:-}"; shift 2 ;;
    --seat-name) SEAT_NAME="${2:-}"; shift 2 ;;
    --no-probe) PROBE=0; shift ;;
    --slot-override) SLOT_OVERRIDE="${2:-}"; shift 2 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

[ -n "$TITLE" ] || die "--title is required"
# --title names the kitty tab; the OpenCode session has its own title, which
# opencode derives from the brief's first line and which is what a session list
# shows. --seat-name names the session: explicit, else --title without its
# `opencode: ` prefix, so today's callers are named for free.
[ -n "$SEAT_NAME" ] || SEAT_NAME="${TITLE#opencode: }"
# The fleet default model is data, not a literal here: a caller that names no --model may
# supply OPENCODE_DEFAULT_MODEL (the caller's delegator reads it from its
# `fleet_default_model` tunable). Still nothing is launched on the account default.
[ -n "$MODEL" ] || MODEL="${OPENCODE_DEFAULT_MODEL:-}"
[ -n "$MODEL" ] || die "--model is required: a tab on the account default is the run nobody chose (pass --model, or set OPENCODE_DEFAULT_MODEL to the fleet default)"
case "$MODEL" in */*) ;; *) die "--model takes PROVIDER/NAME, got: $MODEL" ;; esac
# The same role-id gate as claude-tab.sh; an agent id is a generated file stem, also lower case.
for pair in "role:$ROLE" "agent:$AGENT"; do
  what=${pair%%:*}; name=${pair#*:}
  [ -z "$name" ] || printf '%s' "$name" | grep -Eq '^[a-z0-9][a-z0-9-]{0,63}$' \
    || die "--$what must match [a-z0-9][a-z0-9-]{0,63}, got: '$name'"
done
[ -n "$BRIEF" ] || die "--brief is required"
case "$BRIEF" in /*) ;; *) die "--brief must be absolute (it resolves against the tab's cwd): $BRIEF" ;; esac
[ -r "$BRIEF" ] || die "--brief not readable: $BRIEF"
# The shared brief lint (lib/brief-lint.sh), without a per-line byte cap: the brief goes in
# as --prompt here, and opencode does not cut a line.
. "$HERE/../lib/brief-lint.sh"
PLACEHOLDERS=$(brief_placeholder_lines "$BRIEF")
[ -z "$PLACEHOLDERS" ] || die "brief line(s) $PLACEHOLDERS carry a bare #N placeholder outside backticks: a tab copies it
        into a commit subject or PR body. Name the real issue number, or quote the example in backticks. Nothing launched."
TRAILERS=$(brief_trailer_lines "$BRIEF")
[ -z "$TRAILERS" ] || die "brief line(s) $TRAILERS ask for a Co-Authored-By trailer: the commit hooks refuse AI authorship
        trailers, so the tab's commit fails. Say \"Never add a Co-Authored-By line\" instead. Nothing launched."
case "$CWD" in /*) ;; *) die "--cwd must be absolute: $CWD" ;; esac
[ -d "$CWD" ] || die "--cwd is not a directory: $CWD"
if [ -n "$OUT" ]; then case "$OUT" in /*) ;; *) die "--out must be absolute: $OUT" ;; esac; fi
case "$SERVER" in ""|http://?*|https://?*) ;; *) die "--server takes a http(s) URL, got: $SERVER" ;; esac
[ -x "$LAUNCH" ] || die "launcher not executable: $LAUNCH"
[ -r "$DB" ] || note "no opencode store at $DB yet — opencode creates it on first start"
kitty_up || die "kitty remote control unavailable.$KITTY_DIAG" 2

LAUNCHER="${CLAUDE_SESSION_ID:-${KITTY_WINDOW_ID:-}}"
LAUNCHER=$(printf '%s' "$LAUNCHER" | tr -d ' \t\r\n@')
[ -n "$LAUNCHER" ] || LAUNCHER=unknown

# The one-slot gate: tab_ledger_slot_holders (lib/tab-ledger.sh).
BRIEF_REF="brief:$(basename "$BRIEF")"
if [ -z "$SLOT_OVERRIDE" ]; then
  # The read runs in a subshell, so its own die (exit 2) leaves only the
  # subshell: without this, an unanswered read came back empty and the launch
  # went ahead with no slot check.
  holders=$(tab_ledger_slot_holders) || exit $?
  [ -z "$holders" ] || die "another seat holds the package-tab slot — nothing launched.
        live tab(s): $holders
        Re-run with --slot-override \"<reason>\" only when the overlap is deliberate."
  claim_out=$(claim_cli --check "$CWD" "$BRIEF_REF")
  if [ $? -eq 3 ]; then
    die "another live seat already holds $BRIEF_REF in $CWD — nothing launched.
        $(printf '%s' "$claim_out" | head -c 300)"
  fi
else
  note "slot override: $SLOT_OVERRIDE (another seat may hold the slot)"
fi

MSG="Read $BRIEF and carry it out in full. Run the commands rather than reasoning about them. Use absolute paths and 'git -C <dir> ...'."
[ -n "$OUT" ] && MSG="$MSG Write your findings to $OUT"

# The shared server has to be up before a client is pointed at it. On
# 2026-12-12T03:21:03Z a launch attached a tab to a server that had stopped
# answering, opencode's client exited on "Could not reach server ...", and the
# window closed under the launcher: the tab and a seat launch were wasted. One
# request to the server's own location route, bounded at
# OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS (default 2000 ms; a slow-but-alive
# server behind a tunnel can need more), decides it here.
# ANY HTTP status is alive, 401 included: a server that demands auth is up. Only
# a connection that never answered (refused, no DNS, no TLS, timeout) is dead.
#
# fetch directly rather than lib/opencode-server.mjs' requestJson: that client
# throws away a non-2xx answer (401 is its "unauthorized" failure), which would
# read a live server as dead. It also needs the service registry's password,
# while the probe has the URL the caller gave. Exit status is the answer: 0
# answered, 1 did not.
probe_server() { # $1 server URL
  local ms="${OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS:-2000}"
  case "$ms" in
    *[!0-9]*|0)
      printf 'opencode-tab: OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS=%s is not a positive integer; using the 2000 ms default\n' "$ms" >&2
      ms=2000 ;;
  esac
  if [ "$ms" -le 0 ]; then
    printf 'opencode-tab: OPENCODE_TAB_SERVER_PROBE_TIMEOUT_MS=%s is not a positive integer; using the 2000 ms default\n' "$ms" >&2
    ms=2000
  fi
  node --input-type=module -e '
    try {
      const r = await fetch(process.argv[1], { signal: AbortSignal.timeout(Number(process.argv[2])) });
      await r.body?.cancel();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  ' "${1%/}/api/debug/location" "$ms"
}

# The probe: one headless run on the asked model, before any tab opens. A
# provider with no credit answers 402 on the first turn and the tab would die
# there. The prompt is a positional argument and stdin is closed, as # headless guard requires. It runs in a throwaway directory (its session row
# names that directory, not $CWD) and always --standalone: it must not touch
# the shared service the tab may attach to. Exit 0 with a payment error in # last lines still fails, since a run can report a provider error and exit 0.
#
# The run leaves a session row in the store, and every session picker on that
# store lists it ("OK" sessions piled up by the dozen). So whatever the outcome,
# answered, failed or hung, the top-level sessions in the probe's own throwaway
# directory are deleted before any verdict: only the probe ever ran there. The
# delete goes through the launcher (`session delete` removes child sessions
# too), also --standalone; a delete that fails is reported, never fatal.
probe_sessions() {
  [ -r "$DB" ] || return 0
  node - "$DB" "$1" <<'JS' 2>/dev/null
process.emitWarning = () => {};
const { DatabaseSync } = require('node:sqlite');
const [db, dir] = process.argv.slice(2);
const d = new DatabaseSync(db, { readOnly: true });
const tables = d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_v2','session')").all().map((row) => row.name);
const ids = new Set();
for (const t of tables) for (const r of d.prepare(`SELECT id FROM ${t} WHERE directory = ? AND parent_id IS NULL`).all(dir)) ids.add(r.id);
for (const id of ids) console.log(id);
JS
}
delete_probe_sessions() {
  local id
  # Only ever a probe's own mktemp directory: a refactor that passed $CWD would delete the user's sessions.
  case "$1" in
    "${TMPDIR:-/tmp}"/opencode-tab-probe-*) ;;
    *) note "not deleting sessions in $1: not a probe directory"; return 0 ;;
  esac
  for id in $(probe_sessions "$1"); do
    "$LAUNCH" session delete --standalone "$id" </dev/null >/dev/null 2>&1 \
      || note "could not delete the probe's session $id; delete it with '$LAUNCH session delete $id'"
  done
  # Read back: a delete can exit 0 and leave the row (one store table missed), and a silent leftover is
  # how the rows piled up in the first place.
  for id in $(probe_sessions "$1"); do
    note "the probe's session $id is still in the store after its delete; delete it with '$LAUNCH session delete $id'"
  done
}
probe_model() {
  local probe_cwd out rc
  probe_cwd="$(mktemp -d "${TMPDIR:-/tmp}/opencode-tab-probe-XXXXXX")"
  out="$(cd "$probe_cwd" && timeout "$PROBE_TIMEOUT" "$LAUNCH" run --standalone -m "$MODEL" \
           "Reply with exactly the word OK and nothing else." </dev/null 2>&1)"; rc=$?
  delete_probe_sessions "$probe_cwd"
  rm -rf "$probe_cwd"
  if [ "$rc" -eq 124 ]; then
    die "probe of $MODEL hung for $PROBE_TIMEOUT s; nothing launched. A hang is the environment, not the provider. Re-run; if it repeats, run '$LAUNCH run --standalone -m $MODEL' by hand with stdin closed (< /dev/null)."
  fi
  if [ "$rc" -ne 0 ]; then
    die "probe of $MODEL failed: opencode exited $rc: $(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -1); nothing launched. Use --no-probe to skip the probe."
  fi
  if printf '%s\n' "$out" | tail -5 | grep -qiE '\b402\b|payment required|insufficient|credit'; then
    die "probe of $MODEL failed: opencode exited 0 but reported: $(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -1); nothing launched. Use --no-probe to skip the probe."
  fi
}
# Before the model probe, so a dead server costs neither tokens nor a tab. A
# --standalone launch has no shared server and is not probed.
[ -z "$SERVER" ] || probe_server "$SERVER" || die "shared server at $SERVER is not answering; nothing launched"
[ "$PROBE" = 1 ] && probe_model

if [ -n "$SERVER" ]; then ATTACH=(--server "$SERVER"); else ATTACH=(--standalone); fi
# The seat that dispatched this tab, exactly as claude-tab.sh records it. It rides in the
# window's launch env so a watchdog can read it from outside the tab's process (`kitty @ ls`
# lists each window's env) and treat the tab as covered by its dispatcher's ci-inbox-watch.
# A non-numeric or unset KITTY_WINDOW_ID names no window, so nothing is passed.
ENV_ARGS=()
case "${KITTY_WINDOW_ID:-}" in
  ""|*[!0-9]*) ;;
  *) ENV_ARGS+=(--env "AGENT_DISPATCHED_BY=$KITTY_WINDOW_ID") ;;
esac
# --role: the switchboard role the tab's first prompt claims, as claude-tab.sh does it.
[ -n "$ROLE" ] && ENV_ARGS+=(--env "AGENT_SEAT_ROLE=$ROLE")
START_MS=$(( $(date +%s) * 1000 ))
LAUNCH_ARGS=(mini "${ATTACH[@]}" --model "$MODEL")
[ -n "$AGENT" ] && LAUNCH_ARGS+=(--agent "$AGENT")
LAUNCH_ARGS+=(--prompt "$MSG")
WID=$(kitty @ launch --type=tab --tab-title "$TITLE" --cwd "$CWD" "${ENV_ARGS[@]}" \
        "$LAUNCH" "${LAUNCH_ARGS[@]}" 2>/dev/null)
case "$WID" in *[!0-9]*|"") die "kitty @ launch did not return a plain window id, got: '$WID'" ;; esac
# The window's pid, read fresh and retried while kitty does not answer; every
# later liveness check is a signal 0 to it, which asks kitty nothing. A kitty
# that never answered here is not a window that exited, and the tab is open.
WRC=0; tab_ledger_launch_pid "$WID" || WRC=$?
WPID=$LAUNCH_PID
if [ "$WRC" = 2 ]; then
  tab_ledger_add_row "$WID" "?" "$TITLE" "$CWD" "$BRIEF_REF"
  tab_ledger_die_unproven "$WID"
fi
[ "$WRC" = 0 ] && [ -n "$WPID" ] || { printf 'WINDOW_ID=%s\n' "$WID"; die "window $WID exited immediately after launch — run $LAUNCH mini ${ATTACH[*]} --model $MODEL by hand" 3; }
tab_ledger_add_row "$WID" "$WPID" "$TITLE" "$CWD" "$BRIEF_REF"
note "launched window $WID (pid $WPID) — $TITLE"

close_it() {
  kitty @ close-window --match "id:$WID" 2>/dev/null || true
  sed -i "/^$WID /d" "$STATE" 2>/dev/null || true
  claim_cli --release-owner "kitty:$WID" >/dev/null 2>&1 || true
}

# A session this launcher started and is now refusing must not outlive its
# window. On a shared server (`--server`) closing the tab leaves the run going
# headless with the brief still its first message: on 2026-12-05 such a seat
# claimed the `infra` role, refused the real seat's claim, and worked unseen.
# So tell the server that owns the session to stop it, and drop its
# beacon, before the window goes. A private server (`--standalone`) lives only
# as long as its client, so there is nothing to ask and no API call to make.
# Returns 1 when the server would not stop the session (it may still be running):
# a caller that is about to close the window checks it, because a window closed
# over a running session is the headless seat this function exists to prevent.
stop_launched_session() { # $1 session id
  local stopped=0
  [ -n "$1" ] || return 0
  if [ -n "$SERVER" ]; then
    "$LAUNCH" api POST "/api/session/$1/interrupt" --server "$SERVER" </dev/null >/dev/null 2>&1 \
      || { stopped=1; note "could not interrupt session $1 on $SERVER; stop it with '$LAUNCH api POST /api/session/$1/interrupt --server $SERVER'"; }
  fi
  node --input-type=module -e '
    const { releasePresence } = await import(process.argv[1]);
    releasePresence({ sessionId: process.argv[2] });
  ' "$PRESENCE_LIB" "$1" 2>/dev/null \
    || note "could not release the beacon of session $1; it ages out in 20 min"
  return "$stopped"
}

# The session's own title — the field a session list shows, the phone's
# included — which opencode derives from the brief's first line unless it is
# told otherwise, so every seat started from one brief read as that brief. It
# goes through lib/opencode-server.mjs' requestJson, the one HTTP client and
# service resolution the prompt path uses: no curl, no second transport. A
# refusal is reported with the session id and the reason and is never fatal —
# the session is running and the tab title is already set.
name_session() { # $1 session id, $2 name
  [ -n "$1" ] && [ -n "$2" ] || return 1
  OPENCODE_TAB_SERVER_LIB="$SERVER_LIB" node --input-type=module -e '
const { requestJson } = await import(process.env.OPENCODE_TAB_SERVER_LIB);
const r = await requestJson({
  apiPath: `/api/session/${encodeURIComponent(process.argv[1])}`,
  method: "PATCH",
  body: { title: process.argv[2] },
});
if (!r.ok) {
  console.error(`opencode-tab: could not name session ${process.argv[1]} "${process.argv[2]}": ${r.why}; the session runs and the tab title is set`);
  process.exit(1);
}
' "$1" "$2"
}

# The top-level sessions opencode created in $CWD since the launch whose FIRST
# user message is this launcher's own brief, as `id<TAB>provider/model[#variant]`,
# one line per match. Read-only; the store is WAL, so this never blocks it.
#
# The brief is the tie (agent-harness#110). It is unique per launch — it names
# the brief's absolute path, and the slot claim already refuses a second live
# seat on the same brief in the same cwd — so a session carrying another brief
# as its first user message is another tab's, however new its row is. Three
# launches started within a second in one cwd each took the neighbour's
# session when the proof was "the newest row". The tie itself lives in
# lib/opencode-client-session.mjs, the module that already resolves a window's
# session from its client's `--prompt` (agent-send and kitty-send refuse a
# window it cannot prove); this asks it about the prompt this launcher typed.
new_session() {
  [ -r "$DB" ] || return 0
  # The lib comes through the environment: `node -e` would make the module's own
  # CLI think the file in argv[1] started the process, and that CLI reads stdin.
  OPENCODE_TAB_CLIENT_SESSION="$CLIENT_SESSION_LIB" node --input-type=module -e '
const { sessionsOpenedWith } = await import(process.env.OPENCODE_TAB_CLIENT_SESSION);
const rows = sessionsOpenedWith(process.argv[1], { dbPath: process.argv[2], startMs: Number(process.argv[3]), cwd: process.argv[4] });
// null is "cannot tell" (an unreadable store), which is no proof either.
if (!rows) process.exit(0);
for (const r of rows) {
  let m = {};
  try { m = JSON.parse(r.model || "{}"); } catch {}
  const v = m.variant && m.variant !== "default" ? `#${m.variant}` : "";
  console.log(`${r.id}\t${m.providerID ?? "?"}/${m.id ?? "?"}${v}`);
}
' "$MSG" "$DB" "$START_MS" "$CWD" </dev/null 2>/dev/null
}

beacon=0; SESSION=""; GOT=""; AMBIG=0
for _ in $(seq 1 45); do
  sleep 2
  if ! kill -0 "$WPID" 2>/dev/null; then
    printf 'WINDOW_ID=%s\n' "$WID"
    sed -i "/^$WID /d" "$STATE" 2>/dev/null || true
    # The by-hand line this used to print cannot be followed: `mini` with no TTY
    # stdout refuses the run. The client's own log says why the client exited,
    # and the server names what it was trying to reach.
    if [ -n "$SERVER" ]; then
      die "window $WID exited before it was proven started; the client's log is $LOG and the server it attached to was $SERVER" 3
    fi
    die "window $WID exited before it was proven started; the client's log is $LOG" 3
  fi
  beacons=$(presence_json 2>/dev/null || true)
  if [ "$beacon" = 0 ] && printf '%s' "$beacons" | jq -e --argjson w "$WID" '.beacons[] | select(.windowId == $w)' >/dev/null 2>&1; then
    beacon=1
  fi
  lines=$(new_session)
  if [ -n "$lines" ]; then
    # A session another window's beacon already names is that tab's session,
    # not this one's: two tabs opened in one cwd within a couple of seconds
    # can match the same brief only if the slot claim let a second seat in.
    found=0; SESSION=""; GOT=""
    while IFS=$'\t' read -r cand got; do
      [ -n "$cand" ] || continue
      if printf '%s' "$beacons" | jq -e --arg s "$cand" --argjson w "$WID" \
           '[.beacons[] | select(.sessionId == $s and .windowId != null and .windowId != $w)] | length == 0' >/dev/null 2>&1; then
        found=$((found + 1)); SESSION=$cand; GOT=$got
      fi
    done <<< "$lines"
    # Two sessions carrying this exact brief as their first message, none
    # claimed by another window: which one this window opened is unprovable,
    # so no id is printed. The pass keeps polling, because the other tab's
    # beacon may yet arrive and settle it.
    if [ "$found" -gt 1 ]; then AMBIG=$found; SESSION=""; GOT=""; fi
  fi
  # The session row is the proof of start; waiting for someone else's beacon
  # for the full 90 s is what made a new tab look unstarted (and made the
  # launch take 90 s) when nothing was ever going to write one.
  [ -n "$SESSION" ] && break
done

printf 'WINDOW_ID=%s\n' "$WID"
# A `#default` variant is the same run as none, as the store records it.
WANT="${MODEL%#default}"
if [ -n "$SESSION" ] && [ "$GOT" != "$WANT" ]; then
  stop_launched_session "$SESSION"
  close_it
  die "session $SESSION is on model $GOT but was launched as $MODEL — the window was closed at once." 3
fi
# The proven session is registered before the role is waited on: its presence beacon (the
# launcher's own when the session wrote none), and its name in the session list. A launch that
# stops on its role at exit 3 leaves its window open and running, and a window with no beacon
# and no name cannot be told from any other; it must still be listed by --who and closable by
# the CLOSE_WITH line below.
if [ -n "$SESSION" ]; then
  # A beacon for this window that names another session (or none) does not bind the session proved here:
  # readers bind a seat by the session id its beacon carries, so only a beacon naming THIS session counts
  # as confirmed; any other case records this launch's own beacon below.
  beacon_named=0
  if printf '%s' "$(presence_json 2>/dev/null || true)" | jq -e --argjson w "$WID" --arg s "$SESSION" \
       '.beacons[] | select(.windowId == $w and .sessionId == $s)' >/dev/null 2>&1; then
    beacon_named=1
  fi
  if [ "$beacon_named" = 1 ]; then
    note "confirmed: presence beacon for window $WID, session $SESSION on $GOT"
  else
    record_launch_beacon "$SESSION" "$WID" "$WPID" \
      || note "could not record a presence beacon for session $SESSION; --who will not list this tab until the session writes one itself"
    note "confirmed: session $SESSION on $GOT in window $WID (no beacon was there, so this launcher recorded one: session, window and client pid $WPID)"
  fi
  if [ -n "$SEAT_NAME" ]; then
    name_session "$SESSION" "$SEAT_NAME" || true
  else
    note "the session keeps opencode's title: --title has nothing after its 'opencode: ' prefix and --seat-name was not given"
  fi
fi
# --role: the launch is proven only once the store shows the session holding the role (the wait
# and the store read claude-tab.sh uses). On a private server (--standalone) the seat's plugin
# claims AGENT_SEAT_ROLE from its own environment on its first prompt and declines a live
# holder's role without a word. On a shared server (--server) the plugin runs inside the server,
# whose environment never held the role, so nothing there claims: the launcher makes the claim
# for the session it proved, through the same function. A refused claim stops the session and
# closes the window, like a wrong model: a seat that would run without its role must not run.
# The close is read back, and a session the server would not stop keeps its window. Nothing
# recorded, or a store that cannot be read, is the unproven exit 3, window left open.
if [ -n "$SESSION" ] && [ -n "$ROLE" ]; then
  [ -n "$SERVER" ] && tab_ledger_claim_for "$ROLE" "$SESSION" "$WID" "$CWD"
  RRC=0; tab_ledger_assert_role "$ROLE" "$SESSION" || RRC=$?
  case "$RRC" in
    0) note "role $ROLE claimed by session $SESSION" ;;
    4) if ! stop_launched_session "$SESSION"; then
         printf 'SESSION=%s\nCLOSE_WITH=%s --close %s\n' "$SESSION" "$0" "$WID"
         die "session $SESSION did not get role $ROLE: $ROLE_CLAIM_WHY. The server would not stop the session ($LAUNCH api POST /api/session/$SESSION/interrupt --server $SERVER stops it), so window $WID is left open rather than closed over a running session." 3
       fi
       if tab_ledger_close_confirmed "$WID"; then
         die "session $SESSION did not get role $ROLE: $ROLE_CLAIM_WHY. The window was closed and the session stopped; nothing is running for this launch. Free the role (close its holder, or claim it with agent-send --claim-role $ROLE --take-over) and launch again." 4
       fi
       printf 'SESSION=%s\nCLOSE_WITH=%s --close %s\n' "$SESSION" "$0" "$WID"
       die "session $SESSION did not get role $ROLE: $ROLE_CLAIM_WHY. The session was stopped, but window $WID is still open (kitty did not remove it after close-window, or did not answer): close it with $0 --close $WID." 3 ;;
    *) printf 'SESSION=%s\nCLOSE_WITH=%s --close %s\n' "$SESSION" "$0" "$WID"
       die "role $ROLE not proven: $ROLE_CLAIM_WHY. Window $WID is left open: look at it before relaunching, it may be running without its role." 3 ;;
  esac
fi
if [ -n "$SESSION" ]; then
  printf 'SESSION=%s\n' "$SESSION"
  [ -n "$OUT" ] && printf 'OUT=%s\n' "$OUT"
  printf 'CLOSE_WITH=%s --close %s\n' "$0" "$WID"
  exit 0
fi
if [ "$AMBIG" -gt 0 ]; then
  note "not proven: $AMBIG sessions in $CWD carry this brief as their first message and no other window's beacon claims either, so which one window $WID opened cannot be told. Look at window $WID; nothing printed is safe to name a seat by."
  exit 3
fi
note "not proven within 90 s (beacon=$beacon session=none): no session in $CWD carries this brief as its first user message — go look at window $WID before assuming it is working"
exit 3
