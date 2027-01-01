#!/usr/bin/env bash
# Launch Claude Code in its OWN titled kitty tab with a brief, and PROVE it started on the asked model.
#
# --help prints everything between HELP-BEGIN and HELP-END below, never from a second copy.
# HELP-BEGIN
# Usage:
#   claude-tab.sh --title "claude: <what this is>" --brief /abs/brief.md \
#                 --model opus|sonnet|haiku|fable|<full model id> [--rc [NAME]]
#                 [--out /abs/out.md] [--cwd /abs/repo] [--slot-override "<reason>"]
#                 [--role NAME]
#   claude-tab.sh --seat --title "claude: <name>" --model ... [--rc [NAME]]
#                 [--brief /abs/brief.md] [--cwd /abs/repo]
#   claude-tab.sh --resume <session-id> --title "claude: <name>" --model ...
#                 [--rc [NAME]] [--brief /abs/brief.md]
#   claude-tab.sh --seat --title ... --model ... --role NAME --reseat <window-id>
#   claude-tab.sh --list | --close <window-id> [--after-loka]   (lib/tab-ledger.sh, shared with opencode-tab.sh)
#   claude-tab.sh --retire <window-id> [--as <session-id>]
#   claude-tab.sh --help | -h
#
#   --rc [NAME]  start the session with Remote Control on, named NAME (default:
#                the --title), and require the bridge-session row as proof
#   --role NAME  start the session with AGENT_SEAT_ROLE=NAME in its environment:
#                its first prompt claims the seat role (mail for `--to role:NAME`
#                then follows this session; see agent-send.mjs --claim-role).
#                The launch is proven only when the store shows the session
#                holding the role: a live holder, a closed seat or an unreadable
#                store closes the window and exits 4 naming why; a claim that
#                recorded nothing within 30 s exits 3 with the window left open.
#                The session is also started with --name <title>, so the kitty
#                window title is the tab title, not the first prompt.
#   (always)     when the launcher has a numeric KITTY_WINDOW_ID the window is also
#                started with AGENT_DISPATCHED_BY=<that id>, for seats and package
#                tabs alike. the companion repo's coordination hint reads it and treats
#                the dispatcher's own claims and presence as advisory, not blocking.
#   --seat       an overseer seat, not a package tab: no state row, so it never
#                holds the one-slot gate, no slot check and no brief claim, and
#                --brief is optional (without one a fixed greeting starts the
#                session, so the start can still be proven). For a tab that
#                lives all day, such as the login seat (claude-login-seats.sh).
#   --snapshot-model M  a model recorded by claude-resume-set: used only when no --model is given.
#   --resume ID  reopen an existing session (claude --resume ID) as a seat. The
#                cwd is the session's own, read from its transcript (a --cwd
#                that differs is refused); a session live in another process
#                (its registry pid alive with the same procStart) is refused.
#                Without --brief a fixed greeting says the background work is
#                gone. Proof: an assistant row on --model written AFTER the
#                launch and, with --rc, the new process's registry record
#                holding a bridgeSessionId. claude-resume-set.sh replays a
#                whole snapshot of sessions through this.
#   --reseat ID  replace the seat in window ID: the new seat's first prompt claims
#                --role with `agent-send --claim-role NAME --take-over`, then runs
#                `claude-tab.sh --retire ID`; the launcher then proves BOTH from
#                the store (role held by the new session, handover retired) and
#                exits 3 naming the missing half. Needs --role; implies --seat.
#   --close ID --after-loka  close window ID, which this script did not launch, once
#                its seat is shown to be finished: the session in the window sent ONE
#                message whose whole text is "LOKA-DONE <its session id>" after it
#                started (read from the store), holds no seat role claimed after that
#                marker (the marker itself releases the roles it held), has no mail
#                or prompt newer than that message, and is idle. Role-store events
#                (a takeover notice) are not mail. The sender is self-asserted, so
#                the marker can be forged. Refuses the caller's own window (exit 22),
#                a busy seat (23), and a window with no Claude Code session, no
#                marker, a role claimed after it or later activity (24, naming
#                which). Plain --close still refuses a window this script did not
#                launch.
#                A window that runs an OpenCode client is judged on its session
#                instead of a marker: the window hosts exactly one session (read
#                from the client's process arguments), that session is archived,
#                has no turn running, holds no seat role and no resource lease,
#                and has no mail or turn newer than the archive. The session now
#                in the window is judged, never a remembered one, and the window
#                is read again immediately before the close (a reused id refuses,
#                exit 24). A session or store that cannot be read refuses (1),
#                kitty that does not answer refuses (2).
#                AGENT_CLOSE_OPENCODE_FINISHED=off switches the OpenCode half off
#                (unset or "on": enabled; any other value refuses).
#                opencode-tab.sh --close <id> --after-loka is the same route.
#   --retire ID  close window ID, which this script did not launch, only for the
#                session that took its role over: a handover row written by
#                `agent-send --claim-role ... --take-over` must name ID and the
#                caller (CLAUDE_CODE_SESSION_ID, or --as: the caller's identity is
#                self-asserted, so --as can impersonate a taker; the row still
#                has to exist), the window's pid must be the recorded one, the
#                session in the window must be the displaced one, ID must not be the caller's own window, and
#                the displaced seat must be idle. On success it also releases the
#                window's kitty:ID claims and marks the handover retired.
#
# --cwd must be a folder Claude Code trusts, itself or through a folder above
# it; an untrusted one is refused (exit 1). A throwaway folder under /tmp is
# not trusted: make it under a trusted tree, e.g. mktemp -d ~/Development/.x-XXXX.
# --dangerously-skip-permissions does not skip the trust prompt (2026-09-29).
#
# Exit codes, the same table as opencode-tab.sh:
#   0  launched AND proven: a new Claude Code session file in --cwd whose first
#      assistant turn ran on --model (and, with --rc, a bridge-session row);
#      with --resume, the rows past the pre-launch offset, as above
#   1  precondition failed (bad args, relative path, missing file, untrusted
#      folder, slot held)
#   2  kitty remote control unavailable — CALLER MUST FALL BACK TO HEADLESS AND SAY SO
#   3  launched but not proven (window id still printed; a wrong model closes it;
#      kitty that stops answering after the launch leaves it open, recorded and
#      claimed: never relaunch or fall back to headless on 3);
#      with --reseat, also: the role was not claimed or the old window not retired;
#      with --role, also: the claim recorded nothing (window left open, look at it);
#      a first turn rejected as oauth_org_not_allowed is named with its transcript
#      (window left open showing the error; if the pid already died, the named
#      message and transcript path are the deliverable)
#   4  with --role: the seat started but its role claim was refused or the role store
#      could not be read; the window was closed, nothing is running, relaunch once the
#      role is free
#
# --retire exit codes (0 retired, or the window was already gone; 1 and 2 as above):
#   20  no usable handover: none names the window, it names another session as
#       taker, or it was already retired
#   21  the window's pid is not the one recorded: the id was reused
#   22  the id is the caller's own window
#   23  the displaced seat is not idle (busy, or its state cannot be proven)
#
# --close ID --after-loka exit codes (0 closed, or the window was already gone; 1 and 2 as above):
#   22  the id is the caller's own window
#   23  the seat is not idle (busy, or its state cannot be proven)
#   24  no finished proof: no session, no LOKA-DONE marker, a role claimed AFTER
#       the marker, or activity after the marker (a role held when the marker was
#       sent is ended by it, not a refusal); for an OpenCode window: a session that
#       is not archived or not the only one the window shows, a role, mail or a
#       turn after the archive, or a window that changed between the check and
#       the close
#   25  the session holds a live resource lease, or waits in a resource queue
# HELP-END
#
# The Claude Code sibling of opencode-tab.sh (2026-09-29). Like opencode, the
# brief goes in as the initial prompt argument, so no keystrokes are sent. The
# proof is Claude Code's own transcript: it writes
# <config>/projects/<encoded cwd>/<session>.jsonl, whose rows carry `cwd`,
# `message.model` on each assistant row, and a `bridge-session` row
# when Remote Control is on. A file that was not there before the launch is
# the tab's; nothing is read off the screen.
#
# Shared with opencode-tab.sh through lib/tab-ledger.sh, on purpose: the state
# file and its row format (`WID PID @LAUNCHER TITLE`), so `--list` shows
# these tabs and `--close` refuses a window none of them launched; the
# one-slot gate; and the `brief:<basename>` claim in the companion repo's
# task-claim.mjs.
#
# Test seams: CLAUDE_TAB_BIN (the command the tab execs), CLAUDE_TAB_PROJECTS
# (the transcripts root), CLAUDE_TAB_CONFIG (the .claude.json holding folder
# trust), SWITCHBOARD_TASK_CLAIM (lib/tab-ledger.sh).

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

