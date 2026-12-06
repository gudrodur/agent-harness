#!/usr/bin/env bash
# Send a message into another kitty window (a running agent, a REPL, a shell) and
# PROVE it arrived. Use it to steer a tab that is already running; the
# `*-tab.sh` launchers are what LAUNCH one.
# `bin/agent-send.mjs` is the sender now; this file is the fallback it reaches for when the recipient window has no mailbox consumer.
#
# PROOF BY STATE FIRST. A Claude Code tab writes every turn to a transcript
# jsonl on disk and tab-state.sh links this window to it. After the send this
# script polls that file for a NEW user row past the pre-send line count that
# carries the text: that row is the tab receiving it, which no screen
# rendering can hide, wrap or scroll away. Nine retro rows in eight sessions
# (09-04 to 09-09) were the echo proof failing exactly that way, and eight
# single-case fixes each closed one shape while the class recurred. An
# OpenCode tab (v2.0.29+) has no jsonl: its receipt is a NEW type:user row in
# opencode.db's session_message past the pre-send MAX(seq), carrying the text
# (see opencode_row_landed). The echo proof below (tail or head fragment newly
# on screen) runs only when the window has neither record, or the link is
# unproven, and its verdict is exit 10 ("typed, not proven submitted"), never
# "delivered".
# Exit codes:
#   0  sent AND proven: for a
#      Claude Code tab a new user row carrying the text in its transcript, or
#      for an OpenCode tab a new type:user row in its opencode.db session
#      (the only proofs that name the tab receiving the text)
#   1  usage / precondition error (no such window, a refused flag pair)
#   3  sent, but could not prove it landed (nothing is retried for you).
#      The window WAS typed into: never re-queue or resend blind. Also when
#      the Enter after the text was withheld ("Enter withheld"): a prompt had
#      opened, or the screen could no longer prove that none had.
#   4  the target is showing a selection dialog, or its session record says
#      `waiting`/`blocked` — NOTHING WAS SENT, in EVERY mode (--now included;
#      see below)
#   5  --wait-idle/--deadline ran out before the target went idle — NOTHING WAS SENT
#   6  --queue: a send is already queued for that window — NOTHING WAS SENT
#   7  the target is mid-turn and none of --wait-idle / --queue / --now was
#      given — NOTHING WAS SENT (the discard below is opt-in, never a default)
#   8  sent while the target was mid-turn (--now) and it is STILL mid-turn:
#      the message is pending in its steering queue — no new user row can
#      reach the session record until the tool boundary. Truthful, not proven;
#      like exit 3 it must never invite a resend
#   9  the target's composer already holds an unsubmitted paste chip that is
#      NOT kitty-send's own leftover — NOTHING WAS SENT (it may be a human's
#      draft; the message prints the recovery command)
#   Under --queue, exit 0 means only that the background waiter STARTED: the
#   delivery verdict (any code above) lands later in the queue log. A caller
#   that needs the verdict must use --wait-idle N, which runs in the
#   foreground (agent-send does, on its withdraw path).
#   11 NOTHING WAS SENT: the screen could not be read before the send, the
#      composer still held a chip after the recovery Enter, or the typing proof
#      (lib/typing-proof.mjs, run immediately before the first keystroke by
#      --queue, --wait-idle, --deadline and the detached waiter) did not pass:
#      a Claude Code tab that is not idle, a draft in the composer, or node / the
#      module missing (a tab with no Claude Code process gets the dialog check
#      only; a "/" text is not refused here). In the other modes (a bare
#      send, --now, --idle-when): a Claude Code tab recorded busy whose
#      composer holds text. Also a recovery Enter withheld, and a slash command
#      (its Enter goes with it) with no composer on the screen. The window was
#      not typed into, so a caller may put the message back safely. (Until
#      2026-11-13 these two shared exit 3 with "sent, unproven".)
#   10 typed, not proven submitted: the window has no session record to read,
#      so the only proof is the screen. The text reached the window (it
#      echoed, or the screen changed on it) but nothing proves the target
#      submitted it — a composer echoes unsubmitted text too (measured
#      2026-09-15, a Claude Code composer held the
#      burst as a paste chip while the echo proof said "delivered"). Never
#      "delivered", and never resend blind: the text may already sit in the
#      composer.
#   16 a slash command was typed into a Claude Code tab and its composer STILL
#      holds the command text after SLASH_ENTER_TRIES extra Enters, or the
#      next Enter was withheld because a prompt may have opened: typed, not
#      proven submitted. Same meaning as 10 for the caller (look at the window,
#      never resend blind); a distinct code because here the text is known to
#      sit unsubmitted in the composer.
#   23 a command that ends or wipes the conversation (/exit, /quit, /clear,
#      /new, /reset, or a bare exit, quit, :q, :q!, :wq, :wq!) for a Claude Code
#      seat that is idle only because background work runs, or, where it would
#      be typed mid-turn (--now, --idle-when), for a turn with such work listed.
#      NOTHING WAS SENT, in every mode; --queue refuses before it starts a
#      waiter. A waiter queued earlier refuses too (23 in its log), except an
#      unbounded one, which holds it until no background work runs. The same
#      code, for the same loss, as claude-tab.sh --retire and --close.
#   12 kitty remote control did not answer (a timeout or an unreachable
#      socket) — NOTHING WAS SENT; agent-send reads it as the cue to point a
#      Claude Code caller at SendMessage. (Until 2026-11-13 this was exit 1.)
#   17 the window is a Copilot seat (bound while its Copilot was alive) but no
#      live Copilot process is in its foreground — NOTHING WAS SENT. The
#      Copilot exited or was killed and a shell is left behind; typing there
#      would run the message as a shell command. Restart Copilot in the window
#      or send elsewhere.
#   19 the window runs an OpenCode client, and no session can be PROVEN to be
#      the one it hosts — NOTHING WAS SENT. The proof is the client's own
#      `--session <id>`, or its `--prompt` equal to the first user message of
#      exactly one session that began after the client process did. Several clients can
#      share one server and one directory, so the newest session in the
#      directory is some other window's: a note posted there was reported as
#      delivered to the wrong agent (2026-11-29, three notes). The stderr line
#      names why: opencode-session-unnamed, -prompt-short, -unmatched,
#      -ambiguous or -missing. Address the session by its id instead
#      (`agent-send --to ses_...`), or restart the client with `--session`.
#      Every mode refuses it BEFORE any wait (--queue, --now, --wait-idle,
#      --deadline, --idle-when and a bare send alike). agent-send puts a
#      withdrawn or parkable row back on 19 (exit 3).
#
# A composer echo is NOT delivery. An agent TUI's
# composer collapses a send-text burst into a `[Pasted text #N +M lines]` chip
# and swallows the trailing \r inside it, so the text sits in the text box
# and the agent never sees it — while the fragment match would call it
# "echoed at the prompt". So in the no-session-record branch only (a tab
# with a record proves by its row and never takes this path): a `[Pastedtext#` chip on
# the squashed screen after the send means NOT DELIVERED whatever the fragment
# match says — one Enter is pressed, at most once per send, and only a chip
# gone AND the fragment echoed confirms. A chip on screen BEFORE the send
# means the composer is dirty: with kitty-send's own stranded record for this
# window (chip numbers plus pid and created_at, beside the queue dir) it is
# recovered with Enter and then sent; without one it is exit 9, since
# pressing Enter blindly could submit a human's half-pasted draft.
#
# Four things make a hand-rolled `kitty @ send-text` unreliable, all measured:
#
#   * `send-text` exits 0 even when it matched NO window (`--match id:99999999`
#     -> exit 0). Its status is worthless. The tab's session file is the
#     first evidence (see PROOF BY STATE above); the screen read-back with
#     `get-text` is the fallback for windows that have no session file.
#   * A trailing newline is not a submit in every TUI. Text sent with "\n" can sit
#     in the prompt unsubmitted while the sender believes it was delivered.
#   * Sending the text and the carriage return as TWO calls is worse than either:
#     in an agent TUI with a steering queue the second call enqueues an EMPTY
#     message, and the agent then blocks every tool call waiting for an advisory
#     that never arrives. Measured 2026-09-02 on an agent tab: ~20 minutes and
#     ~$0.20 burned in a retry loop, zero work done, caused by exactly this.
#     The text and the \r go in ONE call. That is the whole rule.
#   * A SELECTION DIALOG eats the keystrokes. When the target's TUI is showing
#     its ask-the-user widget ("Enter select · n note · ↑/↓ move · Esc
#     cancel"), send-text does not type into a prompt at all: every character
#     is a hotkey, and the \r is Enter on whatever option is highlighted.
#     Measured 2026-09-03 on an agent tab: the message contained an `n`, which
#     opened the note field; the rest of the text went into that note,
#     truncated at the field's width; the \r closed the note; and when the
#     human later answered the dialog, the agent received a mangled file path
#     labelled as a note and treated it as a prompt-injection attempt. Nothing
#     was selected only by luck of the letter order. So the screen is checked
#     for a dialog BEFORE anything is sent, and a dialog means exit 4 with
#     nothing sent. A dialog is a question to the HUMAN; the script never
#     answers it.
#
# Timing is a cost as well. A message sent to an agent that is mid-turn lands in
# its steering queue and is delivered at the next turn boundary — and the tool
# call in flight at that moment has its result DISCARDED ("Skipped due to queued
# user message. Do not count this skipped result as completed work", measured
# 2026-09-03). A cheap probe re-runs; a deploy watch or a long test run is lost.
# `--wait-idle N` polls for up to N seconds until the target's title carries no
# spinner and no dialog is open, and only then sends; `--queue` does the same
# from a detached waiter. Since 2026-09-06 a queued send WITHOUT
# a bound waits indefinitely: a tab inside a pre-push suite is never idle
# inside any fixed window, and four queued steers died after the old fixed
# 600 s default with "target still busy after 600s (nothing was sent)". The
# unbounded waiter logs a heartbeat every 5 min so a long wait reads as alive
# rather than stuck, and `--deadline N` (or `--wait-idle N`) caps the wait
# when the caller wants a cap. A busy target with NEITHER a bound nor --queue
# is refused, exit 7, nothing sent: until 2026-09-05 it was sent to anyway
# with a note on stderr naming the cost, and the note was read after the
# result was already gone (the senders never passed --wait-idle,
# because nothing made them). The one send that should land mid-turn —
# "stop", or a notice about something that is about to disappear — says so
# with `--now`, which accepts the discard in the command line where the next
# reader can see it.
#
# Title convention this relies on, measured 2026-09-03: a window title carries
# a braille spinner (U+2800–U+28FF) while a turn is running. The spinner is
# what "busy" means here for a tab with no state record; the dialog is read
# off the screen.
#
# The spinner cannot tell WORKING from WAITING, and the difference matters: an
# agent looping on a `sleep`+poll (watching CI, waiting to be told what is next)
# spins forever with no tool result worth protecting, which is the one state
# where a steer lands perfectly. On 2026-09-07 a `--queue` steer waited 3 min
# 26 s and delivered nothing while the target printed "Bíð eftir næsta
# skilaboði." about twenty times and burned ~$0.10 looping; it had to be
# cancelled and re-sent with --now.
#
# `--idle-when REGEX` is the escape, and the pattern is the CALLER'S to supply
# rather than a marker list in here. That is not laziness: an agent TUI prints
# no stable waiting-state string to key on (measured 2026-09-07) — the line
# above was the delegated agent's own prose, in Icelandic, because its brief
# was written that way. A list of markers would only ever match the briefs
# that happened to be written first. The dialog markers in lib/typing-proof.mjs can be a fixed list
# because a dialog IS the TUI's own widget.
#
# Multi-line input is refused rather than guessed at: inside single quotes a
# backslash-newline is a literal backslash, and an embedded newline submits a
# truncated first line. Pass one line, or use --file for a path the target reads
# itself.
#
# Usage and options live in usage() below, which `--help` / `-h` prints:
# one copy, so the printed text cannot drift from a comment copy.


set -euo pipefail

