# Claude Code's own session state, for a kitty window running `claude`.
# Sourced by bin/kitty-send.sh and bin/tab-state.sh; defines functions only.
#
# The `claude` process writes <config>/sessions/<pid>.json (sessionId, cwd,
# startedAt and statusUpdatedAt in epoch ms, status busy|idle|shell|waiting|blocked) and every turn
# to <config>/projects/<cwd with every character outside [A-Za-z0-9-] as
# '-'>/<sessionId>.jsonl.
#
# Env seams: CLAUDE_CONFIG_DIR moves the whole tree; CLAUDE_SESSIONS_DIR and
# CLAUDE_PROJECTS_DIR override one half each. KITTY_SEND_CLAUDE_SESSIONS_DIR
# and KITTY_SEND_CLAUDE_PROJECTS_DIR (the older names) win when both are set.
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-"$HOME"/.claude}"
CLAUDE_SESSIONS_DIR="${KITTY_SEND_CLAUDE_SESSIONS_DIR:-${CLAUDE_SESSIONS_DIR:-$CLAUDE_DIR/sessions}}"
CLAUDE_PROJECTS_DIR="${KITTY_SEND_CLAUDE_PROJECTS_DIR:-${CLAUDE_PROJECTS_DIR:-$CLAUDE_DIR/projects}}"
# Window reads through the shared cache, lock and breaker.
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/kitty-ls.sh"
# The session record of the claude process in this window, or exit 1. $2 is
# the `kitty @ ls` JSON when the caller already has it (saves a second ls);
# without it, one narrow read of the window, a cached answer allowed.
claude_session_json() { # $1 = window id, $2 = optional kitty @ ls JSON
  local pid f ls="${2:-}"
  if [ -z "$ls" ]; then win_record "$1" || return 1; ls=$WREC; fi
  pid=$(printf '%s' "$ls" | jq -r --argjson id "$1" '
    .[].tabs[].windows[] | select(.id == $id) | .foreground_processes[]?
    | select((.cmdline[0] // "") | test("(^|/)claude$")) | .pid' 2>/dev/null | head -1)
  [ -n "$pid" ] || return 1
  f="$CLAUDE_SESSIONS_DIR/$pid.json"
  jq -e '.sessionId and .cwd' "$f" >/dev/null 2>&1 || return 1
  cat "$f"
}
_CLAUDE_SESSION_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# A `busy` record covers two states: the seat's own turn, and a finished turn
# while background agents still work, in which the seat waits at its prompt.
# The one reading that tells them apart is lib/typing-proof.mjs's
# claudeSeatState (it reads the screen); this asks it and prints idle, busy or
# dialog. It fails closed: no node, a failed run or any other answer is busy.
# kitty is the `kitty` on PATH, as for every window read here (lib/kitty-ls.sh).
claude_busy_seat_state() { # $1 = window id
  local out=""
  if command -v node >/dev/null 2>&1 && [ -f "$_CLAUDE_SESSION_LIB/typing-proof.mjs" ]; then
    out=$(AGENT_MAILBOX_KITTY=kitty KITTY_SEND_CLAUDE_SESSIONS_DIR="$CLAUDE_SESSIONS_DIR" \
      node "$_CLAUDE_SESSION_LIB/typing-proof.mjs" --window "$1" --mode seat 2>/dev/null </dev/null) || out=""
  fi
  case "$out" in idle|dialog) printf '%s' "$out" ;; *) printf 'busy' ;; esac
}
claude_state_of() { # $1 = window id, $2 = optional kitty @ ls JSON; busy|idle|unknown
  local j
  j=$(claude_session_json "$1" "${2:-}") || { printf 'unknown'; return 0; }
  case "$(printf '%s' "$j" | jq -r '.status // ""' 2>/dev/null)" in
    # waiting (a permission prompt, a question, a plan approval) and blocked
    # are not at the prompt: a caller must not read them as idle. `shell` is a
    # finished turn with a background shell still running: at the prompt.
    # busy is idle only when the screen shows a finished turn with background
    # work alone (claude_busy_seat_state); a dialog stays busy here.
    busy) if [ "$(claude_busy_seat_state "$1")" = idle ]; then printf 'idle'; else printf 'busy'; fi ;;
    waiting|blocked) printf 'busy' ;; idle|shell) printf 'idle' ;; *) printf 'unknown' ;;
  esac
}
claude_transcript_of() { # $1 = session json
  local sid cwd
  sid=$(printf '%s' "$1" | jq -r '.sessionId')
  cwd=$(printf '%s' "$1" | jq -r '.cwd')
  printf '%s/%s/%s.jsonl' "$CLAUDE_PROJECTS_DIR" "$(printf '%s' "$cwd" | sed 's/[^A-Za-z0-9-]/-/g')" "$sid"
}
# Liveness of a session record, the rule claude-login-seats.sh # the companion configuration repo: its pid is alive AND /proc/<pid>/stat's start time
# (field 22, counted after the ")" that ends the command name) equals the
# record's procStart, so a recycled pid is not taken for the session.
claude_proc_start() { # $1 = pid; prints the start time or fails
  local stat
  stat=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  stat=${stat##*) }
  # shellcheck disable=SC2086: the split into fields is the parse.
  set -- $stat
  [ -n "${20:-}" ] || return 1
  printf '%s' "${20}"
}
claude_record_live() { # $1 = a sessions/<pid>.json path
  local pid start
  read -r pid start < <(jq -r '"\(.pid // "") \(.procStart // "")"' "$1" 2>/dev/null) || return 1
  [ -n "$pid" ] && [ -n "$start" ] || return 1
  [ "$(claude_proc_start "$pid")" = "$start" ]
}
# The live record holding session id $1, printed as JSON, or exit 1.
claude_live_record_of() { # $1 = session id
  local f
  for f in "$CLAUDE_SESSIONS_DIR"/*.json; do
    [ -f "$f" ] || continue
    [ "$(jq -r '.sessionId // ""' "$f" 2>/dev/null)" = "$1" ] || continue
    claude_record_live "$f" && { cat "$f"; return 0; }
  done
  return 1
}
# The model of each assistant turn in a transcript on stdin, one per line.
# Only an assistant row's own message.model counts: since Claude Code 2.1.309
# the api-request rows before the first turn list tools, and the advisor tool
# names its own model there (a haiku tab read as claude-opus-5-5, 2026-10-23).
# "<synthetic>" is Claude Code's own notices. -R plus fromjson? skips a
# half-written last line.
claude_assistant_models() {
  jq -R -r 'fromjson? | select(.type == "assistant") | .message.model // empty | select(startswith("claude-"))' 2>/dev/null
}
# The first synthetic auth rejection in a transcript on stdin, one name per
# line: the row's error (oauth_org_not_allowed) or, without one, its
# apiErrorCode. A synthetic assistant row is Claude Code's own notice when a
# turn is rejected before it runs — a subscription or organization the login
# may not use (#5500) — so only oauth/auth failures count, never an ordinary
# notice. The real transcript carries error/apiErrorCode at the top level; a
# nested message.error is read too. -R plus fromjson? skips a half-written
# last line, as above. Callers use this only on failure paths: a synthetic
# row before a successful turn proves normally.
claude_synthetic_auth_error() {
  jq -R -r 'fromjson?
    | select(.type == "assistant" and .message.model == "<synthetic>")
    | ((.error // .message.error // "") as $e | (.apiErrorCode // "") as $c
       | select(($e | test("oauth|auth"; "i")) or ($c | test("oauth|auth"; "i")))
       | if $e != "" then $e else $c end)' 2>/dev/null
}