die()  { printf '%s\n' "claude-tab: $1" >&2; exit "${2:-1}"; }
note() { printf '%s\n' "claude-tab: $*" >&2; }
# STATE, kitty_up, config_root, claim_cli, win_pid, tab_ledger_list/close.
. "$HERE/../lib/tab-ledger.sh"
CLAUDE_BIN="${CLAUDE_TAB_BIN:-claude}"
PROJECTS="${CLAUDE_TAB_PROJECTS:-${CLAUDE_CONFIG_DIR:-"$HOME"/.claude}/projects}"
CLAUDE_JSON="${CLAUDE_TAB_CONFIG:-${CLAUDE_CONFIG_DIR:-"$HOME"}/.claude.json}"

case "${1:-}" in
  --help|-h) sed -n '/^# HELP-BEGIN$/,/^# HELP-END$/p' "$0" | sed -e '1d;$d' -e 's/^# \?//'; exit 0 ;;
  # lib/tab-ledger.sh owns --list and --close, including the refusal of a
  # window no launcher recorded and the release of the window's brief claim.
  --list) tab_ledger_list; exit $? ;;
  --close)
    case "${3:-}" in
      "") CLOSE_HINT=$'\n        If its seat finished /loka and sent its LOKA-DONE marker, or it is an OpenCode seat whose session is archived, close it with --close <id> --after-loka.' tab_ledger_close "${2:-}"; exit $? ;;
      --after-loka) [ $# -le 3 ] || die "--close <id> --after-loka takes no further argument, got: $4"
                    tab_ledger_close_finished "${2:-}"; exit $? ;;
      *) die "--close takes a window id and optionally --after-loka, got: $3" ;;
    esac ;;
  --retire)
    RETIRE_AS="${CLAUDE_CODE_SESSION_ID:-}"
    case "${3:-}" in
      "") ;;
      --as) RETIRE_AS="${4:-}"; [ -n "$RETIRE_AS" ] || die "--as needs a session id" ;;
      *) die "--retire takes a window id and optionally --as <session-id>, got: $3" ;;
    esac
    tab_ledger_retire "${2:-}" "$RETIRE_AS"; exit $? ;;