# $1 is the message, $2 the exit code. Using "$*" here would print the code as
# part of the message ("... try --list) 1").
die()  { printf '%s\n' "kitty-send: $1" >&2; exit "${2:-1}"; }
note() { [ "${QUIET:-0}" = 1 ] || printf '%s\n' "kitty-send: $*" >&2; }
# The sibling that owns proof by state. Resolved from this file rather than
# $PATH so a copy of the pair in another directory keeps working; absent or
# failing, every state read below is "unknown" and the spinner decides.
STATE_SH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/tab-state.sh"
# The OpenCode store (v2.0.29+), the one proof source an OpenCode tab has: it
# writes no jsonl and no Claude transcript, only rows in SQLite. Same seam name
# tab-state.sh and opencode-tab.sh use.
OPENCODE_TAB_DB="${OPENCODE_TAB_DB:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db}"
# Copilot CLI writes one events.jsonl per session and holds an inuse lock named
# for its long-lived process. The state directory is overrideable for tests.
COPILOT_STATE_DIR="${COPILOT_STATE_DIR:-$HOME/.copilot/session-state}"
# One of busy|idle|exited|unknown. Anything the state script cannot answer —
# no such window, no session file, unreadable file — is unknown, never fatal
# here: the spinner fallback below is weaker but still available.
# $2, when given, is a kitty @ ls record of the window just read: tab-state
# uses it instead of asking kitty again (TAB_STATE_LS_JSON).
tab_state_of() { # $1 = window id, $2 = optional kitty @ ls record
  [ -x "$STATE_SH" ] || { printf 'unknown'; return 0; }
  out=$(TAB_STATE_LS_JSON="${2:-}" "$STATE_SH" "$1" --json 2>/dev/null) || { printf 'unknown'; return 0; }
  printf '%s' "$out" | jq -r '.state // "unknown"' 2>/dev/null || printf 'unknown'
}
# The full --json verdict, or nothing with exit 1. The send proof below reads
# .session and .lines off it.
tab_state_json() { # $1 = window id, $2 = optional kitty @ ls record
  [ -x "$STATE_SH" ] || return 1
  TAB_STATE_LS_JSON="${2:-}" "$STATE_SH" "$1" --json 2>/dev/null || return 1
}
# The same read, but a degraded OpenCode proof (an unreadable store: the older
# directory-based choice is in use) is said once on stderr, not on every poll:
# only tab-state's `opencode-client-session:` line passes, nothing else it prints.
tab_state_json_warn() { # $1 = window id, $2 = optional kitty @ ls record
  [ -x "$STATE_SH" ] || return 1
  local errf out rc
  errf=$(mktemp) || return 1
  out=$(TAB_STATE_LS_JSON="${2:-}" "$STATE_SH" "$1" --json 2>"$errf")
  rc=$?
  grep '^opencode-client-session: ' "$errf" >&2 || true
  rm -f "$errf"
  [ "$rc" = 0 ] || return 1
  printf '%s' "$out"
}

# CLAUDE CODE TABS (#38). The session record and transcript readers live in
# lib/claude-session.sh, shared with tab-state.sh. A Claude tab is proved
# by a NEW user row in its transcript, past the pre-send
# line count, carrying the start of this message. Its title is no help: it
# reads "✳ …" idle and "◐ …" busy, no braille spinner, so the status field is
# what the busy gate reads for it.
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../lib/claude-session.sh"
usage() {
  cat <<'KITTY_SEND_USAGE'
Usage:
  kitty-send.sh --to <window-id|title-substring> --text "one line"
  kitty-send.sh <window-id> --text "one line"  # a bare id is --to
  kitty-send.sh --to <target> --file /abs/path      # sends "Read /abs/path ..."
  kitty-send.sh --to <target> --text "..." --expect "substring"
  kitty-send.sh --to <target> --text "..." --wait-idle 600
  kitty-send.sh --to <target> --text "..." --queue        # returns at once
  kitty-send.sh --to <target> --text "..." --queue --deadline 3600
  kitty-send.sh --to <target> --text "..." --idle-when 'waiting for'  # spins, but idle
  kitty-send.sh --to <target> --text "stop" --now         # mid-turn, on purpose
  kitty-send.sh --cancel --to <target>                     # drop a queued send
  kitty-send.sh --list

Options:
  --to        window id, or a substring of the window/tab title (must match one)
  --text      the message, ONE line
  --file      absolute path; sends an instruction to read it (mutually exclusive
              with --text). The instruction names the sender and calls the file
              a note: an unattributed "carry it out in full, run the commands
              rather than reasoning" reads as an injection to a careful agent,
              which is exactly what one did on 2026-09-03.
  --expect    substring that must NEWLY appear on the target's screen as proof
              of arrival. Default: a distinctive tail of the message itself —
              EXCEPT for a `/`-command, whose echo is replaced by its effect;
              there the default proof is the screen CHANGING after the send
              (see the slash paragraph below the poll loop).
  --timeout   seconds to wait for the proof (default 20)
  --wait-idle seconds to wait for the target to be idle (no spinner in the
              title, no dialog on screen) before sending; 0 = do not wait
              (default). Runs out -> exit 5, nothing sent.
  --deadline  seconds. The same bound as --wait-idle, spelled for a caller
              who wants to cap an otherwise unbounded --queue wait. With
              --queue and NEITHER bound, the wait is UNBOUNDED: the detached
              waiter holds until the target goes idle, logging a heartbeat
              every 300 s (KITTY_SEND_HEARTBEAT_S overrides; a test seam) so
              a long wait reads as alive, not stuck. Added because a
              tab inside a pre-push suite is never idle inside 600 s.
  --queue     return at once; a background waiter holds the send until the
              target is idle and then delivers with the same proof. Since
              2026-09-06 the wait is UNBOUNDED by default,
              with a heartbeat every 5 min; --wait-idle N or --deadline N
              caps it. One queued send per window; the pid and the log path
              are printed, and the log carries the delivery verdict. Added after
              fourteen foreground --wait-idle timeouts cost
              23 minutes and one steer was never delivered, because the
              only other choice was a blind send that discards the target's
              in-flight tool result.
              Exit 0 means the waiter started, not that the text landed;
              for the verdict in the exit code use --wait-idle N instead.
  --now       send even if the target is mid-turn, accepting that the tool
              call in flight has its result discarded. Without it, and
              without --wait-idle or --queue, a busy target is exit 7 and
              nothing is sent. Mutually exclusive with both.
  --idle-when an ERE. A spinning target whose bottom 15 screen lines match it
              counts as IDLE, so the send goes out (or a --wait-idle/--queue
              wait ends) instead of exit 5/7. For the tab that is looping on a
              poll or waiting to be told what is next: it spins, but there is
              no in-flight tool result to discard. Forwarded to the --queue
              waiter. A DIALOG still wins — that is the human's to answer, and
              no pattern overrides it.
  --cancel    with --to: kill that window's queued waiter, if any, and
              nothing else. It kills the pid recorded at --queue time, never
              a pattern: `pkill -f` with the target's own argv also matches
              the shell running the pkill (seen twice, exit 144). An
              OpenCode tab's --queue is the server's queue, not a waiter: it
              was delivered when it was sent, so --cancel cannot withdraw it
              from there and says so.
  --quiet     only errors on stderr

No option, --now included, types a command that ends or wipes the
conversation (/exit, /quit, /clear, /new, /reset, bare exit or quit) into a
Claude Code seat over its background work: exit 23, nothing sent.
KITTY_SEND_USAGE
}


# kitty_up, win_record, win_pid, win_title, win_created, kitty_ls_full and the
# backoff come from lib/kitty-ls.sh (sourced by lib/claude-session.sh above):
# one cache, lock and breaker for every window read. A read returning 2 means
# kitty did not answer; it is never taken for a gone window.