esac

TITLE=""; BRIEF=""; OUT=""; MODEL=""; SNAP_MODEL=""; CWD="$PWD"; CWD_SET=0; SLOT_OVERRIDE=""; RC=0; RC_NAME=""; SEAT=0; RESUME=""; ROLE=""; RESEAT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --title) TITLE="${2:-}"; shift 2 ;;
    --brief) BRIEF="${2:-}"; shift 2 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --model|-m) MODEL="${2:-}"; shift 2 ;;
    --snapshot-model) SNAP_MODEL="${2:-}"; shift 2 ;;
    --cwd) CWD="${2:-}"; CWD_SET=1; shift 2 ;;
    --resume) RESUME="${2:-}"; shift 2 ;;
    --role) ROLE="${2:-}"; shift 2 ;;
    --reseat) RESEAT="${2:-}"; shift 2 ;;
    --slot-override) SLOT_OVERRIDE="${2:-}"; shift 2 ;;
    --seat) SEAT=1; shift ;;
    --rc)
      RC=1; shift
      case "${1:-}" in ""|--*) ;; *) RC_NAME="$1"; shift ;; esac ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

[ -n "$TITLE" ] || die "--title is required"
if [ -n "$ROLE" ] && ! printf '%s' "$ROLE" | /usr/bin/grep -Eq '^[a-z0-9][a-z0-9-]{0,63}$'; then
  die "--role must match [a-z0-9][a-z0-9-]{0,63}, got: '$ROLE'"