# Every window as: <id>\t<window title>\t<tab title>, from the listing the
# caller just read with kitty_ls_full (KITTY_LS_OUT).
win_table() {
  printf '%s' "$KITTY_LS_OUT" | jq -r '
    .[].tabs[] as $t | $t.windows[] |
    [ (.id|tostring), (.title // ""), ($t.title // "") ] | @tsv' 2>/dev/null
}
# The message for a read that kitty did not answer, naming an overload.
kitty_down_text() {
  if [ "$KITTY_LS_RC" = 75 ]; then kitty_backoff_line; else printf '%s' "${KITTY_LS_MSG:-kitty remote control did not answer}"; fi
}
copilot_session_for_pid() {
  local window_pid="$1" session_dir lock lock_pid proc_cmdline
  for session_dir in "$COPILOT_STATE_DIR"/*; do
    [ -d "$session_dir" ] || continue
    lock="$session_dir/inuse.${window_pid}.lock"
    [ -f "$lock" ] && { printf '%s' "$session_dir"; return 0; }
  done
  # kitty may report the launcher pid while the lock belongs to Copilot's child.
  # Only descendants can belong to this window; cwd alone is ambiguous.
  for session_dir in "$COPILOT_STATE_DIR"/*; do
    [ -d "$session_dir" ] || continue
    for lock in "$session_dir"/inuse.*.lock; do
      [ -f "$lock" ] || continue
      lock_pid="${lock##*/inuse.}"; lock_pid="${lock_pid%.lock}"
      case "$lock_pid" in ''|*[!0-9]*) continue ;; esac
      pid="$lock_pid"; descendant=0
      while [ "$pid" -gt 1 ] 2>/dev/null; do
        [ "$pid" = "$window_pid" ] && { descendant=1; break; }
        pid=$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null || printf '1')
      done
      [ "$descendant" = 1 ] || continue
      proc_cmdline=$(tr '\0' ' ' <"/proc/$lock_pid/cmdline" 2>/dev/null || true)
      printf '%s' "$proc_cmdline" | grep -q 'copilot' || continue
      printf '%s' "$session_dir"
      return 0
    done
  done
  return 1
}
# The live Copilot in the window's foreground, by kitty's own report of the
# foreground process group: argv[0] is the copilot binary, or a node/bun
# launcher whose script is the copilot bin or package. A process that only
# NAMES copilot (an editor or pager on copilot.log) is not one. The title and
# the session lock say nothing about liveness: a shell left behind resets the
# title, a clean exit removes the lock, a kill leaves it under a dead pid.
copilot_process_for_window() { # $1 = window pid, $2 = the window's fresh kitty @ ls record
  local window_pid="$1" pid
  [ -n "$window_pid" ] || return 1
  for pid in $(printf '%s' "${2:-}" | jq -r --argjson id "$WID" '
    def base: tostring | split("/") | last;
    .[].tabs[].windows[] | select(.id == $id) |
    (.foreground_processes // [])[] |
    select((.cmdline // []) as $c |
      (($c[0] // "") | base) == "copilot"
      or ((($c[0] // "") | base | test("^(node|nodejs|bun)$"))
          and ((($c[1] // "") | base) == "copilot"
               or (($c[1] // "") | test("/@github/copilot/"))))) |
    .pid // empty
  ' 2>/dev/null || true); do
    case "$pid" in ''|*[!0-9]*) continue ;; esac
    kill -0 "$pid" 2>/dev/null || continue
    printf '%s' "$pid"
    return 0
  done
  return 1
}
# THE COPILOT SEAT BINDING. Once a window is known to run Copilot it stays a
# Copilot seat for the window's life, so a send after Copilot is gone is
# refused instead of typed into the shell left behind (exit 17). Two writers:
# the status-line hook (hooks/copilot/presence.mjs, every refresh while
# Copilot lives) and this script, whenever it finds a live Copilot in the
# window's foreground. The file holds the window's own pid as kitty reports
# it, so a window id reused by a later kitty instance (another pid) is not
# taken for the old seat. It survives presence pruning and lives in the
# runtime dir, gone at logout like the windows themselves.
copilot_binding_file() { printf '%s/copilot-window-%s' "$QUEUE_DIR" "$1"; }
copilot_bind_window() { # $1 = window id, $2 = window pid
  local f
  f=$(copilot_binding_file "$1")
  [ "$(cat "$f" 2>/dev/null)" = "$2" ] && return 0
  mkdir -p "$QUEUE_DIR" 2>/dev/null || return 0
  printf '%s\n' "$2" >"$f.$$" 2>/dev/null && mv -f "$f.$$" "$f" 2>/dev/null || rm -f "$f.$$" 2>/dev/null
  return 0
}
copilot_window_bound() { # $1 = window id, $2 = window pid
  [ -n "$2" ] && [ "$(cat "$(copilot_binding_file "$1")" 2>/dev/null)" = "$2" ]
}

# The one Enter the chip branches press. kitty before 0.33.0 ignored --match on
# `kitty @ send-key` (kitty changelog 0.33.0, iss 7192): measured 2026-09-13 on
# a CI runner with kitty 0.32.2, the Enter never reached the target window. So
# an older or unknown kitty gets a lone carriage return through send-text,
# which has always honoured --match; 0.33.0 and later keep send-key, the path
# proven live against a real composer.
kitty_at_least_033() {
  local v maj min
  v=$(kitty --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+' | head -1)
  [ -n "$v" ] || return 1
  maj=${v%%.*}; min=${v#*.}
  [ "$maj" -gt 0 ] || [ "$min" -ge 33 ]
}
press_enter() { # $1 = window id
  if kitty_at_least_033; then
    kitty @ send-key --match "id:$1" enter 2>/dev/null || true
  else
    kitty @ send-text --match "id:$1" $'\r' 2>/dev/null || true
  fi
}
enter_cmd_text() { # $1 = window id; the same Enter as a command a human can paste
  if kitty_at_least_033; then
    printf '%s' "kitty @ send-key --match id:$1 enter"
  else
    printf '%s' "kitty @ send-text --match id:$1 \$'\\r'"
  fi
}

# Stranded-chip ownership. When
# kitty-send leaves a chip it could not clear, it records, beside QUEUE_DIR:
# the window id (the filename), the chip NUMBER(S) it left, the window's pid
# and kitty created_at (the host agent restarts chip numbering with a new
# session, so a bare number can become false), and the time. `[Pastedtext#` is
# not an identity; the number is. Ownership is a SUBSET test: every chip on
# screen must be in this window's record, with pid and created_at matching.
stranded_file() { printf '%s/kitty-send-stranded/stranded-%s' "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}" "$1"; }
screen_chips() { # $1 = window id; sorted unique chip numbers on screen
  kitty @ get-text --match "id:$1" --extent all 2>/dev/null | grep -oE 'Pasted text #[0-9]+' | grep -oE '[0-9]+' | sort -nu
}

# Busy = a braille spinner glyph in the window title (see the header). grep -P
# with a UTF-8 locale is what makes the range match a character, not bytes.
title_busy() {
  LC_ALL=C.UTF-8 printf '%s' "$1" | LC_ALL=C.UTF-8 grep -qP '[\x{2800}-\x{28FF}]'
}

# Dialog = a permission prompt, a question or a stuck turn waiting on the human.
# The verdict is lib/typing-proof.mjs's: the session record status `waiting` or
# `blocked`, or a dialog FOOTER string in the bottom rows of the screen (the one
# marker list lives in that module; prose such as "Do you want to ..." also
# matches a seat's own last reply and would block every send to it). The same
# module proves a queued send's target idle with an empty composer, so the two
# questions cannot drift apart.
TYPING_PROOF="${KITTY_SEND_TYPING_PROOF:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../lib/typing-proof.mjs}"
# run_proof <window id> <idle|dialog|enter|ending> [proof flag]: sets PROOF_RC (0 proven/clear, 2 refused,
# 3 a dialog is open, anything else = the proof could not run) and PROOF_REASON.
# Only `ending` reads stdin, the text about to be typed (the general slash-text refusal is agent-send's);
# its own codes are 0 clear, 2 only background work runs, 3 a turn with such work, else it could not tell. Node or the module missing is
# PROOF_RC=127: callers refuse, they never fall back to typing unproven.
# KITTY_SEND_TYPING_PROOF is a test seam (a path to a stand-in or a missing
# file); production never sets it.
PROOF_RC=0; PROOF_REASON=""
run_proof() {
  PROOF_RC=0; PROOF_REASON=""
  if ! command -v node >/dev/null 2>&1 || [ ! -f "$TYPING_PROOF" ]; then
    PROOF_RC=127; PROOF_REASON="the typing proof ($TYPING_PROOF, run by node) is not available"
    return 0
  fi
  if [ "$2" = ending ]; then
    # A here-string, so a proof that never reads stdin breaks no pipe.
    PROOF_REASON=$(node "$TYPING_PROOF" --window "$1" --mode ending --stdin 2>&1 >/dev/null <<<"$TEXT") || PROOF_RC=$?
  elif [ "$2" = idle ]; then
    PROOF_REASON=$(node "$TYPING_PROOF" --window "$1" --mode idle --other-tabs ${3:-} 2>&1 >/dev/null </dev/null) || PROOF_RC=$?
  else
    PROOF_REASON=$(node "$TYPING_PROOF" --window "$1" --mode "$2" ${3:-} 2>&1 >/dev/null </dev/null) || PROOF_RC=$?
  fi
}
# proof_gate [--no-composer]: the verdict for the keystroke about to go out.
# A mode that CLAIMS the seat is idle (--queue, --wait-idle, --deadline, the
# detached waiter; not --idle-when, whose caller states its own parked proof)
# gets the Claude Code idle proof; every other mode the dialog verdict, plus
# --refuse-draft: a seat recorded busy with text in its composer is refused,
# or the Enter would submit that draft. A dialog is refused in EVERY mode
# (exit 4); no proof, or no node, exits 11.
# --no-composer is for the stranded-chip recovery's Enter, which acts on a
# composer that holds kitty-send's own chip by design.
proof_gate() {
  local mode=dialog flag="${1:-}"
  if { [ "$WAIT_IDLE" -gt 0 ] || [ "$WAIT_UNBOUNDED" = 1 ]; } && [ -z "$IDLE_WHEN" ]; then mode=idle; fi
  if [ "$mode" = dialog ] && [ -z "$flag" ]; then flag=--refuse-draft; fi
  run_proof "$WID" "$mode" "$flag"
  case "$PROOF_RC" in
    0) ;;
    3) die "refusing to type into a dialog (nothing was sent): ${PROOF_REASON} — answer it in the window" 4 ;;
    *) die "the typing proof did not pass (nothing was sent): ${PROOF_REASON:-exit $PROOF_RC}" 11 ;;
  esac
}
# The one refusal of a command that ends or wipes the conversation where
# background work runs (exit 23, as claude-tab.sh --retire and --close give).
refuse_ending() {
  die "refusing to type a command that ends or wipes the conversation (nothing was sent): ${PROOF_REASON}; send it once no background work runs" 23
}
# enter_allowed: asked immediately before EVERY Enter that is not typed in
# one call with its text, because a prompt can open in between and that Enter
# would select its highlighted "Yes". The first refusal holds for the whole
# send (ENTER_BLOCKED says why): no later Enter is tried.
ENTER_BLOCKED=""
enter_allowed() {
  [ -z "$ENTER_BLOCKED" ] || return 1
  if copilot_dialog_open "$WID"; then
    ENTER_BLOCKED="a Copilot permission dialog is open"
    return 1
  fi
  run_proof "$WID" enter
  [ "$PROOF_RC" != 0 ] || return 0
  ENTER_BLOCKED="${PROOF_REASON:-the proof exited $PROOF_RC}"
  return 1
}
# 0 = dialog on screen, 1 = none, 2 = the screen could not be read. A failed
# read is NOT "no dialog": failing open here would type into exactly the
# widget this check exists to protect, so the callers treat 2 as fatal.
dialog_open() {
  run_proof "$1" dialog
  case "$PROOF_RC" in
    0) return 1 ;;
    3) return 0 ;;
    *) return 2 ;;
  esac
}
# --idle-when: does the bottom of the screen say this target is waiting rather
# than working? Same bottom rows as the dialog check and for the same reason — an
# earlier turn's output must not count. 0 = matches (treat as idle), 1 = no
# match or no pattern given, 2 = the screen could not be read. Unlike the dialog
# check this one may fail CLOSED without harm: an unreadable screen just leaves
# the target busy, which is the existing behaviour.
steerable_screen() {
  local screen
  [ -n "$IDLE_WHEN" ] || return 1
  screen=$(kitty @ get-text --match "id:$1" --extent screen 2>/dev/null) || return 2
  printf '%s' "$screen" | tail -15 | grep -qE -- "$IDLE_WHEN"
}
# The busy decision every caller below shares. State first, spinner second:
# --idle-when is the caller's own parked proof and wins over every other
# busy signal, state included (its purpose is a tab that spins while waiting
# for input). A tab the state file says is idle is idle regardless of the
# spinner; Unknown (no session record, or the link is unproven) keeps the
# existing spinner logic, which is the weaker proof. Kept as one function so
# the wait loop and the exit-7 precheck cannot drift apart.
target_busy() {  # $1 = title, $2 = window id, $3 = optional kitty @ ls record of it
  steerable_screen "$2" && return 1
  copilot_busy "$2" && return 0
  case "$(tab_state_of "$2" "${3:-}")" in
    busy) return 0 ;;
    idle) return 1 ;;
  esac
  case "$(claude_state_of "$2" "${3:-}")" in
    busy) return 0 ;;
    idle) return 1 ;;
  esac
  title_busy "$1" || return 1
  return 0
}
copilot_event_state() {
  local events="$1"
  [ -r "$events" ] || return 1
  jq -s -r '
    reduce .[] as $e ({busy:false, dialog:false};
      if $e.type == "assistant.turn_start" then .busy = true
      elif $e.type == "assistant.turn_end" then .busy = false
      elif $e.type == "permission.requested" then .dialog = true
      elif $e.type == "permission.completed" then .dialog = false
      else .
      end
    ) | "\(.busy|if . then 1 else 0 end) \(.dialog|if . then 1 else 0 end)"
  ' "$events" 2>/dev/null
}
copilot_events_for_window() {
  local dir pid
  # The target's pid was read fresh at the start (window_pid): a window keeps
  # its pid for its whole life, so it is not asked for again.
  if [ "$1" = "${WID:-}" ] && [ -n "${window_pid:-}" ]; then pid=$window_pid
  else pid=$(win_pid "$1") || return 1; fi
  dir=$(copilot_session_for_pid "$pid") || return 1
  [ -r "$dir/events.jsonl" ] || return 1
  printf '%s' "$dir/events.jsonl"
}
copilot_busy() {
  local events state
  events="${COPILOT_EVENTS:-}"
  [ -n "$events" ] || events=$(copilot_events_for_window "$1") || return 1
  state=$(copilot_event_state "$events") || return 1
  [ "${state%% *}" = 1 ]
}
copilot_dialog_open() {
  local events state
  events="${COPILOT_EVENTS:-}"
  [ -n "$events" ] || events=$(copilot_events_for_window "$1") || return 1
  state=$(copilot_event_state "$events") || return 1
  [ "${state##* }" = 1 ]
}
# dialog_open with the read failure turned into the exit this script promises:
# nothing sent, exit 11 (distinct from exit 3, which means sent but unproven).
dialog_or_die() {
  local rc=0
  if copilot_dialog_open "$1"; then
    PROOF_REASON="Copilot permission dialog is open"
    return 0
  fi
  dialog_open "$1" || rc=$?
  case "$rc" in
    0|1) return "$rc" ;;
    *) die "could not check window $1 for a dialog (nothing was sent): ${PROOF_REASON:-the screen could not be read} — look at the window first" 11 ;;
  esac
}

TO=""; TEXT=""; FILE=""; EXPECT=""; EXPECT_GIVEN=0; TIMEOUT="${KITTY_SEND_TIMEOUT:-20}"; WAIT_IDLE=0; DEADLINE=""; QUIET=0; QUEUE=0; CANCEL=0; NOW=0; IDLE_WHEN=""
# KITTY_SEND_TIMEOUT overrides the --timeout default (test seam only, so the
# suites can bound the session-row wait without passing a flag through;
# production never sets it).

# Queued sends live under the per-user runtime dir: one pid file and one log
# per target window, so --cancel can name exactly the waiter it kills.
QUEUE_DIR="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/kitty-send"
queue_pidfile() { printf '%s/queue-%s.pid' "$QUEUE_DIR" "$1"; }
queue_logfile() { printf '%s/queue-%s.log' "$QUEUE_DIR" "$1"; }

# A bare window id as the first argument is --to:
# `kitty-send.sh 214 --text ...`. Only a bare integer is unambiguous enough
# to take; anything else still falls through to the "unknown argument" error.
case "${1:-}" in
  ''|*[!0-9]*) : ;;
  *) TO="$1"; shift ;;
esac

if [ "${1:-}" = "--list" ]; then
  kitty_up || die "kitty remote control unavailable (is this a kitty terminal with allow_remote_control on?)$KITTY_DIAG" 12
  kitty_ls_full fresh || die "$(kitty_down_text) (nothing listed)" 12
  printf '%-6s %s\n' "ID" "TITLE"
  win_table | while IFS=$'\t' read -r id wtitle ttitle; do
    printf '%-6s %s\n' "$id" "${ttitle:-$wtitle}"
  done
  exit 0
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --to)        TO="${2:-}";        shift 2 || die "--to needs a value" ;;
    --text)      TEXT="${2:-}";      shift 2 || die "--text needs a value" ;;
    --file)      FILE="${2:-}";      shift 2 || die "--file needs a value" ;;
    --expect)    EXPECT="${2:-}"; EXPECT_GIVEN=1; shift 2 || die "--expect needs a value" ;;
    --timeout)   TIMEOUT="${2:-}";   shift 2 || die "--timeout needs a value" ;;
    --wait-idle) WAIT_IDLE="${2:-}"; shift 2 || die "--wait-idle needs a value (seconds)" ;;
    --deadline)  DEADLINE="${2:-}";  shift 2 || die "--deadline needs a value (seconds)" ;;
    --quiet)     QUIET=1; shift ;;
    --queue)     QUEUE=1; shift ;;
    --now)       NOW=1; shift ;;
    --idle-when) IDLE_WHEN="${2:-}"; shift 2 || die "--idle-when needs an ERE" ;;
    --help|-h)    usage; exit 0 ;;
    --cancel)    CANCEL=1; shift ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