fi
if [ -n "$RESEAT" ]; then
  case "$RESEAT" in *[!0-9]*) die "--reseat takes a numeric window id, got: $RESEAT" ;; esac
  [ -n "$ROLE" ] || die "--reseat needs --role: the new seat takes that role from the seat in window $RESEAT"
  [ -z "$RESUME" ] || die "--reseat and --resume do not combine"
  # The operator's reseat rules, under the same config root as the other files
  # the briefs name: a fresh seat that has not run a reseat learns them the hard
  # way (four avoidable mistakes on 2026-11-27). Checked before launch: the
  # skill moved once (seat-refresh-restart -> fleet, 2026-11-30) and the prompt
  # kept naming the old path for a week, so a missing file is a refusal.
  RESEAT_RULES="$(config_root)/skills/fleet/references/reseat-one-seat.md"
  [ -f "$RESEAT_RULES" ] || die "--reseat: the reseat rules the new seat must read are missing: $RESEAT_RULES" 2
  # Taking the role from the wrong seat would leave the named window open.
  HOLDER=$(node "$HERE/seat-handover.mjs" holder "$ROLE") || die "could not read the role store — nothing launched"
  [ "$(printf '%s' "$HOLDER" | jq -r .held)" = true ] \
    || die "nobody holds role $ROLE, so there is no seat in window $RESEAT to replace. Nothing launched."
  [ "$(printf '%s' "$HOLDER" | jq -r .window)" = "$RESEAT" ] \
    || die "role $ROLE is held by window $(printf '%s' "$HOLDER" | jq -r '.window // "(unknown)"'), not window $RESEAT. Nothing launched."
  # A replacement is a seat: no state row, no slot, no brief claim.
  SEAT=1
fi
# A model recorded by claude-resume-set stands only when none was named: the launcher around this
# script (the launcher of the companion configuration repo) lets a role's agent model outrank it first.
[ -n "$MODEL" ] || MODEL="$SNAP_MODEL"
[ -n "$MODEL" ] || die "--model is required: a tab on the account default is the run nobody chose"
case "$MODEL" in
  opus|sonnet|haiku|fable|claude-*) ;;
  *) die "--model takes opus, sonnet, haiku, fable or a full claude-* id, got: $MODEL" ;;
esac
if [ -n "$RESUME" ]; then
  case "$RESUME" in
    *[!A-Za-z0-9-]*|"") die "--resume takes a session id (letters, digits and '-'), got: $RESUME" ;;
  esac
  # A resumed session reopens a tab that was already there: it is a seat, so
  # it neither checks nor holds the package-tab slot.
  SEAT=1
fi
[ -n "$BRIEF" ] || [ "$SEAT" = 1 ] || die "--brief is required"
if [ -n "$BRIEF" ]; then
  case "$BRIEF" in /*) ;; *) die "--brief must be absolute (it resolves against the tab's cwd): $BRIEF" ;; esac
  [ -r "$BRIEF" ] || die "--brief not readable: $BRIEF"
  # The shared brief lint (lib/brief-lint.sh), without a per-line byte cap: the brief goes in
  # as the initial prompt here, and Claude Code does not cut a line.
  . "$HERE/../lib/brief-lint.sh"
  PLACEHOLDERS=$(brief_placeholder_lines "$BRIEF")
  [ -z "$PLACEHOLDERS" ] || die "brief line(s) $PLACEHOLDERS carry a bare #N placeholder outside backticks: a tab copies it
        into a commit subject or PR body. Name the real issue number, or quote the example in backticks. Nothing launched."
  TRAILERS=$(brief_trailer_lines "$BRIEF")
  [ -z "$TRAILERS" ] || die "brief line(s) $TRAILERS ask for a Co-Authored-By trailer: the commit hooks refuse AI authorship
        trailers, so the tab's commit fails. Say \"Never add a Co-Authored-By line\" instead. Nothing launched."
fi
. "$HERE/../lib/claude-session.sh"
RESUME_FILE=""
if [ -n "$RESUME" ]; then
  RESUME_FILE=$(ls -1 "$PROJECTS"/*/"$RESUME.jsonl" 2>/dev/null | head -1)
  [ -n "$RESUME_FILE" ] || die "no transcript for session $RESUME under $PROJECTS — nothing launched"
  # The session's own cwd, off its first row that names one; grep, not jq,
  # because a long session's transcript runs to tens of MB.
  RCWD=$(grep -m1 -o '"cwd":"[^"]*"' "$RESUME_FILE" | sed 's/^"cwd":"//; s/"$//')
  [ -n "$RCWD" ] || die "transcript $RESUME_FILE names no cwd — nothing launched"
  if [ "$CWD_SET" = 1 ] && [ "$(readlink -f "$CWD")" != "$(readlink -f "$RCWD")" ]; then
    die "session $RESUME ran in $RCWD, not in $CWD — nothing launched"
  fi
  CWD=$RCWD
  # Two processes on one session both append to its transcript.
  if LIVE=$(claude_live_record_of "$RESUME"); then
    die "session $RESUME is live in pid $(printf '%s' "$LIVE" | jq -r .pid) — close that one first; nothing launched"
  fi
fi
case "$CWD" in /*) ;; *) die "--cwd must be absolute: $CWD" ;; esac
[ -d "$CWD" ] || die "--cwd is not a directory: $CWD"
if [ -n "$OUT" ]; then case "$OUT" in /*) ;; *) die "--out must be absolute: $OUT" ;; esac; fi
command -v "$CLAUDE_BIN" >/dev/null 2>&1 || die "claude binary not found: $CLAUDE_BIN"
# A folder Claude Code has not trusted stops at the trust prompt, which no
# brief can answer: the first live launch sat there until the 90 s ran out
# (2026-09-29). Trust is inherited, so the cwd or any ancestor must carry
# hasTrustDialogAccepted in the user config.
trusted() {
  local d
  d=$(readlink -f "$CWD")
  while :; do
    [ "$(jq -r --arg d "$d" '.projects[$d].hasTrustDialogAccepted // false' "$CLAUDE_JSON" 2>/dev/null)" = true ] && return 0
    [ "$d" = / ] && return 1
    d=$(dirname "$d")
  done
}
if [ -r "$CLAUDE_JSON" ]; then
  trusted || die "Claude Code has not trusted $CWD or any folder above it, so the tab would stop at the trust prompt — nothing launched.
        Run claude there once and accept, or launch in a trusted folder (a throwaway one: mktemp -d under a trusted tree)."
else
  note "no Claude Code config at $CLAUDE_JSON — folder trust not checked"
fi
kitty_up || die "kitty remote control unavailable.$KITTY_DIAG" 2
[ "$RC" = 1 ] && [ -z "$RC_NAME" ] && RC_NAME="$TITLE"

LAUNCHER="${CLAUDE_SESSION_ID:-${KITTY_WINDOW_ID:-}}"
LAUNCHER=$(printf '%s' "$LAUNCHER" | tr -d ' \t\r\n@')
[ -n "$LAUNCHER" ] || LAUNCHER=unknown

# The one-slot gate: tab_ledger_slot_holders (lib/tab-ledger.sh).
BRIEF_REF="brief:$(basename "${BRIEF:-none}")"
if [ "$SEAT" = 1 ]; then
  : # a seat is not a package tab: it neither checks nor holds the slot
elif [ -z "$SLOT_OVERRIDE" ]; then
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

# Claude Code names the transcript dir after the resolved cwd with every
# character outside [A-Za-z0-9-] turned into '-' (scripts/lib/project-path.mjs
# in the companion configuration repo).
TDIR="$PROJECTS/$(readlink -f "$CWD" | sed 's/[^A-Za-z0-9-]/-/g')"
BEFORE=$(ls -1 "$TDIR" 2>/dev/null | grep '\.jsonl$' | tr '\n' ' ')
# A resumed session appends to the transcript it already has, so its proof is
# read only past the byte offset the file had before the launch.
OFFSET=0
[ -n "$RESUME_FILE" ] && OFFSET=$(stat -c %s "$RESUME_FILE")

if [ -n "$RESEAT" ]; then
  # The new seat does the handover itself: its own session id is the taker the
  # store must name. The store pin travels in the commands, because kitty starts
  # the window from its own environment, not this one's.
  PIN=""
  [ -n "${AGENT_SWITCHBOARD_DB:-}" ] && PIN="AGENT_SWITCHBOARD_DB=$(printf '%q' "$AGENT_SWITCHBOARD_DB") "
  # The take-over names the holder this launcher just read: a live old seat is only
  # displaced by an expectation, and the sender refuses if the row moved meanwhile.
  RESEAT_HOLDER=$(printf '%s' "$HOLDER" | jq -r .session)
  MSG="This tab replaces the seat in window $RESEAT (claude-tab.sh --reseat${RC_NAME:+, Remote Control \"$RC_NAME\"}). Before anything else run these two commands in order and read their output: 1) ${PIN}node $HERE/agent-send.mjs --claim-role $ROLE --take-over --expect-holder $RESEAT_HOLDER   2) ${PIN}$HERE/claude-tab.sh --retire $RESEAT   The second closes the old window and refuses, with an exit code and a reason, when closing it is not safe: report that reason and do not close the window another way. Then read $RESEAT_RULES, the operator's rules for handing one seat to a fresh tab, and follow them."
  if [ -n "$BRIEF" ]; then MSG="$MSG Then read $BRIEF and carry it out in full."
  else MSG="$MSG Then reply with one line saying you are ready, then wait for instructions."; fi
elif [ -n "$BRIEF" ]; then
  MSG="Read $BRIEF and carry it out in full. Run the commands rather than reasoning about them. Use absolute paths and 'git -C <dir> ...'."
  [ -n "$OUT" ] && MSG="$MSG Write your findings to $OUT"
elif [ -n "$RESUME" ]; then
  MSG="This session was resumed by claude-tab.sh --resume${RC_NAME:+, with Remote Control \"$RC_NAME\"}. Every background command, watcher and wait you had started is gone. Check what is still true before going on, then reply with one line on where you stand."
else
  MSG="This tab was opened as an overseer seat by claude-tab.sh --seat${RC_NAME:+, with Remote Control \"$RC_NAME\"}. Reply with one line saying you are ready, then wait for instructions."
fi

ARGS=("$CLAUDE_BIN" --model "$MODEL" --name "$TITLE")
[ "$RC" = 1 ] && ARGS+=(--remote-control "$RC_NAME")
[ -n "$RESUME" ] && ARGS+=(--resume "$RESUME")
ARGS+=("$MSG")
ENV_ARGS=()
# A reseat claims its role in the first prompt with --take-over, so the env
# claim (which declines a live holder, and would take a dead one without
# leaving a handover row) is left out.
[ -n "$ROLE" ] && [ -z "$RESEAT" ] && ENV_ARGS=(--env "AGENT_SEAT_ROLE=$ROLE")
case "${KITTY_WINDOW_ID:-}" in
  ""|*[!0-9]*) ;;
  *) ENV_ARGS+=(--env "AGENT_DISPATCHED_BY=$KITTY_WINDOW_ID") ;;
esac
# kitty starts the tab from its OWN environment, not this script's: a store pin
# here (a test drive or a drill with a private store) must be passed on, or the
# seat's hooks write to whatever store kitty itself was started with.
[ -n "${AGENT_SWITCHBOARD_DIR:-}" ] && ENV_ARGS+=(--env "AGENT_SWITCHBOARD_DIR=$AGENT_SWITCHBOARD_DIR")
[ -n "${AGENT_SWITCHBOARD_DB:-}" ] && ENV_ARGS+=(--env "AGENT_SWITCHBOARD_DB=$AGENT_SWITCHBOARD_DB")
WID=$(kitty @ launch --type=tab --tab-title "$TITLE" --cwd "$CWD" "${ENV_ARGS[@]}" "${ARGS[@]}" 2>/dev/null)
case "$WID" in *[!0-9]*|"") die "kitty @ launch did not return a plain window id, got: '$WID'" ;; esac
# The window's pid, read fresh and retried while kitty does not answer; every
# later liveness check is a signal 0 to it, which asks kitty nothing. A kitty
# that never answered here is not a window that exited, and the tab is open.
WRC=0; tab_ledger_launch_pid "$WID" || WRC=$?
WPID=$LAUNCH_PID
if [ "$WRC" = 2 ]; then
  [ "$SEAT" = 1 ] || tab_ledger_add_row "$WID" "?" "$TITLE" "$CWD" "$BRIEF_REF"
  tab_ledger_die_unproven "$WID"
fi
[ "$WRC" = 0 ] && [ -n "$WPID" ] || { printf 'WINDOW_ID=%s\n' "$WID"; die "window $WID exited immediately after launch — run $CLAUDE_BIN --model $MODEL by hand" 3; }
[ "$SEAT" = 1 ] || tab_ledger_add_row "$WID" "$WPID" "$TITLE" "$CWD" "$BRIEF_REF"
note "launched window $WID (pid $WPID) — $TITLE"

close_it() {
  kitty @ close-window --match "id:$WID" 2>/dev/null || true
  sed -i "/^$WID /d" "$STATE" 2>/dev/null || true
  claim_cli --release-owner "kitty:$WID" >/dev/null 2>&1 || true
}

# An alias names a family: `opus` matches claude-opus-5-5. A full id matches
# itself, with or without a context suffix such as [1m].
model_ok() {
  case "$MODEL" in
    claude-*) [ "$1" = "${MODEL%%\[*}" ] ;;
    *) case "$1" in "claude-$MODEL"-*|"claude-$MODEL") return 0 ;; *) return 1 ;; esac ;;
  esac
}

# The transcript this launch writes, once Claude Code has created it: the
# newest .jsonl in the cwd's projects dir that was not there before.
discover_session() {
  local f
  [ -z "$SESSION" ] || return 0
  for f in $(ls -1t "$TDIR" 2>/dev/null | grep '\.jsonl$'); do
    case " $BEFORE " in *" $f "*) continue ;; esac
    SESSION="$TDIR/$f"; break
  done
}

# The synthetic auth rejection in this launch's transcript rows, or nothing
# (lib/claude-session.sh). Read only on failure paths: a synthetic row before
# a successful turn is ordinary and proves normally.
auth_error_in_session() {
  [ -n "$SESSION" ] && [ -f "$SESSION" ] || return 0
  tail -c +"$((OFFSET + 1))" "$SESSION" 2>/dev/null | claude_synthetic_auth_error | head -1
}

# How the caller closes this window. --close refuses a window with no state
# row, so a seat names kitty's own close; a package tab closes through --close.
print_close_with() {
  if [ "$SEAT" = 1 ]; then printf 'CLOSE_WITH=kitty @ close-window --match id:%s\n' "$WID"
  else printf 'CLOSE_WITH=%s --close %s\n' "$0" "$WID"; fi
}

SESSION="$RESUME_FILE"; GOT=""; BRIDGE=0
for _ in $(seq 1 45); do
  sleep 2
  if ! kill -0 "$WPID" 2>/dev/null; then
    printf 'WINDOW_ID=%s\n' "$WID"
    sed -i "/^$WID /d" "$STATE" 2>/dev/null || true
    discover_session
    AUTH_ERR=$(auth_error_in_session)
    if [ -n "$AUTH_ERR" ]; then
      # The window died with its pid, so it cannot be left open showing the
      # rejection (#5500): the named failure plus the transcript path is the
      # deliverable, never the generic exited-before-proven teardown.
      [ -n "$SESSION" ] && printf 'SESSION=%s\n' "$SESSION"
      die "window $WID exited before it was proven started: its first turn was rejected with $AUTH_ERR (transcript $SESSION) — the subscription or organization behind this login is not allowed to use it; pay or renew at https://claude.ai/settings/billing, or have the organization admin allow it, then relaunch" 3
    fi
    die "window $WID exited before it was proven started — run $CLAUDE_BIN --model $MODEL by hand to see why" 3
  fi
  discover_session
  [ -n "$SESSION" ] || continue
  # The first assistant turn's model (lib/claude-session.sh says why no grep).
  [ -n "$GOT" ] || GOT=$(tail -c +"$((OFFSET + 1))" "$SESSION" 2>/dev/null | claude_assistant_models | head -1)
  if [ "$RC" = 1 ] && [ "$BRIDGE" = 0 ]; then
    if [ -n "$RESUME" ]; then
      # The transcript's bridge-session row carries no timestamp, so an old one
      # proves nothing; the live registry record of the new process does.
      claude_live_record_of "$RESUME" | jq -e '.bridgeSessionId | strings | length > 0' >/dev/null 2>&1 && BRIDGE=1
    else
      grep -q '"type":"bridge-session"' "$SESSION" 2>/dev/null && BRIDGE=1
    fi
  fi
  [ -n "$GOT" ] && { [ "$RC" = 0 ] || [ "$BRIDGE" = 1 ]; } && break
done

printf 'WINDOW_ID=%s\n' "$WID"
if [ -n "$GOT" ] && ! model_ok "$GOT"; then
  close_it
  die "session $SESSION is on model $GOT but was launched as $MODEL — the window was closed at once." 3
fi
# --reseat: the model proof is only the start. The seat must also have claimed
# the role and retired the old window, read from the store, never from its words.
# Its session id is the transcript's name.
if [ -n "$RESEAT" ] && [ -n "$GOT" ] && { [ "$RC" = 0 ] || [ "$BRIDGE" = 1 ]; }; then
  TAKER=$(basename "$SESSION" .jsonl)
  CLAIMED=false; RETIRED=false
  for _ in $(seq 1 45); do
    V=$(node "$HERE/seat-handover.mjs" verify "$ROLE" "$RESEAT" "$TAKER" 2>/dev/null)
    CLAIMED=$(printf '%s' "$V" | jq -r '.claimed // false' 2>/dev/null)
    RETIRED=$(printf '%s' "$V" | jq -r '.retired // false' 2>/dev/null)
    [ "$CLAIMED" = true ] && [ "$RETIRED" = true ] && break
    sleep 2
  done
  if [ "$CLAIMED" = true ] && [ "$RETIRED" = true ]; then
    note "reseat verified: role $ROLE claimed, window $RESEAT retired"
  else
    miss=""
    [ "$CLAIMED" = true ] || miss="role $ROLE not claimed by session $TAKER"
    [ "$RETIRED" = true ] || miss="${miss:+$miss; }window $RESEAT not retired"
    note "reseat not proven within 90 s: $miss — go look at window $WID before closing window $RESEAT by hand"
    printf 'SESSION=%s\n' "$SESSION"
    exit 3
  fi
fi
# A plain --role: the claim runs in the seat's first prompt through AGENT_SEAT_ROLE and
# declines without a word to take a live holder's role, so a seat could run for hours with
# no role and every notice to role:NAME missing it. The launch is only proven once the store
# says the session holds the role, the same wait and the same store read as --reseat. A claim
# that was refused (a live holder, a closed seat) closes the window, as a wrong model does, and
# only once kitty no longer lists it: a seat that was not meant to run without its role must not
# run. Nothing recorded, a store that cannot be read, and a --resume run (never closed) are the
# unproven exit 3, window left open.
if [ -n "$ROLE" ] && [ -z "$RESEAT" ] && [ -n "$GOT" ] && { [ "$RC" = 0 ] || [ "$BRIDGE" = 1 ]; }; then
  ROLE_SESSION=$(basename "$SESSION" .jsonl)
  RRC=0; tab_ledger_assert_role "$ROLE" "$ROLE_SESSION" || RRC=$?
  case "$RRC" in
    0) note "role $ROLE claimed by session $ROLE_SESSION" ;;
    4) # A resumed seat has a history of its own and may already be at work; a refused claim
       # never closes it. Exit 3 names the reason and leaves the window to the one who resumed it.
       if [ -n "$RESUME" ]; then
         printf 'SESSION=%s\n' "$SESSION"
         die "resumed session $ROLE_SESSION did not get role $ROLE: $ROLE_CLAIM_WHY. Window $WID is left open: a resumed seat is never closed by a refused claim. Free the role (close its holder, or claim it with agent-send --claim-role $ROLE --take-over) and claim it from that window." 3
       fi
       if tab_ledger_close_confirmed "$WID"; then
         die "session $ROLE_SESSION did not get role $ROLE: $ROLE_CLAIM_WHY. The window was closed; nothing is running for this launch. Free the role (close its holder, or claim it with agent-send --claim-role $ROLE --take-over) and launch again." 4
       fi
       printf 'SESSION=%s\n' "$SESSION"
       die "session $ROLE_SESSION did not get role $ROLE: $ROLE_CLAIM_WHY. The launch is refused, but window $WID is still open (kitty did not remove it after close-window, or did not answer): it may be running without its role. Close it by hand (kitty @ close-window --match id:$WID)." 3 ;;
    *) printf 'SESSION=%s\n' "$SESSION"
       die "role $ROLE not proven: $ROLE_CLAIM_WHY. Window $WID is left open: look at it before relaunching, it may be running without its role." 3 ;;
  esac
fi
if [ -n "$GOT" ] && { [ "$RC" = 0 ] || [ "$BRIDGE" = 1 ]; }; then
  note "confirmed: session $(basename "$SESSION" .jsonl) on $GOT${RC_NAME:+, Remote Control \"$RC_NAME\"}"
  printf 'SESSION=%s\n' "$SESSION"
  [ -n "$OUT" ] && printf 'OUT=%s\n' "$OUT"
  print_close_with
  exit 0
fi
AUTH_ERR=$(auth_error_in_session)
if [ -n "$AUTH_ERR" ]; then
  # A named auth rejection, not a generic unproven start (#5500): the window
  # stays open showing the rejection and, for a package tab, its ledger row
  # stays for --close. The CLOSE_WITH line is printed on this exit-3 path too,
  # seat form included, so the window is launcher-closable.
  note "not proven within 90 s: the first turn was rejected with $AUTH_ERR (transcript $SESSION) — the subscription or organization behind this login is not allowed to use it; pay or renew at https://claude.ai/settings/billing, or have the organization admin allow it. Window $WID is left open showing the error; fix that, then relaunch it or close it with the CLOSE_WITH line below."
  [ -n "$SESSION" ] && printf 'SESSION=%s\n' "$SESSION"
  print_close_with
  exit 3
fi
note "not proven within 90 s (session=${SESSION:-none} model=${GOT:-none}$([ "$RC" = 1 ] && printf ' bridge=%s' "$BRIDGE")) — go look at window $WID before assuming it is working"
[ -n "$SESSION" ] && printf 'SESSION=%s\n' "$SESSION"
print_close_with
exit 3