done

[ -n "$TO" ] || die "--to is required (window id or a title substring; --list shows both)"
if [ "$CANCEL" = 1 ]; then
  [ "$QUEUE" = 0 ] || die "--cancel and --queue are mutually exclusive"
  [ -z "$TEXT" ] && [ -z "$FILE" ] || die "--cancel takes only --to: it drops a queued send, it does not send"
else
  [ -n "$TEXT" ] || [ -n "$FILE" ] || die "one of --text or --file is required"
  [ -z "$TEXT" ] || [ -z "$FILE" ] || die "--text and --file are mutually exclusive"
fi
case "$WAIT_IDLE" in ''|*[!0-9]*) die "--wait-idle must be a number of seconds" ;; esac
# DEADLINE defaults to "" (unset): empty is fine, a non-number is not. The
# '' alternative above exists for WAIT_IDLE whose default is the number 0.
case "$DEADLINE" in *[!0-9]*) die "--deadline must be a number of seconds" ;; esac
# --deadline and --wait-idle are the SAME bound spelled twice (--deadline names
# the cap on an otherwise unbounded --queue wait); both given is a usage error.
if [ -n "$DEADLINE" ]; then
  [ "$WAIT_IDLE" = 0 ] || die "--wait-idle and --deadline both bound the wait — pass one, not both"
  WAIT_IDLE="$DEADLINE"
fi
if [ "$NOW" = 1 ]; then
  [ "$QUEUE" = 0 ] || die "--now and --queue are mutually exclusive (one sends into a busy target, the other waits for it)"
  [ "$WAIT_IDLE" = 0 ] || die "--now and --wait-idle/--deadline are mutually exclusive (one sends into a busy target, the other waits for it)"
fi

# No separate probe here: the target read below is the first window read, and
# a kitty that does not answer it exits 12 with the same diagnosis.

if [ -n "$FILE" ]; then
  case "$FILE" in /*) : ;; *) die "--file must be an absolute path: a relative one resolves against the TARGET's cwd, not yours" ;; esac
  [ -f "$FILE" ] || die "no such file: $FILE"
  # Attributed and descriptive on purpose. The earlier shape ("carry it out in
  # full. Run the commands rather than reasoning about them") is the right
  # opening for a LAUNCH brief; as a
  # mid-run steer from a path the agent has never seen it is the textbook shape
  # of a prompt injection, and on 2026-09-03 an agent said so and refused.
  # A note that says who wrote it and what it is gets read.
  TEXT="Note from ${AGENT_SWITCHBOARD_SENDER:-another agent session}: read $FILE, a note written for you, and act on what it says."
  TEXT="$TEXT Use absolute paths and 'git -C <dir> ...'; do NOT rely on 'cd'."
  # The proof fragment must be the one part of this template that differs
  # between two sends: the file. Head and tail are identical for every --file
  # send, so with the default fragments the SECOND note to the same window is
  # always "already on screen" and reports exit 3 for a delivery that worked
  # (measured 2026-09-03, two notes twenty minutes apart). The basename is
  # distinctive per note and still a leftover if the same file is sent twice,
  # which is the case the leftover rule exists for.
  [ -n "$EXPECT" ] || EXPECT=$(basename "$FILE")
fi

# The refusal that keeps the \r rule meaningful: an embedded newline or carriage
# return would submit a truncated first line and leave the rest in the prompt.
case "$TEXT" in
  *$'\n'*|*$'\r'*) die "--text must be a single line (an embedded newline submits a truncated message and hides the rest)" ;;
esac

# Resolve the target. A title substring must match exactly one window, because
# sending an instruction to the wrong agent is worse than not sending it.
case "$TO" in
  ''|*[!0-9]*)
    kitty_ls_full fresh || { kitty_diag; die "kitty remote control unavailable (is this a kitty terminal with allow_remote_control on?) — cannot resolve --to $TO (nothing was sent)$KITTY_DIAG" 12; }
    matches=$(win_table | awk -F'\t' -v pat="$TO" 'index($2, pat) || index($3, pat) { print $1 "\t" ($3 == "" ? $2 : $3) }')
    # A slot name (w<N>) is the whole "w<N>:" token a seat title starts with: it must not
    # also match a longer slot with the same leading digits (#2831), so an exact slot wins.
    case "$TO" in
      w[0-9]*)
        case "$TO" in *[!0-9w]*|w) ;; *)
          slot=$(win_table | awk -F'\t' -v pat="$TO:" 'index($2, pat) == 1 || index($3, pat) == 1 { print $1 "\t" ($3 == "" ? $2 : $3) }')
          [ -z "$slot" ] || matches="$slot" ;;
        esac ;;
    esac
    n=$(printf '%s' "$matches" | grep -c . || true)
    [ "$n" -ge 1 ] || die "no kitty window matches '$TO' (try --list)"
    if [ "$n" -gt 1 ]; then
      note "'$TO' matches $n windows:"
      printf '%s\n' "$matches" >&2
      die "ambiguous target — pass the window id instead" 1
    fi
    WID=$(printf '%s' "$matches" | cut -f1)
    ;;
  *) WID="$TO" ;;
esac

# Refuse (exit 19, nothing sent) a window that runs an OpenCode client whose
# session tab-state could not prove: the verdict names a reason
# opencode-session-*. $1 = the tab-state --json verdict.
refuse_unproven_opencode() {
  local js=$1 why detail
  why=$(printf '%s' "$js" | jq -r '.reason // ""' 2>/dev/null)
  case "$why" in
    opencode-session-*)
      detail=""
      case "$why" in
        opencode-session-unnamed) detail="its client names no --session and carries no --prompt" ;;
        opencode-session-prompt-short) detail="its client's --prompt is too short to identify one session" ;;
        opencode-session-unmatched) detail="no session opened with its client's --prompt after the window began" ;;
        opencode-session-ambiguous) detail="more than one session opened with its client's --prompt after the window began" ;;
        opencode-session-missing) detail="the session its client names is not in the OpenCode store" ;;
      esac
      die "window $WID runs an OpenCode client whose session cannot be proven ($why: ${detail:-no proof}); nothing was sent. Sending to the newest session in its directory would reach another window's agent: address the session by id (agent-send --to ses_...) or restart the client with --session" 19 ;;
  esac
}
# An OpenCode tab's session, as `opencode:<sid>`, or exit 1 when the window is
# not an OpenCode tab (or its state cannot be read). One read serves the API
# route below and the typed fallback's proof further down.
opencode_tab_session() { # $1 = window id
  local js sid
  js=$(tab_state_json "$1" "${WREC:-}") || return 1
  sid=$(printf '%s' "$js" | jq -r '.session // ""' 2>/dev/null)
  case "$sid" in opencode:?*) printf '%s' "$sid" ;; *) return 1 ;; esac
}
# The tab's own process, when its state names one: a `--standalone` client runs
# a private server on the loopback, and that server is the one that holds the
# session (see opencode_api_send). An unknown pid is simply no candidate.
opencode_tab_pid() { # $1 = window id
  local js pid
  js=$(tab_state_json "$1" "${WREC:-}") || return 1
  pid=$(printf '%s' "$js" | jq -r '.pid // 0' 2>/dev/null)
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  [ "$pid" -gt 0 ] || return 1
  printf '%s' "$pid"
}
# The OpenCode prompt entry: the one place here that talks to a server.
OPENCODE_PROMPT_JS="${AGENT_SWITCHBOARD_OPENCODE_PROMPT:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/opencode-prompt.mjs}"
# Read the entry's JSON stream one line at a time. `-R` keeps a torn last line
# as raw text and `fromjson?` drops it, so a helper killed mid-write yields
# "nothing found" instead of jq's exit status: under `set -euo pipefail` an
# unguarded jq would abort this script with 5, which is in agent-send's
# "nothing was sent" set, so the text would be delivered a second time.
stream_field() { # $1 = raw stream, $2 = jq filter over the parsed objects
  printf '%s' "$1" | jq -R -s -r "split(\"\n\") | map(fromjson? // empty) | map(select(type == \"object\")) | $2" 2>/dev/null || true
}
# An OpenCode tab is reached through its own server first. The prompt enters the
# session's inbox (`steer` is delivered before the next model call, mid-work;
# `queue` waits for the end of the current work) and the server answers with the
# item it created, which the entry reads back from the inbox: that proof does not
# depend on the tab redrawing at all, and a loaded machine that starves kitty
# cannot swallow the message. `drain` (the third argument) first turns anything
# the inbox still holds as `queue` into ONE steer carrying each note with the
# time it was queued, because a seat looping inside one turn never ends it. A
# `--standalone` tab runs its own server, so the tab's own process is named too
# and its loopback server is asked before the shared registry's. A machine with
# no server configured, or one that does not answer, falls through to the typed
# path, whose receipt is a new row in the tab's own store.
# Exit 0 delivered; 3 the server took it but the read-back failed (never
# resend blind); 1 nothing was sent through the server, so type instead.
opencode_api_send() { # $1 = session id, $2 = steer|queue, $3 = drain
  local out rc why mid acc drn api_ms
  local args=(send --session "$1" --delivery "$2")
  [ -z "${3:-}" ] || args+=(--drain)
  case "${OPENCODE_TAB_PID:-}" in
    ''|*[!0-9]*) : ;;
    *) args+=(--pid "$OPENCODE_TAB_PID") ;;
  esac
  case "$TIMEOUT" in ''|*[!0-9]*) api_ms=15000 ;; *) api_ms=$(( TIMEOUT * 1000 )) ;; esac
  [ "$api_ms" -ge 1000 ] || api_ms=1000
  args+=(--timeout "$api_ms")
  rc=0
  out=$(printf '%s' "$TEXT" | node "$OPENCODE_PROMPT_JS" "${args[@]}" 2>/dev/null) || rc=$?
  why=$(stream_field "$out" 'map(select(.phase != "accepted")) | last | .why // empty')
  mid=$(stream_field "$out" 'map(select(.phase != "accepted")) | last | .messageId // empty')
  drn=$(stream_field "$out" 'map(select(.phase == "drained")) | last | .drained // empty')
  # The entry prints an `accepted` line the moment the server takes the prompt,
  # before the read-back. Seeing it with no final answer means the proof was cut
  # off, not that nothing was sent: typing now would deliver the text twice.
  acc=$(stream_field "$out" 'map(select(.phase == "accepted")) | last | .messageId // empty')
  case "$rc" in
    0)
      note "delivered to session $1 through its OpenCode server (message ${mid:-?}, delivery $2); nothing was typed into the tab"
      if [ -n "$drn" ] && [ "$drn" != 0 ]; then
        note "$drn earlier queued note(s) went with it as one combined steer, each with the time it was queued"
      fi
      exit 0 ;;
  esac
  # A tear can fall inside the accepted line itself, so `acc` is empty while the
  # stream still carries the marker: the server took the prompt and only its id
  # is lost. That is the same do-not-resend case, never a fall-through to typing.
  if [ -z "$acc" ] && grep -q '"phase"[[:space:]]*:[[:space:]]*"accepted"' <<<"$out"; then
    note "the OpenCode server took the prompt for session $1, but the accepted marker was torn and its item id is unreadable (${why:-the call was stopped before the read-back answered})."
    die "not proven delivered — do NOT send it again blind; look at the session first" 3
  fi
  if [ "$rc" = 3 ] || [ -n "$acc" ]; then
    note "the OpenCode server took the prompt for session $1 as item ${acc:-${mid:-?}}, but it could not be read back from the session's inbox or message log (${why:-the call was stopped before the read-back answered})."
    die "not proven delivered — do NOT send it again blind; look at the session first" 3
  fi
  note "session $1 did not take the prompt through its OpenCode server (${why:-no answer}); typing it into window $WID instead"
  return 1
}

# --cancel: the waiter is what is being stopped, so a dead window is not an
# error here — its waiter (if any) is killed and the pid file removed either way.
if [ "$CANCEL" = 1 ]; then
  pf=$(queue_pidfile "$WID"); lf=$(queue_logfile "$WID")
  if [ ! -f "$pf" ] && oc=$(opencode_tab_session "$WID"); then
    die "window $WID is an OpenCode tab and its --queue was handed to the session's server, which took it at send time: there is no waiter to cancel and nothing can be withdrawn from here (message sent to ${oc#opencode:})" 1
  fi
  [ -f "$pf" ] || die "nothing is queued for window $WID" 1
  qpid=$(cat "$pf" 2>/dev/null || true)
  if [ -n "$qpid" ] && kill -0 "$qpid" 2>/dev/null; then
    kill -- "-$qpid" 2>/dev/null || kill "$qpid" 2>/dev/null || true
    # The killed wrapper writes no verdict of its own, so this is the log's
    # last line. Wait for it to be gone first, or a slow death could append
    # after us and the last line would lie.
    for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$qpid" 2>/dev/null || break; sleep 0.2; done
    printf 'kitty-send: queued waiter cancelled by --cancel at %s\n' "$(date +%T)" >>"$lf"
    rm -f "$pf"
    note "cancelled the queued send to window $WID (pid $qpid). Its log says whether anything went out before that: $lf"
    exit 0
  fi
  rm -f "$pf"
  note "the queued send to window $WID had already finished (pid ${qpid:-?} is gone); its verdict is in $lf"
  exit 0
fi

# One fresh read of the target, never a cached one: the pid, the title and the
# foreground processes the Copilot check below reads are what kitty says now.
wrc=0; win_record "$WID" fresh || wrc=$?
[ "$wrc" != 1 ] || die "window $WID is not alive (try --list)" 1
[ "$wrc" = 0 ] || { kitty_diag; die "kitty remote control unavailable (is this a kitty terminal with allow_remote_control on?) — cannot tell whether window $WID is alive (nothing was sent)$KITTY_DIAG" 12; }
window_pid=$WREC_PID
window_title=$WREC_TITLE
last_rec=$WREC; last_title=$WREC_TITLE
# A Copilot seat is delivered to only while a live Copilot is in the window's
# foreground. Any sign that the window is or was a Copilot seat (the binding,
# a lock named by the window pid, the title) without one is exit 17: the
# message would otherwise run as a command in the shell left behind.
copilot_pid=""
if copilot_pid=$(copilot_process_for_window "$window_pid" "$WREC"); then
  copilot_bind_window "$WID" "$window_pid"
elif copilot_window_bound "$WID" "$window_pid" \
  || copilot_session_for_pid "$window_pid" >/dev/null \
  || printf '%s' "$window_title" | grep -qi 'copilot'; then
  die "window $WID is a Copilot seat with no live Copilot process in its foreground; refusing to type into the shell left behind (nothing was sent)" 17
fi
COPILOT_TAB=0; COPILOT_EVENTS=""; COPILOT_HEAD=""
if [ -n "$copilot_pid" ] && copilot_dir=$(copilot_session_for_pid "$copilot_pid"); then
  COPILOT_EVENTS="$copilot_dir/events.jsonl"
  [ -r "$COPILOT_EVENTS" ] && COPILOT_TAB=1
fi

# --queue to an OpenCode tab: the session's server takes the message now and a
# steer is delivered before the agent's next model call, even mid-work, instead
# of a detached waiter polling a screen that may never go idle (a seat looping
# inside one turn never does). The drain also folds anything the inbox still
# holds as `queue` into one combined steer, so no note waits for a turn end.
#
# Whatever the mode, a window whose OpenCode client names no provable session is
# refused HERE (exit 19), before any wait loop, waiter or API call: a refusal
# found only after a --wait-idle, --deadline or --idle-when wait would have held
# the caller for the whole bound first, and a --now or bare send would have
# reached the typed path with no proof of which session it types into.
if qjs=$(tab_state_json_warn "$WID" "${WREC:-}"); then
  refuse_unproven_opencode "$qjs"
  if [ "$QUEUE" = 1 ]; then
    oc=$(printf '%s' "$qjs" | jq -r '.session // ""' 2>/dev/null)
    case "$oc" in
      opencode:?*)
        OPENCODE_TAB_PID=$(printf '%s' "$qjs" | jq -r '.pid // 0' 2>/dev/null)
        case "$OPENCODE_TAB_PID" in ''|*[!0-9]*|0) OPENCODE_TAB_PID="" ;; esac
        opencode_api_send "${oc#opencode:}" steer drain || true ;;
    esac
  fi
fi

# --queue: hand the wait to a detached waiter and return. The waiter is this
# same script (run with KITTY_SEND_WAIT_UNBOUNDED=1 when no bound was given,
# otherwise with --wait-idle), so it sends with the same dialog check and the
# same proof; its stdout/stderr go to the log, its pid to the pid file, and it
# removes the pid file when it finishes. Before that it appends one verdict
# line, `queued waiter exit rc=N [(SIGNAME)] at HH:MM:SS`, because the pid
# file goes however the waiter ends: without the line, a waiter that died
# silently after a heartbeat read exactly like one that delivered.
# A log whose last line is not a verdict means the
# wrapper itself was killed. setsid puts it in its own process
# group, which is what lets --cancel kill the waiter and its sleep together
# by pid and touch nothing else.
if [ "$QUEUE" = 1 ]; then
  # Refused here, not only in the waiter, whose exit the caller never sees. A
  # turn that still runs is held instead; the waiter asks again before it types.
  run_proof "$WID" ending
  [ "$PROOF_RC" != 2 ] || refuse_ending
  # No bound -> UNBOUNDED. The old fixed 600 s default died
  # on any tab inside a pre-push suite ("target still busy after 600s", x4 on
  # 2026-09-05); an unbounded waiter delivers whenever the tab finally goes
  # idle, and the heartbeat below keeps a long wait readable as alive.
  unbounded=0
  [ "$WAIT_IDLE" -gt 0 ] || unbounded=1
  mkdir -p "$QUEUE_DIR"
  pf=$(queue_pidfile "$WID"); lf=$(queue_logfile "$WID")
  if [ -f "$pf" ]; then
    qpid=$(cat "$pf" 2>/dev/null || true)
    if [ -n "$qpid" ] && kill -0 "$qpid" 2>/dev/null; then
      die "a send is already queued for window $WID (pid $qpid, log $lf) — nothing was sent; --cancel it or let it finish" 6
    fi
    rm -f "$pf"
  fi
  args=(--to "$WID" --timeout "$TIMEOUT")
  if [ "$unbounded" = 1 ]; then
    args+=(--wait-idle 0)
  else
    args+=(--wait-idle "$WAIT_IDLE")
  fi
  if [ -n "$FILE" ]; then args+=(--file "$FILE"); else args+=(--text "$TEXT"); fi
  [ "$EXPECT_GIVEN" = 0 ] || args+=(--expect "$EXPECT")
  # Forward --idle-when or the waiter inherits the busy check this flag exists
  # to relax, and a queued steer waits out a tab that was never working.
  [ -z "$IDLE_WHEN" ] || args+=(--idle-when "$IDLE_WHEN")
  KITTY_SEND_WAIT_UNBOUNDED="$unbounded" setsid bash -c 'exec >"$1" 2>&1; pf=$2; shift 2; "$@"; rc=$?
      sig=; [ "$rc" -le 128 ] || sig=" (SIG$(kill -l $((rc - 128)) 2>/dev/null || echo ?))"
      printf "kitty-send: queued waiter exit rc=%s%s at %s\n" "$rc" "$sig" "$(date +%T)"
      rm -f "$pf"; exit $rc' \
    _ "$lf" "$pf" bash "$0" "${args[@]}" </dev/null &
  qpid=$!
  printf '%s\n' "$qpid" > "$pf"
  if [ "$unbounded" = 1 ]; then
    note "queued for window $WID: waits until it goes idle (no deadline; heartbeat every ${KITTY_SEND_HEARTBEAT_S:-300}s), then sends with the usual proof (pid $qpid, log $lf)."
  else
    note "queued for window $WID: waits up to ${WAIT_IDLE}s for it to go idle, then sends with the usual proof (pid $qpid, log $lf)."
  fi
  note "cancel with: kitty-send.sh --cancel --to $WID"
  exit 0
fi

# WHEN to send. Two states of the target are read before anything is typed:
# a dialog on screen (never send: exit 4) and a spinner in the title (never
# send by default: exit 7 — wait for it with --wait-idle/--deadline/--queue,
# or accept the discard with --now). The loop runs when a bound was given OR
# the waiter was spawned unbounded (KITTY_SEND_WAIT_UNBOUNDED=1, set by
# --queue with no bound is unbounded: it never times out and logs
# a heartbeat every KITTY_SEND_HEARTBEAT_S seconds (default 300, overridable
# so the heartbeat can be tested without waiting five minutes).
WAIT_UNBOUNDED=0
[ "${KITTY_SEND_WAIT_UNBOUNDED:-0}" = 1 ] && WAIT_UNBOUNDED=1
# An unbounded waiter has no deadline, so a proof refusal (placeholder hint,
# a draft in the composer, a not-yet-idle record) means "not idle yet", never
# "give up": a refusal at the chokepoint would exit 11 and drop a send whose
# caller already got exit 0. Only a refusal (PROOF_RC 2) keeps it polling; a
# proof that cannot run (127, a dialog) falls through to proof_gate, which
# fails loudly. A proven seat still holds a command that ends the conversation
# while background work runs, or while that cannot be told.
unbounded_proof_refuses() {
  [ "$WAIT_UNBOUNDED" = 1 ] || return 1
  if [ -z "$IDLE_WHEN" ]; then run_proof "$WID" idle; else run_proof "$WID" dialog --refuse-draft; fi
  [ "$PROOF_RC" != 2 ] || return 0
  [ "$PROOF_RC" = 0 ] || return 1
  run_proof "$WID" ending
  [ "$PROOF_RC" != 0 ]
}
if [ "$WAIT_IDLE" -gt 0 ] || [ "$WAIT_UNBOUNDED" = 1 ]; then
  idle_deadline=$(( $(date +%s) + WAIT_IDLE ))
  waited_ms=0; waited=0
  heartbeat_every=${KITTY_SEND_HEARTBEAT_S:-300}
  next_beat=$(( $(date +%s) + heartbeat_every ))
  # One fresh window read per pass, its record handed on to the busy check:
  # the pass that finds the target idle types into it, so a cached record
  # up to the TTL old could show idle a seat that just started a turn. The gap between passes grows from 2 s to 10 s
  # (KITTY_SEND_POLL_MS, KITTY_SEND_POLL_CAP_MS) while nothing changes and
  # starts over when the title (less its first character) or kitty's
  # availability changes; it never runs past a bounded wait's end,
  # and while kitty is backing off it is at least the breaker's own retry
  # time. kitty not answering is not the window dying.
  BACKOFF_BASE_MS=${KITTY_SEND_POLL_MS:-2000}; BACKOFF_CAP_MS=${KITTY_SEND_POLL_CAP_MS:-10000}
  backoff_reset; prev_snap=""; kitty_down=0
  while :; do
    wrc=0; win_record "$WID" fresh || wrc=$?
    [ "$wrc" != 1 ] || die "window $WID died while waiting for it to go idle (nothing was sent)" 1
    min_ms=0
    if [ "$wrc" = 2 ]; then
      kitty_down=1; min_ms=$WREC_RETRY_MS; snap="kitty-unavailable"
      if [ "$WAIT_UNBOUNDED" != 1 ] && [ "$(date +%s)" -ge "$idle_deadline" ]; then
        die "kitty remote control did not answer for window $WID within the ${WAIT_IDLE}s wait: $(kitty_down_text) (nothing was sent)" 12
      fi
    else
      kitty_down=0; title=$WREC_TITLE; snap="${title#?}"
      last_rec=$WREC; last_title=$title
      if ! target_busy "$title" "$WID" "$WREC" && ! dialog_or_die "$WID" && ! unbounded_proof_refuses; then
        [ "$waited" -eq 0 ] || note "target went idle after ${waited}s: $title"
        break
      fi
      if [ "$WAIT_UNBOUNDED" != 1 ] && [ "$(date +%s)" -ge "$idle_deadline" ]; then
        if dialog_or_die "$WID"; then
          die "target still shows a selection dialog after ${WAIT_IDLE}s (nothing was sent) — a dialog is the human's to answer" 5
        fi
        die "target still busy after ${WAIT_IDLE}s (nothing was sent): $title" 5
      fi
    fi
    [ "$snap" = "$prev_snap" ] || backoff_reset
    prev_snap=$snap
    max_ms=""
    if [ "$WAIT_UNBOUNDED" != 1 ]; then
      max_ms=$(( (idle_deadline - $(date +%s)) * 1000 ))
      [ "$max_ms" -gt 0 ] || max_ms=0
    fi
    backoff_sleep "$min_ms" "$max_ms"
    waited_ms=$((waited_ms + BACKOFF_SLEPT_MS)); waited=$((waited_ms / 1000))
    if [ "$WAIT_UNBOUNDED" = 1 ] && [ "$(date +%s)" -ge "$next_beat" ]; then
      if [ "$kitty_down" = 1 ]; then
        note "still waiting for window $WID after ${waited}s (nothing sent yet): $(kitty_down_text) — the queued send is still held; cancel with: kitty-send.sh --cancel --to $WID"
      else
        note "still waiting for window $WID to go idle after ${waited}s (nothing sent yet) — the queued send is still held; cancel with: kitty-send.sh --cancel --to $WID"
      fi
      next_beat=$(( $(date +%s) + heartbeat_every ))
    fi
  done
fi

if dialog_or_die "$WID"; then
  note "window $WID is showing a selection dialog (${PROOF_REASON})."
  note "Keystrokes sent now are hotkeys in that dialog, and the \\r selects the highlighted option."
  die "refusing to type into a dialog (nothing was sent) — answer it in the window, or pass --wait-idle N" 4
fi

# A mid-turn target: the message would land in its steering queue and the tool
# call in flight would have its result DISCARDED. That is a cost only the
# caller can weigh, so it is never paid by default: refuse unless the
# command line says --now. `die` prints regardless of --quiet, so a caller that
# silenced the notes still sees why nothing went out.
# The record read last (the fresh one at the start, or the wait loop's last
# pass, which judged the window idle) serves the busy checks and the session
# lookup below; it is not asked for again.
title=$last_title
pre_rec=$last_rec
if title_busy "$title" && steerable_screen "$WID"; then
  note "window $WID has a spinner in its title but its screen matches --idle-when: treating it as parked, not working."
fi
if target_busy "$title" "$WID" "$pre_rec"; then
  if copilot_busy "$WID"; then
    note "window $WID is a busy Copilot turn; Copilot sends are held until its turn ends"
    die "refusing to send into a busy Copilot target (nothing was sent) — pass --wait-idle N or --queue to hold" 7
  elif [ "$NOW" = 1 ]; then
    note "window $WID is mid-turn (spinner in the title); --now given, so the message lands in its steering queue"
    note "and the tool call in flight will have its result DISCARDED."
  else
    note "window $WID is busy (state file says busy, or a spinner in the title): $title"
    note "A message sent now would land in its steering queue and the tool call in flight would have its result DISCARDED."
    die "refusing to send into a mid-turn target (nothing was sent) — pass --wait-idle N to hold, --queue to hold in the background, or --now to accept the discard" 7
  fi
fi

# Idle at the send or not: the busy-transition proof in the poll
# loop below only means something when the target was idle here. A target that
# was already busy (--now) being busy afterwards proves nothing about this send.
if [ "$COPILOT_TAB" = 1 ]; then
  if copilot_busy "$WID"; then WAS_BUSY_BEFORE_SEND=1; else WAS_BUSY_BEFORE_SEND=0; fi
elif title_busy "$title" || [ "$(tab_state_of "$WID" "$pre_rec")" = busy ] || [ "$(claude_state_of "$WID" "$pre_rec")" = busy ]; then
  WAS_BUSY_BEFORE_SEND=1
else
  WAS_BUSY_BEFORE_SEND=0
fi

# Proof by state: where the tab's session file is linked, the post-send poll
# waits for a NEW role:user message row past this line count, and the echo
# proof below is skipped. Unknown (no link) keeps the echo proof, which is
# the weaker proof — its verdict says so.
TAB_SESSION=""; TAB_LINES=0; STATE_KNOWN=0
OPENCODE_TAB=0; OPENCODE_SID=""; OPENCODE_TAB_PID=""; OPENCODE_HEAD=""
# A Claude Code tab (see CLAUDE CODE TABS above) is asked first: tab-state
# reports its status too, but the send proof below needs CLAUDE_TAB, which the
# state branch does not set. Its transcript may not exist yet in a fresh
# session, which writes it with the first prompt: that is line count 0, not
# unknown.
CLAUDE_TAB=0; CLAUDE_HEAD=""
if claude_json=$(claude_session_json "$WID" "$pre_rec"); then
  TAB_SESSION=$(claude_transcript_of "$claude_json")
  TAB_LINES=0
  [ -f "$TAB_SESSION" ] && TAB_LINES=$(wc -l < "$TAB_SESSION")
  STATE_KNOWN=1; CLAUDE_TAB=1
  CLAUDE_HEAD=$(printf '%s' "$TEXT" | cut -c1-40 | tr -d '[:space:]')
fi
if [ "$CLAUDE_TAB" = 0 ] && state_json=$(tab_state_json "$WID" "$pre_rec"); then
  refuse_unproven_opencode "$state_json"
  st=$(printf '%s' "$state_json" | jq -r '.state' 2>/dev/null)
  if [ "$st" = "busy" ] || [ "$st" = "idle" ]; then
    TAB_SESSION=$(printf '%s' "$state_json" | jq -r '.session' 2>/dev/null)
    TAB_LINES=$(printf '%s' "$state_json" | jq -r '.lines' 2>/dev/null)
    case "$TAB_LINES" in ''|*[!0-9]*) TAB_LINES=0 ;; esac
    case "$TAB_SESSION" in
      opencode:*)
        # An OpenCode tab: the session lives in opencode.db, so there is no
        # file to look for. `lines` is the store's MAX(seq) before this send;
        # the proof below is a NEW type:user row past it.
        OPENCODE_TAB=1; OPENCODE_SID="${TAB_SESSION#opencode:}"; STATE_KNOWN=1
        OPENCODE_TAB_PID=$(printf '%s' "$state_json" | jq -r '.pid // 0' 2>/dev/null)
        case "$OPENCODE_TAB_PID" in ''|*[!0-9]*) OPENCODE_TAB_PID="" ;; esac
        OPENCODE_HEAD=$(printf '%s' "$TEXT" | cut -c1-40 | tr -d '[:space:]')
        # Its server first (see opencode_api_send): a prompt that needs no
        # screen read. Typing with the store-row proof is the fallback.
        opencode_api_send "$OPENCODE_SID" steer drain || true
        ;;
      *) : ;;  # no other tab kind has a record to prove a send by
    esac
  fi
fi
if [ "$CLAUDE_TAB" = 0 ] && [ "$OPENCODE_TAB" = 0 ] \
  && copilot_dir=$(copilot_session_for_pid "$window_pid"); then
  COPILOT_EVENTS="$copilot_dir/events.jsonl"
  if [ -r "$COPILOT_EVENTS" ]; then
    TAB_LINES=$(wc -l <"$COPILOT_EVENTS")
    COPILOT_HEAD=$(printf '%s' "$TEXT" | cut -c1-40 | tr -d '[:space:]')
    STATE_KNOWN=1; COPILOT_TAB=1
  fi
fi
# Does a user row past the pre-send count carry this message's start? The
# text match is what keeps a tool result or a task notification (also
# type:user rows) from counting as this send.
claude_row_landed() {
  tail -n "+$((TAB_LINES + 1))" "$TAB_SESSION" 2>/dev/null \
    | jq -r 'select(.type == "user") | .message.content
             | if type == "string" then . else ([.[]? | .text? // empty] | join(" ")) end' 2>/dev/null \
    | tr -d '[:space:]' | grep -qF -- "$CLAUDE_HEAD"
}
# The same proof for an OpenCode tab, from its own store: a type:user row for
# this session past the pre-send MAX(seq), whose `text` carries the start of
# this message. Read-only, so the live WAL store is never disturbed, and the
# row is written by opencode itself on submit — the tab's own receipt.
opencode_row_landed() {
  [ -n "$OPENCODE_SID" ] && [ -n "$OPENCODE_HEAD" ] || return 1
  [ -r "$OPENCODE_TAB_DB" ] || return 1
  node - "$OPENCODE_TAB_DB" "$OPENCODE_SID" "$TAB_LINES" "$OPENCODE_HEAD" <<'JS' 2>/dev/null
process.emitWarning = () => {};
const { DatabaseSync } = require('node:sqlite');
const [db, sid, after, head] = process.argv.slice(2);
const d = new DatabaseSync(db, { readOnly: true });
const rows = d
  .prepare("SELECT data FROM session_message WHERE session_id = ? AND seq > ? AND type = 'user' ORDER BY seq ASC")
  .all(sid, Number(after));
const want = String(head).replace(/\s+/g, '');
for (const r of rows) {
  let text = '';
  try { text = String(JSON.parse(r.data).text ?? ''); } catch { continue; }
  if (text.replace(/\s+/g, '').includes(want)) process.exit(0);
}
process.exit(1);
JS
}
copilot_row_landed() {
  tail -n "+$((TAB_LINES + 1))" "$COPILOT_EVENTS" 2>/dev/null \
    | jq -r 'select(.type == "user.message") | .data.content // empty' 2>/dev/null \
    | tr -d '[:space:]' | grep -qF -- "$COPILOT_HEAD"
}
copilot_composer_holds_text() {
  [ "$COPILOT_TAB" = 1 ] || return 1
  local screen
  screen=$(kitty @ get-text --match "id:$WID" --extent all 2>/dev/null | tr -d '[:space:]') || return 1
  [ -n "$COPILOT_HEAD" ] && printf '%s' "$screen" | grep -qF -- "$COPILOT_HEAD"
}
# Seconds after the first lone \r before the second (see THE send). A test
# seam as well.
CLAUDE_ENTER_AFTER="${KITTY_SEND_CLAUDE_ENTER_AFTER:-3}"
# A slash command is typed with its \r in one call and the composer can swallow
# that \r, leaving the command text in the box. Extra lone Enters pressed while
# the composer still holds it, at most this many; then exit 16.
SLASH_ENTER_TRIES="${KITTY_SEND_SLASH_ENTER_TRIES:-3}"
# Anything but a non-negative integer (a typo would make the numeric bound below
# never trip) falls back to the default.
case "$SLASH_ENTER_TRIES" in ''|*[!0-9]*) SLASH_ENTER_TRIES=3 ;; esac

# Proof to look for. Default to the tail of the message: distinctive enough to be
# this send, and short enough not to be diluted.
#
# The comparison STRIPS ALL WHITESPACE from both sides, and that is the whole
# trick. The target wraps a long line at its own width, so `get-text` returns the
# message broken across rows at a column that has nothing to do with word
# boundaries. Measured 2026-09-02 on a 108-column agent tab: the message arrived,
# the agent acknowledged it by name, and a literal `grep -F` on the last 40
# characters still failed, because the fragment spanned a wrap. Reporting "not
# delivered" for a delivery that worked is the one wrong answer here — it invites
# a resend, and a resend is what wedges an agent.
#
# A BUSY agent is the second way this went wrong (2026-09-02). When the target
# is mid-turn the message does not echo at the prompt at all: it lands in the
# agent's steering queue, which renders it HEAD-first and elided —
# "PR is good work and it goes further than the brief…". The tail is never
# on screen, so a tail-only match reports "not delivered" for every send to an
# agent that is actually working, which is most of them. A guard that cries wolf
# on the normal case is worse than no guard here, because the documented remedy
# for a real failure is "do not resend", and a caller who learns to ignore exit 3
# will resend exactly when it matters.
#
# So: match the tail OR the head — but only a NEW appearance of either. A
# fragment that is merely PRESENT proves nothing: a message the agent consumed
# persists in full in the scrollback, so its tail, and its head, sit on screen
# indefinitely after it is gone. Two messages sharing their first 40
# characters (the natural shape of a correction) plus a send-text that failed
# silently would otherwise confirm on the FIRST message's leftovers and report
# exit 0 for a message that never arrived. That is the one wrong answer this
# guard must not give: the documented remedy for a real failure is "do not
# resend", and a false green suppresses the resend decision the guard exists to
# get right. So the screen is snapshotted BEFORE the send and a match only
# confirms when it was not there a moment ago.

# A SLASH COMMAND is the third way a delivery can be real with no fragment on
# screen. Sent to an agent prompt, `/mcp reauth Neon` never echoes: the command's
# effect REPLACES its echo — the screen read "Waiting for browser
# authentication..." while the fragment match failed, and the script reported
# exit 3 for a delivery that landed (2026-09-07). A tail/head
# fragment is structurally unavailable for these, so for text starting with `/`
# (and no explicit --expect) the proof is the screen itself: CHANGED since the
# pre-send snapshot. Weaker than a fragment — an unrelated render would also
# count — but the send only happens against an idle target (the spinner gate),
# so a change within the timeout is attributable, and the alternative was
# teaching callers to ignore exit 3. --expect restores the fragment proof when
# a command's output is predictable.
EXPECT_HEAD="" # keep set for set -u. EXPECT is NOT reset here: it may carry
# a caller-supplied fragment (--expect, or the --file basename, the one part
# of a note template that differs between two sends). Only an empty EXPECT
# derives from TEXT below; a slash command with none still carries no
# fragment (SLASH_SEND).
SLASH_SEND=0
if [ -z "$EXPECT" ]; then
  if [ "${TEXT#/}" != "$TEXT" ]; then
    SLASH_SEND=1 # effect replaces the echo: no fragment to wait for (see above)
  else
    EXPECT=$(printf '%s' "$TEXT" | tail -c 40)
    EXPECT_HEAD=$(printf '%s' "$TEXT" | cut -c1-40)
  fi
else
  EXPECT_HEAD="$EXPECT"
fi
EXPECT_SQUASHED=$(printf '%s' "$EXPECT" | tr -d '[:space:]')
EXPECT_HEAD_SQUASHED=$(printf '%s' "$EXPECT_HEAD" | tr -d '[:space:]')

# Snapshot BEFORE the send. Same read and squashing the poll loop uses, so the
# absence test compares like with like. A FAILED read is not an empty screen:
# a window with nothing on it is a real state and must stay sendable, while an
# unreadable window makes the new-appearance test impossible. Failing open on
# a failed read would degrade to the presence check this guard exists to
# remove — empty snapshot, stale head on screen, false green — so a failed
# read sends nothing and exits 3: go look. The exit status of the read is the
# test, never the emptiness of its output.
# A slash command is snapshotted even on a linked tab: it writes no session
# row, so the screen changing is its only proof.
if [ "$STATE_KNOWN" = 0 ] || [ "$SLASH_SEND" = 1 ]; then
  if ! before_screen=$(kitty @ get-text --match "id:$WID" --extent all 2>/dev/null | tr -d '[:space:]'); then
    die "could not read window $WID's screen before the send (nothing was sent) — look at the window first" 11
  fi
else
  before_screen=""
fi
if [ "$STATE_KNOWN" = 0 ] && printf '%s' "$before_screen" | grep -qF -- '[Pastedtext#'; then
# A chip on screen BEFORE the send means the composer is dirty: send-text
# would concatenate onto whatever is already in it. Only in the no-session-record branch — a tab with a record proves by its
# row and never takes this path. With kitty-send's own stranded record for
# this window the leftover is recovered (Enter, wait for clear, drop the
# record, then send); without one it may be a human's draft, so nothing is
# sent and the exit is 9 with the recovery command printed verbatim.
  _chips_before=$(printf '%s' "$before_screen" | grep -oE 'Pastedtext#[0-9]+' | grep -oE '[0-9]+' | sort -nu | tr '\n' ' ' || true)
  _rec=$(stranded_file "$WID")
  _owned_chips=""; _rec_pid=""; _rec_created=""
  if [ -f "$_rec" ]; then
    _rec_pid=$(grep -E '^pid=' "$_rec" 2>/dev/null | cut -d= -f2)
    _rec_created=$(grep -E '^created=' "$_rec" 2>/dev/null | cut -d= -f2)
    _owned_chips=$(grep -E '^chips=' "$_rec" 2>/dev/null | cut -d= -f2-)
  fi
  # Read fresh: a stale record could match a reused id. No answer leaves both
  # empty, which reads as not ours: nothing is pressed.
  win_record "$WID" fresh || true
  _cur_pid=$WREC_PID; _cur_created=$WREC_CREATED
  _owned=1
  if [ -z "$_rec_pid" ] || [ "$_rec_pid" != "$_cur_pid" ] || [ "$_rec_created" != "$_cur_created" ]; then
    _owned=0
  else
    for _c in $_chips_before; do
      case " $_owned_chips " in *" $_c "*) ;; *) _owned=0 ;; esac
    done
  fi
  if [ "$_owned" = 1 ]; then
    note "window $WID's composer already holds unsubmitted pasted text (chips ${_chips_before}) left by an earlier kitty-send — pressing Enter once to recover it"
    proof_gate --no-composer
    enter_allowed || die "Enter withheld from window $WID's stranded chip (nothing was sent): $ENTER_BLOCKED. Look at the window first." 11
    press_enter "$WID"
    _rec_deadline=$(( $(date +%s) + TIMEOUT ))
    _cleared=0
    while [ "$(date +%s)" -lt "$_rec_deadline" ]; do
      sleep 1
      _wrc=0; win_record "$WID" || _wrc=$?
      if [ "$_wrc" = 1 ]; then break; fi
      _s=$(kitty @ get-text --match "id:$WID" --extent all 2>/dev/null | tr -d '[:space:]' || true)
      if ! printf '%s' "$_s" | grep -qF -- '[Pastedtext#'; then _cleared=1; before_screen="$_s"; break; fi
    done
    if [ "$_cleared" = 1 ]; then
      rm -f "$_rec"
      note "a stranded earlier message was recovered in window $WID: the composer is clear, sending now"
    else
      die "window $WID's composer still holds unsubmitted pasted text (chips ${_chips_before}) after Enter — nothing was sent. Do NOT send it again blind: a second send is what enqueues an empty steering message and wedges an agent. Look at the window first." 11
    fi
  else
    die "window $WID's composer already holds unsubmitted pasted text (chips ${_chips_before}; owned by kitty-send: ${_owned_chips:-none}) — nothing was sent (exit 9): it may be a human's draft, and pressing Enter blindly could submit it early. To clear it by hand: $(enter_cmd_text "$WID")" 9
  fi
fi

# THE send. Text and carriage return in ONE call — see the header. Never split,
# except into a Claude Code tab (CLAUDE_ENTERS below), which has no steering
# queue for a lone \r to enqueue an empty message into.
#
# Measured 2026-09-29 on a haiku Claude tab (#38): a long one-line burst is
# taken as a paste. With its \r in the same call, that \r AND the next lone
# \r are both swallowed, at 1, 3, 5 and 8 s after the burst alike; only a
# second lone \r submits. The text alone, then one lone \r a second later,
# submits on that first \r. A short message submits either way. `send-key
# enter` submits nothing, so press_enter is not used for this.
CLAUDE_ENTERS=0
# THE CHOKEPOINT. The proof runs here, immediately before the first keystroke,
# in every mode, so no path to a keystroke skips it: not --queue's waiter, not
# agent-send's --wait-idle on its withdraw path, not a gap between the last
# idle poll and this line. A mode that CLAIMS the seat is idle (--queue,
# --wait-idle, --deadline, the detached waiter) gets the full proof: Claude Code
# tab, at its prompt (claudeSeatState), no dialog, an empty composer; any other tab: the dialog
# verdict only). A "/" text is NOT refused here: an explicit /rename or /compact
# sent by a caller that means it must go through (agent-send's mailbox path
# refuses it on its own). Every other mode (--now, a bare send, --idle-when, whose
# caller states its own parked proof) gets the dialog verdict: a busy
# mid-turn seat stays allowed there, but not one whose composer holds text
# (exit 11). A dialog is refused in EVERY mode (exit 4); no proof, or no
# node, refuses exit 11.
proof_gate
# A slash command goes out in one call with its Enter, so that Enter's proof
# runs here: without a composer on the screen it could answer a prompt.
if [ "$CLAUDE_TAB" = 1 ] && [ "$SLASH_SEND" = 1 ]; then
  enter_allowed || die "Enter withheld from window $WID's slash command (nothing was sent): $ENTER_BLOCKED. Look at the window first." 11
fi
# The last check, keyed on the text and not on SLASH_SEND (--expect clears
# that, and a bare "exit" is no slash).
run_proof "$WID" ending
case "$PROOF_RC" in
  0) ;;
  2|3) refuse_ending ;;
  *) die "cannot type a command that ends the conversation (nothing was sent): ${PROOF_REASON:-the proof exited $PROOF_RC}" 11 ;;
esac
# From here the keystrokes are out. SENT=1 plus the EXIT trap is the one
# mechanism that keeps the promise of the exit codes: any exit that is not one
# this section chooses (0, 3, 8, 10, 16) becomes 3, "sent, delivery not proven". A
# command that fails under set -e (or an unset variable, or a signal) would
# otherwise exit 1, which agent-send reads as "nothing was sent" and re-queues,
# delivering twice.
SENT=1
on_exit() {
  local rc=$?
  if [ "${SENT:-0}" = 1 ]; then
    case "$rc" in 0|3|8|10|16) ;; *) exit 3 ;; esac
  fi
}
trap on_exit EXIT
if { [ "$CLAUDE_TAB" = 1 ] || [ "$COPILOT_TAB" = 1 ]; } && [ "$SLASH_SEND" = 0 ]; then
  kitty @ send-text --match "id:$WID" "$TEXT" 2>/dev/null || true
  sleep 1
  row_landed=1
  if [ "$CLAUDE_TAB" = 1 ]; then
    claude_row_landed || row_landed=0
  elif [ "$COPILOT_TAB" = 1 ]; then
    copilot_row_landed || row_landed=0
  fi
  if [ "$row_landed" = 0 ] \
     && { [ "$CLAUDE_TAB" = 0 ] || [ "$NOW" = 1 ] || [ "$WAS_BUSY_BEFORE_SEND" = 0 ]; } \
     && enter_allowed; then
    kitty @ send-text --match "id:$WID" $'\r' 2>/dev/null || true
    CLAUDE_ENTERS=1
  fi
else
  kitty @ send-text --match "id:$WID" "$TEXT"$'\r' 2>/dev/null || true
fi
LAST_ENTER_AT=$(date +%s)

deadline=$(( $(date +%s) + TIMEOUT ))
confirmed=0
# Unsubmitted-paste-chip tracking: ENTER_SENT bounds the extra
# Enter to one per send; saw_chip remembers a chip was seen so the failure
# below records it instead of reporting a bare timeout.
ENTER_SENT=0; saw_chip=0; chip_now=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  sleep 1
  # Only kitty saying the window is gone ends the wait; no answer is not a death.
  _wrc=0; win_record "$WID" || _wrc=$?
  if [ "$_wrc" = 1 ]; then
    note "window $WID died after the message was sent"
    break
  fi
  # Proof by state: a NEW role:user row past the pre-send line count is the
  # tab receiving the text. Runs in place of every echo proof below, never
  # beside them: with a linked session file the screen cannot add evidence.
  if [ "$STATE_KNOWN" = 1 ]; then
    if [ "$OPENCODE_TAB" = 1 ]; then
      if opencode_row_landed; then
        confirmed=1; where="proved by opencode.db session_message row (a new type:user message reached $OPENCODE_SID)"; break
      fi
    elif [ "$CLAUDE_TAB" = 1 ]; then
      if claude_row_landed; then
        confirmed=1; where="proved by transcript row (a new user prompt with this text reached the Claude Code session's transcript)"; break
      fi
    elif [ "$COPILOT_TAB" = 1 ]; then
      if copilot_row_landed; then
        confirmed=1; where="proved by Copilot session event (a new user.message reached events.jsonl)"; break
      fi
    fi
    # One more lone \r, at most, if the transcript still shows no prompt:
    # a composer that swallowed the first. An Enter in an empty Claude Code
    # composer does nothing, so a first \r that did submit, with its row
    # slow to land (UserPromptSubmit hooks run first), costs nothing.
    if { [ "$COPILOT_TAB" = 1 ] || { [ "$CLAUDE_TAB" = 1 ] && { [ "$NOW" = 1 ] || [ "$WAS_BUSY_BEFORE_SEND" = 0 ]; }; }; } \
       && [ "$CLAUDE_ENTERS" = 1 ] \
       && [ "$(( $(date +%s) - LAST_ENTER_AT ))" -ge "$CLAUDE_ENTER_AFTER" ] \
       && { [ "$COPILOT_TAB" = 0 ] || { copilot_composer_holds_text && ! copilot_busy "$WID" && ! copilot_dialog_open "$WID"; }; } \
       && enter_allowed; then
      kitty @ send-text --match "id:$WID" $'\r' 2>/dev/null || true
      CLAUDE_ENTERS=2
      note "no prompt row in window $WID's transcript yet: sent a second lone Enter"
    fi
    # A slash command runs in the terminal client and writes no session row
    # (measured 2026-09-12: four /join sends reported "no new role:user row"
    # although each had run). Its proof is the screen changing since the snapshot.
    if [ "$SLASH_SEND" = 1 ]; then
      slash_screen=$(kitty @ get-text --match "id:$WID" --extent all 2>/dev/null | tr -d '[:space:]')
      if [ -n "$slash_screen" ] && [ "$slash_screen" != "$before_screen" ]; then
        confirmed=1; where="screen changed after the send (slash command: it writes no session row, so the screen is its proof; weaker than a session row)"; break
      fi
    fi
  fi
  # Echo proofs below run ONLY when the state was unknown (no linked session
  # file). With a linked file the session-row check above is the whole proof:
  # the screen cannot add evidence, and every paragraph below this gate is
  # the weaker proof the header names. A failed screen read here leaves the
  # screen empty (no fragment matches) and the run ends in exit 3, "sent, not
  # proven": the keystrokes are out, so the exit must never be 1 or 11. The
  # pre-send read that guards the false green already ran above and fails closed.
  if [ "$STATE_KNOWN" = 0 ]; then
  screen=$(kitty @ get-text --match "id:$WID" --extent all 2>/dev/null | tr -d '[:space:]')
  if printf '%s' "$screen" | grep -qF -- '[Pastedtext#'; then
  # An unsubmitted paste chip after the send means NOT DELIVERED, whatever
  # the fragment match below says: the trailing \r was swallowed into the
  # chip instead of submitting it. One Enter is pressed, at
  # most once per send, and only a chip gone AND the fragment echoed confirms.
    chip_now=$(printf '%s' "$screen" | grep -oE 'Pastedtext#[0-9]+' | sort -u | tr '\n' ' ' || true)
    saw_chip=1
    if [ "$ENTER_SENT" = 0 ] && enter_allowed; then
      press_enter "$WID"
      ENTER_SENT=1
    fi
    continue
  fi
  # A match only confirms when the fragment was NOT on screen before the send:
  # presence can be a leftover, a new appearance cannot (see the comment above
  # the snapshot). A duplicate of a still-displayed message stays unconfirmed,
  # which is exit 3 — "go look" — the safe answer under the do-not-resend rule.
  if [ -n "$EXPECT_SQUASHED" ] \
     && printf '%s' "$screen" | grep -qF -- "$EXPECT_SQUASHED" \
     && ! printf '%s' "$before_screen" | grep -qF -- "$EXPECT_SQUASHED"; then
    confirmed=1; where="echoed at the prompt (weaker proof: the window has no session file to read)"; break
  fi
  if [ -n "$EXPECT_HEAD_SQUASHED" ] \
     && printf '%s' "$screen" | grep -qF -- "$EXPECT_HEAD_SQUASHED" \
     && ! printf '%s' "$before_screen" | grep -qF -- "$EXPECT_HEAD_SQUASHED"; then
    confirmed=1; where="queued as steering, the agent is mid-turn (weaker proof: the window has no session file to read)"; break
  fi
  # Slash-command proof (see the paragraph above SLASH_SEND): the echo is
  # replaced by the command's effect, so the screen CHANGING is the evidence.
  # An unchanged screen still falls through to exit 3.
  if [ "$SLASH_SEND" = 1 ] && [ -n "$screen" ] && [ "$screen" != "$before_screen" ]; then
    confirmed=1; where="screen changed after the send (slash command: its echo is replaced by its effect; weaker proof: the window has no session file to read)"; break
  fi
  # Busy-transition proof: the send only goes out against an
  # idle target (the spinner gate above refused a busy one), so a spinner
  # appearing afterwards, with the screen changed since the pre-send
  # snapshot, means the text arrived and was submitted — the target started
  # a turn on it. Measured 2026-09-09: the fragment match failed for a send
  # that had landed, because the echo had left the readable screen while the
  # target was already executing the brief. Weaker than a fragment (it names
  # no text), so the verdict says exactly that — and it is skipped when the
  # target was already busy at the send (--now), where busy-afterwards
  # proves nothing.
  if [ "$WAS_BUSY_BEFORE_SEND" = 0 ]; then
    now_title=$(win_title "$WID" 2>/dev/null || true)
    if title_busy "$now_title" && [ -n "$screen" ] && [ "$screen" != "$before_screen" ]; then
      confirmed=1; where="target started working after the send (spinner appeared; the message fragment itself was not observed — weaker proof)"; break
    fi
  fi
  fi
done

# A slash command whose \r the composer swallowed leaves the command text in the
# box, and the screen CHANGED (the echo), which the proofs above take for the
# command's effect. So after the loop, while the composer still holds the typed
# text, press Enter again, at most SLASH_ENTER_TRIES times; text that survives
# them is exit 16. Claude Code tabs only. "Could not tell" (no node, no box on the
# screen, an unreadable screen, a dialog footer, a busy title) presses nothing: the verdict below stands.
slash_composer_rc() { # 0 clear, 2 still holds the text, anything else: could not tell
  local rc=0
  command -v node >/dev/null 2>&1 && [ -f "$TYPING_PROOF" ] || return 127
  printf '%s' "$TEXT" | node "$TYPING_PROOF" --window "$WID" --mode composer --stdin >/dev/null 2>&1 || rc=$?
  return "$rc"
}
if [ "$SLASH_SEND" = 1 ] && [ "$CLAUDE_TAB" = 1 ] && win_record "$WID"; then
  _slash_tries=0
  while :; do
    _src=0; slash_composer_rc || _src=$?
    [ "$_src" = 2 ] || break  # clear, a dialog is open, or could not tell: no Enter
    # A spinner in the title means the command was submitted and a turn runs:
    # another Enter could queue it a second time. Read fresh: a title cached
    # from before the send shows no spinner.
    if title_busy "$(win_title "$WID" fresh 2>/dev/null || true)"; then break; fi
    if [ "$_slash_tries" -ge "$SLASH_ENTER_TRIES" ]; then
      note "typed the slash command into window $WID, but its composer still holds the text after $SLASH_ENTER_TRIES extra Enter(s): typed, not proven submitted. Look at the window before resending (exit 16)."
      exit 16
    fi
    if ! enter_allowed; then
      note "Enter withheld in window $WID: $ENTER_BLOCKED. The slash command is typed, not submitted: look at the window before resending (exit 16)."
      exit 16
    fi
    kitty @ send-text --match "id:$WID" $'\r' 2>/dev/null || true
    _slash_tries=$(( _slash_tries + 1 ))
    note "the composer of window $WID still holds the slash command: pressed Enter again ($_slash_tries of $SLASH_ENTER_TRIES)"
    sleep 1
  done
fi

if [ "$confirmed" = 1 ]; then
  if [ "$STATE_KNOWN" = 1 ]; then
    note "delivered to window $WID — ${where:-observed on screen}"
    exit 0
  fi
  # No session file: the screen is the only proof, and a composer echoes
  # unsubmitted text too — typed, not proven submitted, never "delivered".
  # Like every unproven send this must never
  # invite a resend: the text may already sit in the composer.
  note "typed, not proven submitted in window $WID — ${where:-observed on screen} (no session file to read: nothing proves the target submitted it; look at the window before resending)"
  exit 10
fi
# An Enter was withheld: the text is typed and not submitted. Said before the
# mid-turn verdict below, whose "pending in its steering queue" would be false.
if [ -n "$ENTER_BLOCKED" ]; then
  note "Enter withheld in window $WID: $ENTER_BLOCKED. The text is typed, not submitted: look at the window first, do not resend."
  [ "$saw_chip" = 1 ] || exit 3
fi
# A chip survived the send (and the one Enter): the message reached the text
# box but was never submitted, so this is exit 3 with the chip named — not a
# bare timeout, and never an invitation to resend. The stranding is recorded
# (window id, chip numbers, pid, created_at, time) so the NEXT send can tell
# kitty-send's own leftover from a human's draft.
if [ "$saw_chip" = 1 ]; then
  _final_chips=$(screen_chips "$WID" | tr '\n' ' ' || true)
  [ -n "$_final_chips" ] || _final_chips="$chip_now"
  mkdir -p "$(dirname "$(stranded_file "$WID")")"
  win_record "$WID" fresh || true
  printf 'pid=%s\ncreated=%s\ntime=%s\nchips=%s\n' "$WREC_PID" "$WREC_CREATED" "$(date +%s)" "$_final_chips" > "$(stranded_file "$WID")"
  note "sent to window $WID but its composer still holds unsubmitted pasted text (chips ${_final_chips}) — the message reached the text box and was never submitted (this stranding is recorded for the next send)."
  note "Do NOT send it again blind: a second send is what enqueues an empty steering"
  note "message and wedges an agent. Look at the window first."
  exit 3
fi

# Mid-turn at the send and still mid-turn now: the message
# sits in the steering queue and no role:user row can reach the session file
# until the tool boundary, so "not reached" would be a timing artefact.
# Pending is the truthful verdict — and like every unproven send it must
# never invite a resend.
if [ "$STATE_KNOWN" = 1 ] && [ "$WAS_BUSY_BEFORE_SEND" = 1 ]; then
  end_title=$(win_title "$WID" 2>/dev/null || true)
  end_state="unknown"
  if end_json=$(tab_state_json "$WID"); then
    end_state=$(printf '%s' "$end_json" | jq -r '.state' 2>/dev/null)
  elif [ "$CLAUDE_TAB" = 1 ]; then
    end_state=$(claude_state_of "$WID")
  fi
  if title_busy "$end_title" || [ "$end_state" = "busy" ]; then
    note "sent to window $WID while it was mid-turn (--now); still mid-turn after ${TIMEOUT}s, so the message is pending in its steering queue — no new role:user row can reach its session file until the tool boundary ($TAB_SESSION, was $TAB_LINES lines)."
    note "Do NOT send it again blind: a second send is what enqueues an empty steering"
    note "message and wedges an agent. Look at the window first."
    if [ "$OPENCODE_TAB" = 1 ]; then
      note "(an OpenCode tab: the row would land in opencode.db's session_message for $OPENCODE_SID, past seq $TAB_LINES.)"
    fi
    exit 8
  fi
fi
if [ "$SLASH_SEND" = 1 ]; then
  note "sent the slash command to window $WID, but its screen did not change within ${TIMEOUT}s."
  note "A slash command writes no session row, so the screen is its only proof: look at the"
  note "window for the command's effect before sending it again."
  exit 3
fi
if [ "$CLAUDE_TAB" = 1 ]; then
  _pressed=""; [ "$CLAUDE_ENTERS" = 0 ] || _pressed=" and pressed $CLAUDE_ENTERS lone Enter(s)"
  note "sent to window $WID (a Claude Code tab)${_pressed}, but no new user prompt with this text reached its transcript within ${TIMEOUT}s ($TAB_SESSION, was $TAB_LINES lines)."
  note "The text may still sit in its composer: look at the window before sending again."
elif [ "$OPENCODE_TAB" = 1 ]; then
  note "sent to window $WID (an OpenCode tab), but no new type:user row with this text reached session $OPENCODE_SID's rows in opencode.db within ${TIMEOUT}s (was seq $TAB_LINES)."
  note "The text may still sit in its composer: look at the window before sending again."
elif [ "$COPILOT_TAB" = 1 ]; then
  note "sent to window $WID (a Copilot tab), but no new user.message with this text reached $COPILOT_EVENTS within ${TIMEOUT}s (was $TAB_LINES lines)."
  note "The text may still sit in its composer: look at the window before sending again."
else
  note "sent to window $WID but could not observe it on screen within ${TIMEOUT}s."
fi
note "Do NOT send it again blind: a second send is what enqueues an empty steering"
note "message and wedges an agent. Look at the window first."
exit 3
