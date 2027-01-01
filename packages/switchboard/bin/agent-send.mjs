#!/usr/bin/env node
// Send a message to another agent through its mailbox and prove delivery by
// the consumer's own ack row, not by reading a screen. Same flag vocabulary as kitty-send.sh, so callers change one
// command name: --to, --text, --file, --now, --stop, --idle-when, --queue,
// --digest, --deadline. Priority mapping: --now (and a bare --text) is `now`,
// --stop is `stop`, --idle-when is `idle`, --queue is `queue`, --digest is
// `digest` (parked for the recipient's turn-end drain). A window id
// resolves by the window id the recipient recorded in its beacon
// (KITTY_WINDOW_ID, via mailbox-inject), not by cwd, so two sessions sharing
// one cwd stay addressable. Exit 0 on ack. After an unacked wait the sender
// re-reads the ack once (a "no ack" at the wait limit is not "not delivered":
// rows ack 20 s to 3 min later), withdraws the mailbox row, and falls through
// to kitty-send.sh, saying "queued, recipient busy/parked" with the next step
// instead of phrasing the wait limit as a failure; the row id and the mailbox
// path print on stderr either way. The message is never dropped on that path:
// with no kitty window to fall back to, the row is left queued, and
// when kitty-send sends nothing the message goes back in the mailbox; both
// exit 3. A recipient with no registered consumer
// (beacon mailbox flag, set by the consumer hook each turn) falls through to
// kitty-send.sh (resolved relative to this file) and says so on stderr; when the
// recipient is a role, whose holder's mailbox key is known, a failed typing
// attempt parks the row there instead (exit 3, pending). So does a window id or title with no
// mailbox consumer behind it at all (a plain shell — the
// supervisor steer path), while an ambiguous window stays a fatal error.
// --stop is an alias of --now there; only a window that is not busy is typed
// into, and a busy one is held (a mailbox row, else kitty-send --queue). The
// sender prunes stale mailboxes before resolving. --read prints and acks this
// session's unacked rows (the inbox-read entry a session without a hook prompt calls); --cancel
// withdraws one queued row by id; --status reports what became of one.
//
// A slash command cannot travel this way. A mailbox row reaches the
// recipient as a user message, so "/collab" arrives as the literal text
// "/collab" and runs nothing (measured 2026-09-12: two acked rows, two
// literal replies). A slash command runs in the terminal client: send it
// with kitty-send.sh into a window the sender may type into, and confirm it
// on the target's screen, since it writes no session row to prove it by.
//
// The process title is rewritten to "agent-send" once the argv is parsed,
// so the message text is not in /proc/<pid>/cmdline: another session's
// `pkill -f <pattern>` aimed at its own process matched a waiting sender
// whose --text quoted the same URL, and SIGTERM ended the send (2026-10-26). A multi-line --text travels the mailbox as it is; on
// the kitty fallback, which types one line, it is written to a note under
// the switchboard state dir (AGENT_SWITCHBOARD_NOTES_DIR overrides) and
// sent as --file. Notes older than NOTE_RETENTION_DAYS are pruned there.
//
// Output: the default is one stderr line, the final verdict (queued, acked,
// or the error). --verbose (or AGENT_SEND_VERBOSE=1) adds the step-by-step
// trace: the row written, the ack wait, the withdraw, the kitty-send
// fallback and its own stderr. Errors stay visible in both modes.
//
// --no-wait returns as soon as the mailbox row is durably written (exit 3),
// without the ack wait, the idle typing or the kitty fallback.
//
// A sender is told, on stderr, about its OWN rows that have waited over
// AGENT_SEND_STALE_QUEUE_MIN minutes (default 30) on a seat standing at its
// prompt: nothing is draining them, which is what a seat that reads busy
// although its screen shows the prompt leaves behind (#65). The exit code and
// stdout are unchanged; --cancel --id <id> withdraws the row, and --now only
// delivers a fresh send, so a sender withdraws first and only then sends again
// with --now (otherwise the old row stays queued and the seat gets it twice).
//
// A send to role:<name> with no live holder queues for the next claimant and,
// when AGENT_SEND_NOTICE_ROLE names a role, also leaves that role a short
// notice that mail for <name> has no reader (never for the notice role itself).
//
// --require-holder (with --to role:<name>) turns that case into a refusal: no live holder means exit 24,
// with no row, notice or typed text written (the stale-mailbox prune before it still runs), so a caller that
// must reach a reader (an alert) hears that nobody is there instead of reading exit 3 as "on its way".
// A live holder is sent to exactly as without the flag. 24 is sure; the absence of 24 is not a promise of a
// live reader: a seat that died inside the 20-minute fresh window still reads as live, and a roles
// database that is locked or unreadable reads as "no holder", so it gives a false 24, which costs a
// duplicate (the caller takes its next route), never a lost message.
//
// Tests only: AGENT_SEND_KITTY_SEND replaces the kitty-send.sh path
// (a stub records its argv), and the AGENT_MAILBOX_* seams of
// lib/agent-mailbox.mjs apply.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import {
  ack,
  appendMessage,
  cancelQueued,
  followRow,
  listSeats,
  pendingFrom,
  liveRoleHolder,
  mailboxPath,
  presenceSource,
  pruneStale,
  readUnacked,
  readUnackedByRoles,
  readInbox,
  readPresenceBeacons,
  kittyWindows,
  recipientKey,
  findRecentTopicDelivery,
  recordApiDelivery,
  recordTypedDelivery,
  supersedesNote,
  TOPIC_RE,
  resolveRecipient,
  waitForAck,
} from '../lib/agent-mailbox.mjs';
import { claudeSessionsDir, procStat, recordPresence, switchboardDir } from '../lib/presence.mjs';
import { kittyLs, kittyKnownDown, flattenWindows } from '../lib/kitty-ls.mjs';
import { isOpencodeSessionId, parsePromptStream } from '../lib/opencode-server.mjs';
import { senderSessionIdFromEnv } from '../lib/session-id.mjs';
import { nextDelay } from '../lib/backoff.mjs';
import { exitAfterFlush } from '../lib/exit-flush.mjs';
import { claimRole, describeReopen, roleHolder, SEAT_CLOSED, releaseRole, validateRoleName, withRolesDb } from '../lib/seat-roles.mjs';
import { recordHandover } from '../lib/seat-handover.mjs';
import { defaultStorePath, isStoreBusy } from '../lib/store.mjs';
import { typingVerdict, proofVerdict, endingVerdict, seatPromptReading, windowIsBusy as recordIsBusy, PROVEN, REFUSED, ENDING_BACKGROUND } from '../lib/typing-proof.mjs';

// --verbose / AGENT_SEND_VERBOSE: the trace of every step. Off, only the final
// verdict line and errors reach stderr.
let verbose = /^(1|true|yes)$/i.test(process.env.AGENT_SEND_VERBOSE ?? '');
const trace = (msg) => { if (verbose) process.stderr.write(msg); };
// The final verdict: `terse` by default, `full` (the long form) under --verbose.
const verdict = (terse, full = terse) => process.stderr.write(verbose ? full : terse);
// A pipe takes stdout asynchronously, so process.exit() straight after a
// large write drops what the pipe has not yet accepted (64 KiB cut).
const exitAfterStdout = exitAfterFlush;

const die = (msg, code = 1) => {
  process.stderr.write(`agent-send: ${msg}\n`);
  process.exit(code);
};
// Run without the machine's AGENT_SWITCHBOARD_DB, this bin opens a different,
// empty store, and an empty answer reads as "there are no seats" (#73). Stderr,
// so stdout stays the table or the JSON array its consumers parse.
const warnNoLiveSeats = (seats = listSeats()) => {
  if (seats.length > 0) return;
  process.stderr.write(`agent-send: no live seats in ${presenceSource()}; that answers for this store only, and AGENT_SWITCHBOARD_DB selects another\n`);
};
const usage = () => `Usage:
  agent-send.mjs --to <window-id|window:<id>|title-substring|mailbox-key|ses_id> (--text LINE | --file PATH)
                 [--now | --stop | --idle-when REGEX | --queue | --digest] [--deadline N] [--no-wait] [--require-holder] [--verbose] [--topic SLUG [--topic-window MIN] [--force-topic]]
  agent-send.mjs --read [--as <session-id>]
  agent-send.mjs --cancel --id <row-id> [--to <mailbox-key>]
  agent-send.mjs --status --id <row-id>
  agent-send.mjs --claim-role <name> [--take-over [--expect-holder <session-id>]] [--as <session-id>]
  agent-send.mjs --release-role <name> [--leave-queue] [--as <session-id>]
  agent-send.mjs --who [--json]

  --now         priority now (default when no mode is given: a bare send types and
                submits at once to an idle recipient; a busy one (session record, else title spinner;
                --idle-when outranks both) is never typed into: the row stays queued for its next
                tool call, or with no mailbox kitty-send --queue holds it for the next idle point)
  --stop        priority stop: an alias of --now. On a busy seat nothing is interrupted: the row
                is queued, and a one-line notice says so (a busy window is never typed into)
  --idle-when   priority idle (REGEX is the consumer's parked proof)
  --queue       priority queue: deliver without interrupting the recipient's turn.
                A recipient proven idle (Claude Code tab, session status idle or shell,
                no dialog, empty prompt line) when you send, or later, gets
                it typed in once it has been idle AGENT_SEND_IDLE_WAIT_S
                (default 5 s); exit 0. Without that proof nothing is typed
                and one line says why. A Claude Code recipient mid-turn keeps
                the row queued and takes it at its next tool call or when the
                turn ends. An OpenCode seat is reached through its server
                instead: a steer, delivered before the agent's next model call
                even mid-turn, and any backlog the inbox still holds as queue
                goes as ONE combined note carrying each note and the time it
                was queued (a seat looping inside one turn never ends it, which
                is how one seat held 18 notes on 2026-11-28). So --queue is safe to
                send to an idle seat. The wait is unbounded unless --deadline
                caps it, and a recipient with no kitty window to read waits
                for its own drain
  --digest      priority digest: park the row for the recipient's turn-end
                drain instead of interrupting it. Nothing is typed, posted to
                an OpenCode server, or waited on: exit 3 (pending), like
                --no-wait, and the row is released at the recipient's turn end
                (or at any drain once it is older than
                AGENT_SWITCHBOARD_DIGEST_MAX_HOLD_MS, default 30 min). For a
                periodic record-only note that must not land mid-turn.
                Refuses --now, --stop, --queue, --idle-when and --deadline
  --no-wait     return as soon as the mailbox row is durably written: exit 3,
                no ack wait, no idle typing, no kitty fallback. The recipient
                takes the row at its next tool call, prompt or turn end; an
                idle seat that makes none gets it only when it next prompts, so
                use plain --queue when the seat may be idle. Without a mailbox
                consumer there is no row to leave: nothing is typed and it exits 1
  --require-holder  with --to role:<name>: when no live session holds the role, exit 24 and
                write no row, notice or typed text, instead of queueing it for the
                next claimant (exit 3). A live holder is sent to as without the flag. Any other
                target, and the modes that read or move rows, exit 2
  --verbose     print every step on stderr (also AGENT_SEND_VERBOSE=1); the
                default is one line, the final verdict
  --deadline N  seconds to wait for the ack row (default 120; a busy recipient
                is bounded by AGENT_SEND_BUDGET_S instead, see docs/configuration.md)
  --topic SLUG  one delivery per topic: an earlier unacked message to the same
                recipient with the same topic, from any sender, is withdrawn and
                the new one says "(supersedes N)". Use it for broadcasts where
                only the latest copy matters (RESUME, a round's question).
                SLUG is [a-z0-9][a-z0-9._-]{0,63}; without it nothing collapses.
                A typed kitty fallback leaves an acked row too, so the store sees
                every delivery: a send whose topic was already DELIVERED to the
                recipient within --topic-window MIN (default 60) sends nothing,
                prints "already delivered: topic <t> at <ts> from <sender>" and
                exits 15 (suppressed, nothing sent; not 0, which means this
                message was delivered). --force-topic or a zero --topic-window sends
                anyway.
  --status      ask what became of a queued row: one stdout line, pending (since
                <ts>, <recipient>), delivered (at <ts>, <how>) or withdrawn (at
                <ts>); a row the sender withdrew and replaced (re-queue, typed
                fallback) answers with its replacement's state; typed but unproven
                reads "typed, delivery unproven" (exit 10, look at the window before resending;
                a kitty-send that exited 3 or died by a signal lands here). Exit 0 delivered, 3 pending, 10 typed unproven, 13 withdrawn, 14 no such
                row. A send whose ack wait ended without an ack prints
                "pending: row <id>; check with agent-send --status --id <id>"
  --read        print this session's unacked inbox rows, including the queues of
                the roles it holds, and ack them (inbox read;
                the session is this shell's own -- CLAUDE_CODE_SESSION_ID, else
                a well-formed OPENCODE_SESSION_ID -- unless --as names it)
  --cancel      withdraw one queued row so a later drain cannot deliver it. --id
                is enough: the row's own recipient is used, whatever --to says
                (exit 13: already delivered or withdrawn, 14: no such row)
  --to role:<name>  address a seat role instead of a window: it follows the
                session holding the role, and with no live holder the message
                is queued for the next holder (exit 3)
  --to window:<id>  the same as the bare window id, spelled the way a launch
                describes it. A window with no reachable consumer is refused
                in one line naming its session's mailbox key (or the --who
                route to one), never a candidate listing.
  --claim-role  make the current session the holder of a role; name is
                [a-z0-9][a-z0-9-]{0,63}, by convention <repo>-<purpose> with
                purpose naming the job (lead, ship, history-scrub); a seat may
                hold several roles. A role whose holder is live is NOT taken:
                exit 11 names the holder's window (close it, or --take-over
                once that session is gone). A dead or absent holder is taken
                without the flag. A session that sent its LOKA-DONE marker has
                finished: its roles were released then and it cannot claim one
                again (exit 11), unless it is resumed: a live process of the
                same session that started after the marker (found by its own
                hook or argv, not by a later tick) reopens it, and --take-over
                still applies.
  --take-over   with --claim-role: take the role from a holder whose session is
                gone, and write the handover row that lets the taker retire the
                window it displaced. A live holder is refused (exit 11): a bare
                take-over displaces a dead seat, never a running one
  --expect-holder <session-id>
                with --claim-role --take-over: displace only if the store still
                names this session as the holder. Checked inside the claim's
                write transaction, so a row that changed between the caller's
                read and the write is refused (exit 11, nothing changed); the
                handover row written names this session. It is also the only
                way to displace a live holder, so an operator's deliberate
                replacement (claude-tab.sh --reseat) passes the holder it saw.
                A holder it displaces while that holder is live is queued a
                role-event notice that mail to role:<name> no longer reaches it.
                Required with --take-over by a caller that read the holder itself
  --release-role  give up a role this session holds, e.g. a placeholder
                claimed before the real one; mail to it then waits for the
                next holder. Not held: exit 0. Held by another session: exit 12.
                Refused (exit 12) while unread rows are queued for the role:
                read them first (--read), or pass --leave-queue
  --leave-queue with --release-role: give the role up and leave its unread rows
                queued under role:<name> for the next holder (nothing is acked
                or discarded); stderr says how many stay. Any other use: exit 2
  --who         list seats: window, session, cwd, repo, branch, roles, kitty
                window title; a seat past the presence window whose process
                and kitty window are still alive is listed as "idle <N>m";
                --json prints it for machines. With no rows, stderr names the
                store it read; the exit code stays 0

  --file is a POINTER to a COPY: the recipient is sent "read <path>, a note
                written for you" plus "Message id: <id>" and "Source: <path>", and the path names a
                copy of your file in the switchboard notes dir (named by that
                id; kept while its row or a replacement is queued, else pruned
                after 14 days), so deleting or losing your scratch
                file after the send cannot dangle it. A relative PATH resolves
                against your cwd and must exist and be readable. An ack proves
                the row was queued and taken, never that the recipient has read
                the note. An OpenCode seat, which takes multi-line text through
                its server, is sent the note itself instead when the file is at
                most 8 KB (a path footer names the copy); a larger file there
                keeps the pointer. For a short message, --text carries it inline. A
                multi-line --text reaches a mailbox consumer whole; on the kitty
                fallback, which types one line, it is written to a note in the
                same dir and sent as --file.

  Exit: the code is the delivery verdict.
    0   delivered: acked in the mailbox, or kitty-send proved the text landed
    3   pending, do not resend: queued in the mailbox for the consumer (a
        Claude Code seat drains it at its next tool call, its next prompt
        or when its current turn ends; an OpenCode seat is steered through
        its own server before its next model call instead, so a turn that
        never ends does not hold it; a window showing the busy marker is
        never typed into, whatever the mode, so its row stays queued),
        re-queued after kitty-send sent nothing, a kitty --queue waiter
        started (its verdict lands in the queue log), or kitty-send sent it
        and could not prove it
    8   pending in the target's steering queue until the tool boundary, not
        lost; do not resend (an OpenCode seat whose server still holds the
        steer in the session's inbox at two reads a moment apart: the agent
        has not read it yet, busy or idle)
    10  typed but not proven submitted (kitty-send reached the window, no
        session row proves submission): look at the window, never resend blind
    16  typed, not proven submitted: a slash command still sits in the composer
        after kitty-send's extra Enters; look at the window, never resend blind
    1 4 5 6 7 9   failed, nothing sent and nothing queued (reached only when
        there is no mailbox to fall back to; a withdrawn row is re-queued and
        exits 3 instead): 1 usage or precondition, 4 selection dialog open,
        5 idle wait ran out, 6 a send is already queued, 7 mid-turn without
        --now/--queue/--wait-idle, 9 composer holds unsubmitted text; kitty-send's
        own 11 (screen unreadable before the send) and 12 (kitty remote
        control unavailable) are reported as 1. On 12, or whenever kitty
        remote control is down, one stderr line tells the calling Claude
        Code session to deliver with ListAgents + SendMessage({to: <session
        name>, message}) and, if a row is queued (exit 3), to withdraw it
        with --cancel --id <id>
    2   --no-wait refused: it cannot take --deadline, --now, --stop or --idle-when
    11  --claim-role refused: the role's holder is live (nothing changed), the
        holder row is not the one a --take-over was authorised for (nothing
        changed), or the session sent its LOKA-DONE marker and has finished
        (no resume proven)
    12  --release-role refused: another session holds the role, or the role
        still holds unacked rows queued for it, and --leave-queue was not
        given (nothing changed either way)
    13  --cancel found the row already delivered or already withdrawn (nothing written);
        --status: the row was withdrawn
    14  --cancel or --status found no row with that id (nothing written)
    15  --topic suppressed the send: the topic was already delivered to the
        recipient within --topic-window, so THIS message was not sent (benign
        when the earlier delivery is what you wanted; --force-topic sends anyway)
    19  refused, nothing sent: kitty-send found an OpenCode client in the
        window whose session it cannot prove (no client argv names it with
        --session, and its --prompt matches no single session). Reached only
        when agent-send hands kitty-send a window it did not resolve itself
        (a role holder's window, a kitty fallback) and there is no mailbox to
        park the row in; a withdrawn or parkable row is re-queued and exits 3
        instead. A window id or title that agent-send resolves itself is
        refused earlier: exit 1, "cannot be proven" with the reason on
        stderr. Name the session (--to ses_...) or restart the client with
        --session
    23  refused, nothing sent and nothing queued: a command that ends or wipes
        the conversation (/exit, /quit, /clear, /new, /reset, bare exit or
        quit) for a seat that is idle only because background work runs, in
        every mode. Send it once that work has finished
    24  --require-holder: no live session holds the role; no row, notice or typed text was
        written (not delivered: unlike 3, nobody will read it until a session claims the
        role). 24 is sure, but a send that does not exit 24 is no promise of a live reader:
        a seat that died inside the 20-minute fresh window still reads as live. A roles
        database that is locked or unreadable reads as "no holder" and gives a false 24:
        a duplicate at worst, never a loss
    any other code is unexpected: treat the message as not delivered, and look
    at the tab before resending
`;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const kittySend = () => process.env.AGENT_SEND_KITTY_SEND ?? process.env.AGENT_SWITCHBOARD_SEND ?? path.join(HERE, 'kitty-send.sh');
// The OpenCode prompt entry (`send` / `active`), the one place that talks to
// an OpenCode server. A test seam, like AGENT_SEND_KITTY_SEND.
const opencodePrompt = () => process.env.AGENT_SEND_OPENCODE_PROMPT ?? path.join(HERE, 'opencode-prompt.mjs');
// The helper's TOTAL budget for the POST plus the read-back (never one each:
// two bounds inside one parent kill is how a prompt gets sent twice), and the
// bound on the helper process itself, which must sit above the budget so the
// helper usually answers first. Either is overridable for a slow server.
const opencodeBudgetMs = () => {
  const v = Number(process.env.AGENT_SEND_OPENCODE_TIMEOUT_MS ?? 15000);
  return Number.isFinite(v) && v >= 500 ? Math.floor(v) : 15000;
};
const opencodeSpawnTimeoutMs = (budget) => {
  const v = Number(process.env.AGENT_SEND_OPENCODE_SPAWN_TIMEOUT_MS ?? NaN);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : budget + 5000;
};
// kitty-send.sh exit codes that mean NOTHING WAS SENT (its header's table):
// 1 usage or precondition, 4 a dialog was open, 5 the idle wait ran out, 6 a
// send is already queued, 7 mid-turn without --now/--queue/--wait-idle, 9
// the composer already held a paste chip that is not kitty-send's own, 11
// the screen was unreadable (or the composer not clear) before anything was
// typed. Exit 3 is the opposite: sent, delivery not proven.
// 12: kitty remote control did not answer (a timeout or an unreachable socket).
const KITTY_RC_DOWN = 12;
// 16: a slash command typed into a Claude Code tab still sits in its composer
// after kitty-send's bounded extra Enters. Typed, not proven submitted, like 10.
const KITTY_TYPED_UNSUBMITTED = 16;
// 23: a command that ends or wipes the conversation, over background work.
// Deliberately not in KITTY_SENT_NOTHING: that set is put back, this is refused.
const KITTY_ENDING_REFUSED = 23;
// 19: an OpenCode window whose session cannot be proven (no client argv names
// it): nothing was typed, so a withdrawn row goes back like any other refusal.
const KITTY_OPENCODE_UNPROVEN = 19;
const KITTY_SENT_NOTHING = new Set([1, 4, 5, 6, 7, 9, 11, KITTY_RC_DOWN, 17, KITTY_OPENCODE_UNPROVEN]);
// kitty-send's 11 and 12 are not agent-send's own 11 (--claim-role refused) and
// 12 (--release-role refused): both leave as 1, "nothing sent".
const exitOfKittySend = (st) => (st === 11 || st === KITTY_RC_DOWN ? 1 : (st ?? 1));
// How often a --queue sender re-reads the recipient window's title while it
// waits for the drain (one narrow `kitty @ ls` per poll): from
// AGENT_SEND_QUEUE_POLL_MS doubling to AGENT_SEND_QUEUE_POLL_CAP_MS while the
// reason it is held stays the same, back to the start when it changes. The
// ack itself is still read every 200 ms in between.
const envMs = (name, dflt) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};
const QUEUE_POLL_MS = envMs('AGENT_SEND_QUEUE_POLL_MS', 2000);
const QUEUE_POLL_CAP_MS = Math.max(QUEUE_POLL_MS, envMs('AGENT_SEND_QUEUE_POLL_CAP_MS', 10000));
// How long kitty-send may wait for idle after the typing proof passed (no --deadline).
const TYPE_AFTER_PROOF_WAIT_S = 5;
const KITTY_NOTHING_REASON = {
  1: 'usage or precondition error',
  4: 'selection dialog open',
  5: 'idle wait ran out',
  6: 'send already queued',
  7: 'mid-turn without --now/--queue/--wait-idle',
  9: 'composer holds unsubmitted text',
  11: 'screen unreadable or composer not clear',
  12: 'kitty remote control not answering',
  17: 'Copilot seat with no live Copilot in its foreground',
  19: 'OpenCode window whose session cannot be proven',
};
// When a re-queued row is delivered. A seat stuck on a selection dialog (4) or
// holding a draft or an unclear composer (9, 11) takes nothing at a tool call:
// someone has to clear it first, and the line must not promise otherwise.
// The typing proof's own reason (a held --queue, no kitty status) says the same.
const DIALOG_WHY_RE = /^session record status (waiting|blocked)|^a dialog is open/;
const COMPOSER_WHY_RE = /^composer holds text|^no composer box/;
const whenDelivered = (status, dflt = 'at its next tool call, next prompt or when its turn ends', proofWhy = null) => {
  if (status === 4 || DIALOG_WHY_RE.test(proofWhy ?? '')) return 'delivered only after the seat clears its selection dialog';
  if (status === 9 || status === 11 || COMPOSER_WHY_RE.test(proofWhy ?? '')) return 'delivered only after the seat clears its composer';
  return `delivered ${dflt}`;
};
// Exit 10 is typed-but-unproven (row 57): the text reached the window but no
// session row proves the target submitted it — NOT re-queued (the composer
// may already hold it; a mailbox re-delivery would double-deliver).

// Where a queued kitty-send's delivery verdict lands. Numeric window targets
// only; mirrors kitty-send.sh's QUEUE_DIR default. A fallback can exit 0
// while the queue log later says exit 9 (nothing sent), so the verdict
// needs a name, not just an exit code.
const kittyQueueLog = (target) => {
  if (!/^\d+$/.test(String(target))) return null;
  const runtime = process.env.XDG_RUNTIME_DIR ?? process.env.TMPDIR ?? '/tmp';
  return path.join(runtime, 'kitty-send', `queue-${target}.log`);
};

// kitty-send.sh --file sends this note rather than the file's bytes (a path
// the target reads itself); the mailbox text carries the same note so the
// recipient behaves identically whichever transport delivers it.
const senderLabel = () => process.env.AGENT_SWITCHBOARD_SENDER ?? 'another agent session';
// An OpenCode seat is reached through its server, which takes multi-line text,
// so a short --file goes there as the note itself. A pointer delivered in a
// batch with other messages was read as the next message's content and the
// file never opened (2026-11-28). Larger files keep the pointer.
const INLINE_NOTE_MAX_BYTES = 8 * 1024;
const fileNote = (file) =>
  `Note from ${senderLabel()}: read ${file}, ` +
  `a note written for you, and act on what it says. Use absolute paths and 'git -C <dir> ...'; do NOT rely on 'cd'.`;

// The kitty fallback types one line, so a multi-line text goes there as a
// --file note. The notes live in the switchboard state dir, not a session
// scratchpad, because the recipient may read the pointer long after the
// sender's session has ended.
const NOTE_RETENTION_DAYS = 14;
const notesDir = () => process.env.AGENT_SWITCHBOARD_NOTES_DIR ?? path.join(switchboardDir(), 'notes');
const writeNote = (content, id) => {
  const dir = notesDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const cutoff = Date.now() - NOTE_RETENTION_DAYS * 24 * 3600 * 1000;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).mtimeMs >= cutoff) continue;
      // A copy whose row (or the row that replaced it) is still queued is still
      // owed to a reader: keep it however old it is.
      if (name.endsWith('.md') && followRow({ id: name.slice(0, -'.md'.length) }).state === 'queued') continue;
      fs.rmSync(p, { force: true });
    } catch {
      // Another sender pruned it first.
    }
  }
  const note = path.join(dir, `${id ?? randomUUID()}.md`);
  // A --file copy is the file's own bytes. A text note gets a closing newline.
  const bytes = typeof content === 'string' ? (content.endsWith('\n') ? content : `${content}\n`) : content;
  fs.writeFileSync(note, bytes, { mode: 0o600 });
  return note;
};

// Where a displaced holder lives: its beacon's window id (the live beacon, else
// the newest one of that session that names a window) and the pid kitty reports
// for that window now, so a later close can tell a recycled id from the seat.
// A recorded host identity (pid and start time still matching a process in the
// window's foreground) names the seat first; the beacon's own pid is the
// fallback for rows written before host identities. Null when no window is known.
const displacedSeat = (sessionId, liveBeacon) => {
  let b = liveBeacon;
  if (b?.windowId == null) {
    try {
      b = readPresenceBeacons({ includeStale: true })
        .filter((x) => x.sessionId === sessionId && x.windowId != null)
        .sort((x, y) => String(y.lastTick).localeCompare(String(x.lastTick)))[0] ?? null;
    } catch {
      b = null;
    }
  }
  if (b?.windowId == null) return null;
  const windowId = Number(b.windowId);
  const win = kittyWindows({ fresh: true, match: `id:${windowId}` }).find((w) => w.id === windowId);
  if (win?.pid == null) return null;
  // Kitty reuses window ids after a restart, so a beacon's window id alone
  // proves nothing. Record the window only when it is shown to hold the
  // displaced session: the session record of its foreground claude process
  // names it, or the beacon's own pid is the window's pid.
  const named = (win.foreground ?? []).some((p) => {
    if (!/(^|\/)claude$/.test(String(p?.cmdline?.[0] ?? ''))) return false;
    try {
      return JSON.parse(fs.readFileSync(path.join(claudeSessionsDir(), `${p.pid}.json`), 'utf-8')).sessionId === sessionId;
    } catch {
      return false;
    }
  });
  const hostHolds = b.hostPid != null && b.hostStart != null &&
    (b.hostPid === win.pid || (win.foreground ?? []).some((p) => p?.pid === b.hostPid)) &&
    procStat(b.hostPid)?.start === b.hostStart;
  if (!named && !hostHolds && !(b.pid != null && b.pid === win.pid)) return null;
  return { windowId, pid: win.pid };
};

// The --who STATE column: live, idle Nm (host verified), or idle Nm (unverified)
// for a parked seat held only by the window rule.
const seatState = (x) =>
  x.idleMinutes == null ? 'live' : `idle ${x.idleMinutes}m${x.verified === true ? '' : ' (unverified)'}`;

// A Claude Code session record is live when its pid still runs the process that
// wrote it: the pid's start time in /proc must equal the record's procStart
// (the check lib/claude-session.sh's claude_record_live makes). A leftover record
// of a resumed or closed session fails it.
const procStartOf = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf-8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null;
  } catch { return null; }
};
const liveSessionRecords = () => {
  const dir = claudeSessionsDir();
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return out; }
  for (const f of files) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
      if (rec.pid != null && rec.procStart != null && procStartOf(rec.pid) === String(rec.procStart)) out.push(rec);
    } catch { /* an unreadable record is not live */ }
  }
  return out;
};

// How a peer reaches this session through Claude Code's built-in channel: the
// name its live record carries (what ListAgents prints), and whether another
// live session carries the same name, which would make the name ambiguous.
const peerTarget = (sessionId) => {
  if (sessionId == null) return { name: null, shared: false };
  const live = liveSessionRecords();
  const mine = live.find((r) => r.sessionId === sessionId && typeof r.name === 'string' && r.name !== '');
  if (!mine) return { name: null, shared: false };
  return { name: mine.name, shared: live.filter((r) => r.name === mine.name).length > 1 };
};

// One stderr line, once per run, for the calling Claude Code session: kitty
// remote control is not answering, so deliver through the built-in channel
// (ListAgents names the peers, SendMessage delivers) and withdraw the queued
// mailbox row, if there is one, so the text does not arrive twice.
let hinted = false;
const peerChannelHint = ({ sessionId, queuedId }) => {
  if (hinted) return;
  hinted = true;
  const { name, shared } = peerTarget(sessionId);
  let how;
  if (name != null && !shared) how = `SendMessage({to: ${JSON.stringify(name)}, message: <the same text>}) (ListAgents lists the live sessions)`;
  else if (name != null) how = `run ListAgents: the name ${JSON.stringify(name)} is shared by more than one live session, so pick the entry for session ${sessionId} and use its ref in SendMessage({to: <ref>, message: <the same text>})`;
  else how = 'run ListAgents, find the recipient by its name, and SendMessage({to: <that name>, message: <the same text>})';
  const cancel = queuedId != null
    ? `; then withdraw the queued row with --cancel --id ${queuedId} so it does not arrive twice`
    : '; nothing is queued, so there is no row to withdraw';
  process.stderr.write(`agent-send: kitty remote control is not answering (timed out or unreachable); if you are a Claude Code session, deliver this message with the built-in channel instead: ${how}${cancel}\n`);
};
// The hint applies when kitty-send said so (exit 12) or an earlier window-list
// call in this run already failed; that answer is reused, never asked again.
// kitty-send's 11 (nothing sent) can also mean kitty dropped after its own
// check, so that one status asks kitty again before it counts as up.
const rcDown = (status = null) => {
  if (status === KITTY_RC_DOWN || kittyKnownDown()) return true;
  if (status === 11) { kittyLs(); return kittyKnownDown(); }
  return false;
};

const senderWindowId = () => {
  const raw = process.env.KITTY_WINDOW_ID;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
};

// A sender's own queued row that nothing drains (#65). A row is delivered when the seat next answers, so a row
// older than the bound is fine while the seat's turn runs; it is stuck when the seat is at its prompt and the row
// is still there — the state a seat that reads busy although its screen shows the prompt leaves behind. Said on
// stderr, once per invocation, at most three rows: exit codes and stdout stay as they were.
const STALE_QUEUE_MIN = Number(process.env.AGENT_SEND_STALE_QUEUE_MIN ?? 30);
const staleQueueNotice = () => {
  if (!Number.isFinite(STALE_QUEUE_MIN) || STALE_QUEUE_MIN <= 0) return;
  const senderSessionId = senderSessionIdFromEnv();
  let rows;
  try {
    rows = pendingFrom({ from: recipientKey({ cwd: process.cwd(), sessionId: senderSessionId }), olderThanMs: STALE_QUEUE_MIN * 60_000 });
  } catch {
    return;
  }
  let told = 0;
  for (const row of rows) {
    if (told >= 3) return;
    let win;
    try {
      // A mailbox key resolves to the seat's beacon, whose window is `beaconWindowId`; a window target carries `windowId`.
      const r = resolveRecipient(row.key, { senderSessionId, senderCwd: process.cwd(), senderWindowId: senderWindowId() });
      win = r?.windowId ?? r?.beaconWindowId ?? null;
    } catch {
      continue;
    }
    if (win == null || !['idle', 'prompt'].includes(seatPromptReading(win))) continue;
    told += 1;
    process.stderr.write(`agent-send: your row ${row.id} to ${row.to} has waited ${Math.round(row.ageMs / 60_000)} min while that seat stands at its prompt, so nothing is draining it; withdraw it first (--cancel --id ${row.id}), then send again with --now\n`);
  }
};

const main = (argv) => {
  process.title = 'agent-send';
  let to = null;
  let text = null;
  let file = null;
  let mode = null;
  let idleWhen = null;
  let deadline = null;
  let topic = null;
  let topicWindow = 60;
  let topicWindowSet = false;
  let forceTopic = false;
  let read = false;
  let cancel = false;
  let statusQuery = false;
  let asSession = null;
  let rowId = null;
  let claimRoleName = null;
  let takeOver = false;
  let expectHolder = null;
  let releaseRoleName = null;
  let leaveQueue = false;
  let who = false;
  let json = false;
  let noWait = false;
  let digest = false;
  let requireHolder = false;
  const rest = [...argv];
  while (rest.length > 0) {
    const a = rest.shift();
    const need = (name) => {
      const v = rest.shift();
      if (v === undefined) die(`${name} needs a value`);
      return v;
    };
    if (a === '--to') to = need('--to');
    else if (a === '--text') text = need('--text');
    else if (a === '--file') file = need('--file');
    else if (a === '--now' || a === '--stop' || a === '--idle-when' || a === '--queue') {
      const want = a === '--now' ? 'now' : a === '--stop' ? 'stop' : a === '--idle-when' ? 'idle' : 'queue';
      if (mode != null && mode !== want) die('pass one of --now, --stop, --idle-when, --queue, not both');
      mode = want;
      if (a === '--idle-when') idleWhen = need('--idle-when');
    }
    else if (a === '--deadline') deadline = need('--deadline');
    else if (a === '--no-wait') noWait = true;
    else if (a === '--digest') digest = true;
    else if (a === '--require-holder') requireHolder = true;
    else if (a === '--verbose') verbose = true;
    else if (a === '--topic-window') {
      topicWindowSet = true;
      topicWindow = Number(need('--topic-window'));
      if (!Number.isFinite(topicWindow) || topicWindow < 0) die('--topic-window needs a number of minutes, 0 or more');
    }
    else if (a === '--force-topic') forceTopic = true;
    else if (a === '--topic') {
      topic = need('--topic');
      if (!TOPIC_RE.test(topic)) die(`--topic must match ${TOPIC_RE} (lowercase slug, at most 64 characters), got '${topic}'`);
    }
    else if (a === '--read') read = true;
    else if (a === '--cancel') cancel = true;
    else if (a === '--status') statusQuery = true;
    else if (a === '--as') asSession = need('--as');
    else if (a === '--id') rowId = need('--id');
    else if (a === '--claim-role') claimRoleName = need('--claim-role');
    else if (a === '--take-over') takeOver = true;
    else if (a === '--expect-holder') expectHolder = need('--expect-holder');
    else if (a === '--release-role') releaseRoleName = need('--release-role');
    else if (a === '--leave-queue') leaveQueue = true;
    else if (a === '--who') who = true;
    else if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') {
      process.stdout.write(usage());
      return exitAfterStdout(0);
    } else die(`unknown argument: ${a} (try --help)`);
  }
  // A flag that silently did nothing would let a caller believe it was checked: refuse it where it cannot apply.
  if (leaveQueue && releaseRoleName == null) die('--leave-queue goes with --release-role: it gives the role up and leaves its unread rows queued', 2);
  if (requireHolder && (statusQuery || read || cancel || who || claimRoleName != null || releaseRoleName != null || !String(to ?? '').startsWith('role:'))) {
    die('--require-holder only applies to --to role:<name> sends: it asks whether the role has a live holder', 2);
  }
  if (statusQuery) {
    if (rowId == null) die('--status needs --id <row-id>');
    if (to != null || text != null || file != null || mode != null || cancel || read || who || asSession != null || claimRoleName != null || releaseRoleName != null || takeOver || deadline != null || noWait || digest || topic != null || forceTopic || topicWindowSet || idleWhen != null || json) die('--status takes only --id (and --verbose)');
  }
  // Inbox read: print this session's unacked rows and ack them, the pull path
  // for a session whose hook prompt has not delivered them yet (host-agent
  // sessions get theirs injected at the next prompt).
  if (read) {
    if (to != null || text != null || file != null || mode != null || cancel) die('--read takes only --as');
    const sessionId = asSession ?? senderSessionIdFromEnv();
    if (sessionId == null) die('--read needs --as <session-id> outside a host-agent session');
    const found = readInbox(sessionId, {});
    for (const { key, row } of found) {
      process.stdout.write(`[${key}] from ${row.from} (${row.priority}, ${row.ts}): ${row.text}${supersedesNote(row)}\n`);
      try {
        ack({ key, id: row.id, deliveredAs: 'mcp' });
      } catch {
        // Best-effort — the row is still printed above.
      }
    }
    process.stderr.write(`agent-send: inbox ${found.length} unacked row(s) for ${sessionId}\n`);
    return exitAfterStdout(0);
  }
  if (json && !who) die('--json goes with --who');
  if (takeOver && claimRoleName == null) die('--take-over goes with --claim-role');
  if (expectHolder != null && claimRoleName == null) die('--expect-holder goes with --claim-role');
  if (expectHolder != null && !takeOver) die('--expect-holder goes with --take-over: it names the holder a take-over may displace');
  if (who) {
    if (to != null || text != null || file != null || mode != null || cancel || claimRoleName != null || releaseRoleName != null) die('--who takes only --json');
    const seats = listSeats();
    if (json) process.stdout.write(`${JSON.stringify(seats, null, 2)}\n`);
    else {
      const rows = seats.map((x) => [
        x.windowId ?? '-', (x.sessionId ?? 'anon').slice(0, 8), x.cwd, x.repo ?? '-', x.branch ?? '-',
        x.roles.join(',') || '-', seatState(x), x.title ?? '-',
      ].map(String));
      const head = ['WINDOW', 'SESSION', 'CWD', 'REPO', 'BRANCH', 'ROLES', 'STATE', 'TITLE'];
      const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
      for (const r of [head, ...rows]) process.stdout.write(`${r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd()}\n`);
    }
    warnNoLiveSeats(seats);
    return exitAfterStdout(0);
  }
  if (releaseRoleName != null) {
    if (to != null || text != null || file != null || mode != null || cancel || claimRoleName != null || takeOver) die('--release-role takes only --as');
    try { validateRoleName(releaseRoleName); } catch (e) { die(e.message); }
    const sessionId = asSession ?? senderSessionIdFromEnv();
    if (sessionId == null) die('--release-role needs --as <session-id> outside a host-agent session');
    // Releasing while mail queued for the role is still unread would orphan
    // that queue: only a holder can drain it, and after the release nobody
    // holds the role until someone claims it. Refuse like the other-holder
    // case below (exit 12, nothing changed) and name the way out.
    let leftQueued = 0;
    const heldByCaller = withRolesDb((db) => roleHolder(db, releaseRoleName))?.session_id === String(sessionId);
    if (heldByCaller) {
      const pending = readUnackedByRoles([releaseRoleName]).length;
      if (pending > 0 && !leaveQueue) {
        die(`--release-role refused: role ${releaseRoleName} still holds ${pending} unacked row(s) queued for it; it was not released. Read them first (agent-send --read --as ${sessionId}), then release; or release with --leave-queue to leave them queued for the next holder`, 12);
      }
      leftQueued = pending;
    }
    const outcome = withRolesDb((db) => releaseRole(db, { role: releaseRoleName, sessionId }));
    if (outcome.holder) {
      const h = outcome.holder;
      die(`role ${releaseRoleName} is held by session ${h.session_id}${h.window_id ? ` (window ${h.window_id})` : ''}, not this one; it was not released`, 12);
    }
    process.stderr.write(`agent-send: ${outcome.released ? `${sessionId} released role ${releaseRoleName}` : `role ${releaseRoleName} was not held; nothing to release`}\n`);
    if (outcome.released && leftQueued > 0) process.stderr.write(`agent-send: ${leftQueued} unread row(s) stay queued for the next holder of role ${releaseRoleName}\n`);
    process.exit(0);
  }
  if (claimRoleName != null) {
    if (to != null || text != null || file != null || mode != null || cancel) die('--claim-role takes only --as');
    try { validateRoleName(claimRoleName); } catch (e) { die(e.message); }
    const sessionId = asSession ?? senderSessionIdFromEnv();
    if (sessionId == null) die('--claim-role needs --as <session-id> outside a host-agent session');
    const wid = senderWindowId();
    const runClaim = () => withRolesDb((db) => {
      // Everything that reads presence or kitty is gathered before the write lock is
      // taken (those reads open the store themselves and would wait on it).
      const live = liveRoleHolder(db, claimRoleName, { sessionId });
      // A live holder is never displaced by a bare take-over: that flag is for a seat
      // whose session is gone. Only --expect-holder authorises displacing one, and that
      // authorisation is checked against the row the write transaction reads (below).
      if (live && expectHolder == null) return { refused: live };
      const seen = db.get('SELECT session_id FROM seat_roles WHERE role = ?', claimRoleName);
      const seenId = seen?.session_id ?? null;
      // The seat a take-over is authorised to displace: the caller's expectation when it
      // gave one, else the holder row read above.
      const displacedId = takeOver ? expectHolder ?? seenId : null;
      // A takeover leaves the evidence that lets the taker close the window it
      // displaced (claude-tab.sh --retire): the live holder when --expect-holder named
      // it, else a parked holder whose beacon aged out but whose window may still be
      // open. A bare take-over never reaches a live holder. The beacon passed is only
      // ever the displaced session's own: `live` was read before the lock, and with
      // --expect-holder it can name another session, whose window must not be retired.
      const liveBeacon = live != null && live.session_id === displacedId ? live.beacon ?? null : null;
      const seat = displacedId != null && displacedId !== sessionId ? displacedSeat(displacedId, liveBeacon) : null;
      // AGENT_SEND_PRELOCK_HOOK (tests only): an executable run between the reads above
      // and the write transaction below. The read-to-claim window cannot be opened from a
      // test any other way; one uses it to move the holder row exactly there, so the
      // beacon gathered above names a session the claim no longer displaces.
      if (process.env.AGENT_SEND_PRELOCK_HOOK) {
        const hook = spawnSync(process.env.AGENT_SEND_PRELOCK_HOOK, [], { stdio: 'inherit' });
        if (hook.error) die(`AGENT_SEND_PRELOCK_HOOK failed: ${hook.error.message}`, 1);
        if (hook.status !== 0) die(`AGENT_SEND_PRELOCK_HOOK exited ${hook.status}`, 1);
      }
      // The claim and the handover row it leaves are one write: a store that fails the
      // second takes the claim back with it, so a retry starts from the same state.
      return db.transaction(() => {
        const before = db.get('SELECT session_id FROM seat_roles WHERE role = ?', claimRoleName);
        const beforeId = before?.session_id ?? null;
        // The invariant that closes the read-to-claim window: the holder this claim is
        // authorised to displace is compared with the row the transaction itself reads,
        // never with a read taken before the lock. A row that names anyone else (live or
        // dead), or no row at all, refuses the whole claim: nothing is written.
        if (expectHolder != null && beforeId !== expectHolder) return { refusedHold: { expected: expectHolder, actual: beforeId } };
        // Without an expectation the authorisation names the holder the caller saw; that
        // holder is gone from the row, so the authorisation does not cover its successor.
        if (expectHolder == null && takeOver && beforeId !== seenId) return { refusedMoved: { seen: seenId, actual: beforeId } };
        const held = claimRole(db, { role: claimRoleName, sessionId, cwd: process.cwd(), windowId: wid });
        if (takeOver && beforeId != null && beforeId !== sessionId && seat != null) {
          // A stale beacon can carry the taker's own window and pid (a shared
          // cwd where the new process's first tick still resolved the previous
          // session, or a window map that outlived it). Such a row would name the
          // live taker and let it "retire" its own window; the displaced window
          // must be one this seat does not hold.
          const ownWindow = wid != null && seat.windowId === Number(wid);
          if (ownWindow) process.stderr.write(`agent-send: no handover recorded: the beacon of ${beforeId} names this seat's window ${wid}, not the displaced one\n`);
          else recordHandover(db, { role: claimRoleName, displacedSession: beforeId, displacedWindow: seat.windowId, displacedPid: seat.pid, takerSession: sessionId });
        } else if (takeOver && beforeId != null && beforeId !== sessionId && seat == null) {
          process.stderr.write(`agent-send: no handover recorded: no window of ${beforeId} is known to hold it, so none will be retired\n`);
        }
        // A seat displaced while it was live is told, so it stops believing it still
        // holds the role; a reseat retires its window, a hand-run take-over has no
        // other notice. Only a holder this process read as live, and only when it is
        // still the row the transaction read, is told: a dead holder reads nothing.
        const displacedLive = live != null && live.session_id === beforeId ? live : null;
        return { prev: beforeId, reopened: held.reopened ?? null, displacedLive };
      });
    });
    let outcome;
    try {
      outcome = runClaim();
    } catch (e) {
      // A session that sent its LOKA-DONE marker has finished: the marker
      // released its roles and it cannot take one back (lib/seat-roles.mjs
      // closeSeat). Refuse like any other claim the store would not make.
      if (e?.code === SEAT_CLOSED) die(`--claim-role refused: ${e.message}`, 11);
      // The claim (with its handover row) is one write transaction, so a store another
      // process holds past the busy timeout fails it whole: nothing was claimed, and trying
      // again is safe.
      if (isStoreBusy(e)) die('--claim-role: the store is busy, nothing was claimed; try again');
      throw e;
    }
    if (outcome.refused) {
      const h = outcome.refused;
      const hw = h.window_id ?? h.beacon?.windowId ?? null;
      die(`role ${claimRoleName} is held by live window ${hw ?? '(unknown)'} (session ${h.session_id}); it was not taken: a take-over displaces a dead seat, never a live one. Close that window, or pass --expect-holder ${h.session_id} to replace it deliberately`, 11);
    }
    if (outcome.refusedHold) {
      const { expected, actual } = outcome.refusedHold;
      die(`role ${claimRoleName} was not taken over: ${expected} was expected to hold it, but the store names ${actual ?? 'nobody'} now; nothing changed`, 11);
    }
    if (outcome.refusedMoved) {
      const { seen: was, actual } = outcome.refusedMoved;
      die(`role ${claimRoleName} was not taken over: the take-over was authorised for ${was ?? 'nobody'}, and the store names ${actual ?? 'nobody'} now; nothing changed`, 11);
    }
    const { prev, reopened, displacedLive } = outcome;
    if (displacedLive) {
      const b = displacedLive.beacon;
      appendMessage({
        to: recipientKey({ cwd: b.cwd, sessionId: b.sessionId }),
        from: recipientKey({ cwd: process.cwd(), sessionId }),
        priority: 'now',
        roleEvent: true,
        text: `role ${claimRoleName} was taken over by window ${wid ?? '(unknown)'} (session ${sessionId}); mail addressed to role:${claimRoleName} no longer reaches you`,
      });
    }
    // A claim made here, outside a prompt tick, refreshes the claimed session's
    // beacon too: without a fresh one, liveRoleHolder reads the claimed role as
    // holderless (and mail to it queues for a "next claimant" who already
    // claimed it) until the session's next self-tick. Presence is advisory, so
    // a failed beacon never unclaims the role.
    //
    // A claim never changes where a session says it lives. The caller is the
    // session only when the session id is its own (`--as` may name another
    // session, e.g. a relay running this for a seat on another machine), so
    // the caller's cwd and window id belong to the session in that case alone:
    //   - a session with a row: the freshest row is refreshed under its own
    //     cwd, branch and (unless the claimer is the session itself) window;
    //   - a session with no row, claimed for itself: a row at the caller's cwd
    //     and window;
    //   - a session with no row, claimed for another: none. The caller cannot
    //     know that session's folder, and a row at the caller's folder would
    //     move it out of its home; its own first tick writes the true one.
    try {
      const self = sessionId === senderSessionIdFromEnv();
      const win = self && wid != null && wid !== '' ? Number(wid) : null;
      const windowId = Number.isFinite(win) ? win : null;
      const rows = readPresenceBeacons({ includeStale: true })
        .filter((b) => b.sessionId === sessionId && b.state !== 'dead')
        .sort((a, b) => String(b.lastTick).localeCompare(String(a.lastTick)));
      if (rows.length > 0) {
        recordPresence({ cwd: rows[0].cwd, branch: rows[0].branch ?? null, sessionId, mailbox: true, windowId });
      } else if (self) {
        recordPresence({ cwd: process.cwd(), sessionId, mailbox: true, windowId });
      } else {
        process.stderr.write(`agent-send: no presence row for ${sessionId}; the role reads as held once that session's own tick records one\n`);
      }
    } catch {
      // Best-effort — the claim itself already landed.
    }
    if (reopened) process.stderr.write(`agent-send: ${describeReopen(sessionId, reopened)}\n`);
    process.stderr.write(`agent-send: ${sessionId} now holds role ${claimRoleName} in ${defaultStorePath()}${prev && prev !== sessionId ? ` (took over from ${prev}${displacedLive ? ', who was notified' : ''})` : ''}\n`);
    warnNoLiveSeats();
    process.exit(0);
  }
  // Status: ask later what became of a row. The exit code is the verdict, the
  // same codes --cancel uses (0 delivered, 3 pending, 13 withdrawn, 14 no row).
  if (statusQuery) {
    staleQueueNotice();
    let found;
    try {
      found = followRow({ id: rowId });
    } catch (e) {
      die(`could not read the store ${mailboxPath('x')}: ${String(e?.message ?? e).split('\n')[0]}`);
    }
    // The row may have been withdrawn and replaced: say which row answers.
    const via = found.id !== rowId ? `; ${rowId} was withdrawn and replaced by ${found.id}` : '';
    if (found.state === 'queued') {
      process.stdout.write(`pending (since ${found.ts}, ${found.key}${via})\n`);
      return exitAfterStdout(3);
    }
    if (found.state === 'delivered' && found.deliveredAs === 'typedUnproven') {
      process.stdout.write(`typed, delivery unproven (at ${found.ackTs}${via}); do not resend, look at the window\n`);
      return exitAfterStdout(10);
    }
    // The server took the prompt but the read-back did not find its item:
    // it may well be there, so this is the same do-not-resend verdict as a
    // typed send, pointed at the session instead of the window.
    if (found.state === 'delivered' && found.deliveredAs === 'apiUnproven') {
      process.stdout.write(`sent to the OpenCode server, delivery unproven (at ${found.ackTs}${via}); do not resend, look at the session\n`);
      return exitAfterStdout(10);
    }
    if (found.state === 'delivered') {
      process.stdout.write(`delivered (at ${found.ackTs}, ${found.deliveredAs}${via})\n`);
      return exitAfterStdout(0);
    }
    if (found.state === 'withdrawn') {
      process.stdout.write(`withdrawn (at ${found.withdrawTs}${via})\n`);
      return exitAfterStdout(13);
    }
    const where = mailboxPath('x');
    die(`no row ${rowId} in ${where.endsWith('x.jsonl') ? path.dirname(where) : where}`, 14);
  }
  // Every other invocation is a send, a cancel or a claim: the sender hears there about its own rows that have
  // waited, so a seat that reads busy although it stands at its prompt does not hold a message silently.
  staleQueueNotice();
  // Cancel: withdraw one queued row so a later drain cannot deliver it.
  if (cancel) {
    if (rowId == null) die('--cancel needs --id <row-id> (--to is optional)');
    if (text != null || file != null || mode != null) die('--cancel takes only --id and optionally --to');
    // A row the sender withdrew and replaced is cancelled through its live
    // replacement: the id a pointer names is the original's.
    let target = rowId;
    let res;
    try {
      target = followRow({ id: rowId }).id;
      res = cancelQueued({ key: to, id: target });
    } catch (e) {
      die(`could not read the store ${mailboxPath('x')}: ${String(e?.message ?? e).split('\n')[0]}`);
    }
    if (res.withdrawn) {
      process.stderr.write(`agent-send: withdrew ${target} (recipient ${res.key})${target !== rowId ? ` — ${rowId}, the id you passed, had been replaced by it` : ''}${res.keyCorrected ? ` — --to named ${to}, the row's own recipient was used` : ''}\n`);
      process.exit(0);
    }
    if (res.state === 'delivered') die(`not withdrawn: ${rowId} was already delivered at ${res.ackTs} as ${res.deliveredAs}`, 13);
    if (res.state === 'withdrawn') die(`not withdrawn: ${rowId} was already withdrawn at ${res.withdrawTs}`, 13);
    die(`not withdrawn: no row ${rowId}`, 14);
  }
  if (text != null && file != null) die('pass one of --text or --file, not both');
  // The first mailbox row of a --file send takes this id, so the pointer can
  // name the message and the durable copy is filed under it (see takeRowId).
  // The copy itself is written only when something is about to be sent, so a
  // refused send leaves none.
  let pendingRowId = null;
  let copyBytes = null;
  // The file's own text when it is short enough to travel in the body of a
  // server prompt (see deliverThroughServer); null otherwise.
  let inlineNote = null;
  if (file != null) {
    // A relative path means the caller's cwd, not the recipient's: resolve it here.
    const source = path.resolve(file);
    try {
      fs.accessSync(source, fs.constants.R_OK);
      if (!fs.statSync(source).isFile()) throw new Error('not a file');
      copyBytes = fs.readFileSync(source);
    } catch {
      die(`no such file: ${source}`);
    }
    // The pointer must outlive the sender's scratch dir (a reboot clears it), so
    // the recipient is pointed at a copy in the switchboard notes dir.
    pendingRowId = randomUUID();
    file = path.join(notesDir(), `${pendingRowId}.md`);
    text = `${fileNote(file)} Message id: ${pendingRowId}. Source: ${source}.`;
    // Text only: a NUL byte, or bytes that do not survive a UTF-8 round trip
    // (a latin-1 file would reach the seat with replacement characters), keep the pointer.
    const asText = copyBytes.length <= INLINE_NOTE_MAX_BYTES && !copyBytes.includes(0) ? copyBytes.toString('utf8') : null;
    if (asText != null && Buffer.from(asText, 'utf8').equals(copyBytes)) {
      inlineNote = `Note from ${senderLabel()}, sent as a file; its text follows. Use absolute paths and 'git -C <dir> ...'; do NOT rely on 'cd'.\n\n` +
        `${asText.replace(/\s+$/, '')}\n\n` +
        `(The same note is on disk at ${file}. Message id: ${pendingRowId}. Source: ${source}.)`;
    }
  }
  const ensureCopy = () => {
    if (copyBytes == null) return;
    writeNote(copyBytes, path.basename(file, '.md'));
    copyBytes = null;
  };
  const takeRowId = () => {
    ensureCopy();
    const id = pendingRowId ?? undefined;
    pendingRowId = null;
    return id;
  };
  if (text == null || text === '') die('pass --text LINE or --file PATH');
  if (deadline != null && !/^\d+$/.test(deadline)) die('--deadline must be a number of seconds');
  const priority = digest ? 'digest' : (mode ?? 'now');
  // --no-wait only leaves a mailbox row; --now, --stop and --idle-when promise an
  // interrupt or a parked proof it would silently drop.
  if (noWait && deadline != null) die('--no-wait returns at once and has no wait to bound: drop --deadline, or drop --no-wait', 2);
  if (noWait && ['now', 'stop', 'idle'].includes(mode)) die('--no-wait only writes a mailbox row and cannot interrupt: use it bare or with --queue, not with --now, --stop or --idle-when', 2);
  // --digest likewise only leaves a mailbox row, held for the turn-end drain;
  // combined with an interrupt mode it would promise the opposite of the hold.
  if (digest && mode != null) die('--digest holds the row for the recipient turn end and never interrupts: drop --digest, or drop the --now/--stop/--queue/--idle-when mode', 2);
  if (digest && deadline != null) die('--digest returns as soon as the row is parked (exit 3) and has no wait to bound: drop --deadline, or drop --digest', 2);
  // Default ack wait: 120 s for a recipient that can ack while idle (a
  // consumer with an idle poll acks within seconds; a busy consumer acks at its next
  // tool boundary). A Claude Code consumer drains its mailbox on PostToolUse
  // (mid-turn), UserPromptSubmit and Stop, so an idle Claude Code recipient
  // can NEVER ack between turns: waiting the full 120 s before the kitty fallback is pure latency (measured
  // 2026-09-15, the send blocked the whole default
  // before falling back to a kitty-send that then could not submit either).
  // The wait therefore follows the recipient's runtime, detected AFTER
  // resolveRecipient (below): a Claude Code recipient that is idle falls back
  // at once (AGENT_SEND_IDLE_WAIT_S, default 5 s, so one late-arriving
  // ack still lands), a busy one waits AGENT_SEND_BUSY_WAIT_S inside AGENT_SEND_BUDGET_S, and an explicit --deadline
  // always wins. --queue stays unbounded unless --deadline caps it, but its
  // wait ends early once the recipient window shows idle (waitQueued below).
  const defaultWaitMs = priority === 'queue' ? null : 120_000;
  let deadlineMs = deadline != null ? Number(deadline) * 1000 : defaultWaitMs;

  pruneStale({});

  // Who is sending: a window id or title must never resolve back to this key
  // (2026-09-11: --to <window> queued into the sender's own mailbox). A
  // mailbox key stays an explicit address and may name the sender itself.
  // A window with no mailbox consumer at all (a plain shell, a
  // window only the sender's cwd matched) is NOT an error here the way an
  // ambiguous window is: it falls back to kitty-send for that window, the
  // pre-mailbox path supervisors steer tabs with. The MCP cannot type
  // into a window, so send_message keeps those as errors.
  const senderSessionId = senderSessionIdFromEnv();
  // Busy follows kitty-send.sh's target_busy for the session record and the
  // title spinner (lib/typing-proof.mjs windowIsBusy), not its tab-state or
  // --idle-when screen signals: Claude Code's session record first, the title spinner only
  // when there is no record. A renamed Claude Code seat shows no spinner while
  // it works, so the title alone would let --now type mid-turn.
  // Idle = the window exists and is not busy. Unreadable kitty or an unknown
  // window is "not idle": callers then keep the cautious (busy) behaviour.
  // `rec` is a record the caller already read (one read serves a whole poll pass).
  // Both reads are fresh: their answer decides whether text is typed, and a
  // cached record up to the TTL old can show idle a seat that just started a turn.
  const windowRecord = (winId) => flattenWindows(kittyLs({ match: `id:${winId}`, fresh: true })).find((w) => w.id === Number(winId)) ?? null;
  const windowIsIdle = (winId, rec = windowRecord(winId)) => rec != null && !recordIsBusy(rec);
  // The opposite is NOT "not idle": busy means the window was read and it is
  // busy. An unreadable window is neither, and a caller that must never type
  // only acts on a positive busy reading. A target that is not a window id is a
  // title substring, as kitty-send resolves it: any matching window that is busy
  // counts.
  const windowIsBusy = (target) => {
    const numeric = /^\d+$/.test(String(target));
    const wins = flattenWindows(kittyLs(numeric ? { match: `id:${target}`, fresh: true } : { fresh: true }));
    const hit = numeric
      ? wins.filter((w) => w.id === Number(target))
      : wins.filter((w) => (w.title ?? '').toLowerCase().includes(String(target).toLowerCase()));
    return hit.some(recordIsBusy);
  };
  // --stop is an alias of --now for a busy seat: nothing is interrupted, the row
  // is queued. The words ride inside the one verdict line (never a second line).
  const stopNote = mode === 'stop' ? '--stop on a busy seat queues like --now; nothing is interrupted' : '';
  // A command that ends or wipes the conversation, for a window idle only
  // because background work runs: refused before a row is written, so none
  // waits to fire later. kitty-send refuses again before it types (a title
  // target, or a seat that changed since this read). A note is never a command.
  const refuseEnding = (winId) => {
    if (file != null || text.includes('\n') || !/^\d+$/.test(String(winId ?? ''))) return;
    const v = endingVerdict(winId, text);
    if (v.kind !== ENDING_BACKGROUND) return;
    process.stderr.write(`agent-send: not sent to ${to}: the command ends or wipes the conversation and ${v.reason}; nothing was sent and nothing is queued; send it once that work has finished (exit ${KITTY_ENDING_REFUSED})\n`);
    process.exit(KITTY_ENDING_REFUSED);
  };
  // One kitty-send run; returns its exit status (null when a signal killed it).
  // requeue: the caller re-queues the row when kitty-send sent nothing, so this
  // function prints no verdict of its own for those codes (one line, not two).
  // It also runs kitty-send synchronously: --queue starts a detached waiter and
  // returns 0, hiding the real status from the re-queue guard.
  const runKittySend = (why, target, sendText, noteId = null, { requeue = false, timeoutS = null, holdQueue = false, midTurnHeld = false } = {}) => {
    trace(`agent-send: ${why}, falling back to kitty-send\n`);
    const args = ['--to', String(target)];
    if (file != null) {
      ensureCopy();
      args.push('--file', file);
    } else if (sendText.includes('\n')) {
      const note = writeNote(sendText, noteId);
      trace(`agent-send: multi-line text written to ${note} for kitty-send --file\n`);
      args.push('--file', note);
    } else args.push('--text', sendText);
    if (priority === 'idle') args.push('--idle-when', idleWhen);
    if (priority === 'queue' || holdQueue) {
      // The withdraw path runs under --queue when --deadline ran out or the
      // recipient window showed idle with the row undrained. kitty-send runs the
      // typing proof (lib/typing-proof.mjs) immediately before its first
      // keystroke in every --wait-idle run, so a window that went busy, grew a
      // draft or opened a dialog since the early verdict gets nothing typed
      // (exit 5 or 11, and the row goes back in the mailbox).
      if (requeue && !holdQueue) args.push('--wait-idle', deadline != null ? String(deadline) : String(TYPE_AFTER_PROOF_WAIT_S));
      else args.push('--queue');
    }
    // Only --now or --stop forwards kitty-send --now (--stop becoming --now), and
    // never on a hold: a busy window is never typed into (--now into a mid-turn seat
    // lands in its steering queue and DISCARDS the tool result in flight). A bare send
    // never forwards --now either: without it a mid-turn target is kitty-send's exit 7
    // (nothing sent), and a truly idle target is typed into as before.
    // --deadline goes along only without --now: kitty-send refuses the pair
    // (exit 1, "mutually exclusive"), and here --deadline bounded agent-send's
    // own ack wait, not a kitty-send idle wait.
    if (!holdQueue && (mode === 'now' || mode === 'stop')) args.push('--now');
    else if (deadline != null && !holdQueue && !(requeue && priority === 'queue')) args.push('--deadline', deadline);
    // The hold prints its own one verdict line; kitty-send's notes would add two more.
    if (holdQueue) args.push('--quiet');
    if (timeoutS != null) args.push('--timeout', String(timeoutS));
    // A foreground run that the caller re-queues on "sent nothing" has its
    // stderr held: the caller's one verdict line replaces it. Any other result
    // forwards it, so a real error stays visible. A --queue run starts a detached
    // waiter that could keep a pipe open, so it keeps the inherited stderr.
    const holdErr = !verbose && !args.includes('--queue');
    const r = spawnSync(kittySend(), args, { stdio: ['inherit', 'inherit', holdErr ? 'pipe' : 'inherit'] });
    // Exit 1, 11, 17 and 19 carry kitty-send's own reason (no window, composer not
    // clear, a Copilot seat whose Copilot is gone, an OpenCode window with no
    // proven session), which the generic re-queue line cannot know: always pass it on.
    // On 0, 3, 8 and 10 agent-send prints its own single verdict line (below), so
    // kitty-send's chatter is trace; a failure it cannot explain still shows.
    if (holdErr && r.stderr?.length && ![0, 3, 8, 10, KITTY_TYPED_UNSUBMITTED].includes(r.status) && !(requeue && KITTY_SENT_NOTHING.has(r.status) && r.status !== 1 && r.status !== 11 && r.status !== 17 && r.status !== KITTY_OPENCODE_UNPROVEN) && !(r.status === 7 && midTurnHeld)) process.stderr.write(r.stderr);
    // Refused, not "try later": no caller may put it back or hand it to a waiter.
    if (r.status === KITTY_ENDING_REFUSED) {
      process.stderr.write(`agent-send: kitty-send exit ${r.status} for ${args[1]}: nothing was sent and nothing is queued: the command ends or wipes the conversation and background work runs; send it once that work has finished\n`);
      process.exit(KITTY_ENDING_REFUSED);
    }
    // The typed copy is a delivery the store must see (a --queue waiter only
    // started is not one). Best-effort: a failed record never fails the send.
    if (typedKey != null && ([0, 3, 8, 10, KITTY_TYPED_UNSUBMITTED].includes(r.status) || (r.status == null && r.signal != null)) && !args.includes('--queue')) {
      try {
        recordTypedDelivery({ to: typedKey, from: recipientKey({ cwd: process.cwd(), sessionId: senderSessionId }), priority, text, topic, id: takeRowId(), replaces: noteId ?? undefined, unproven: r.status === 3 || r.status == null });
      } catch {
        // see above
      }
    }
    // kitty-send exit 10: typed but not proven submitted — reached the
    // window, but no session row proves the target submitted it. Passes
    // through (NOT re-queued: the composer may already hold it).
    if (r.status === 10) {
      process.stderr.write(`agent-send: kitty-send exit 10 for ${args[1]}: typed, not proven submitted (reached the window, no session row proves submission); look at the window before resending, never resend blind\n`);
    }
    if (r.status === KITTY_TYPED_UNSUBMITTED) {
      process.stderr.write(`agent-send: kitty-send exit 16 for ${args[1]}: the slash command is typed but still sits unsubmitted in the composer after the extra Enters; typed, not proven submitted: look at the window before resending, never resend blind\n`);
    }
    // kitty-send exit 8: sent under --now while mid-turn and still mid-turn at
    // the deadline — pending in the target's steering queue until the tool
    // boundary, not lost. The ack row (mailbox path) or the session row (kitty
    // path) is the ground truth; never resend blind.
    if (r.status === 8) {
      process.stderr.write(`agent-send: kitty-send exit 8 for ${args[1]}: pending in the steering queue until the tool boundary, not lost; do not resend\n`);
    }
    // kitty-send exit 3: typed, delivery not proven. Same rule as 10: never
    // resend blind.
    if (r.status === 3 && !args.includes('--queue')) {
      process.stderr.write(`agent-send: kitty-send exit 3 for ${args[1]}: typed, delivery not proven; look at the window before resending (exit 3: pending, do not resend)\n`);
    }
    // A fallback that sent NOTHING must say so with the reason and where the
    // verdict lives: without this an exit 9 reads like delivery.
    if (holdQueue && r.status === 6) {
      // An earlier message is still held for this window, so this one was not
      // added; the earlier hold is pending, and a resend would hit 6 again.
      const qlog = kittyQueueLog(target);
      process.stderr.write(`agent-send: kitty-send exit 6 for ${args[1]}: an earlier message is already held for that window, so this one was not added; the earlier one is still pending, wait for it${qlog ? ` (kitty queue log: ${qlog})` : ''}\n`);
    } else if (r.status === 7 && midTurnHeld) {
      // The caller hands this to kitty-send --queue and prints the one pending line.
    } else if (KITTY_SENT_NOTHING.has(r.status) && !requeue) {
      const qlog = kittyQueueLog(target);
      process.stderr.write(
        `agent-send: kitty-send exit ${r.status} for ${args[1]}: nothing was sent (${KITTY_NOTHING_REASON[r.status] ?? 'see kitty-send.sh'}) and nothing is queued: this is a failure, the message did not go; check the tab, then send again` +
        `${qlog ? `; kitty queue log: ${qlog}` : ''}\n`,
      );
    } else if (r.status === 0 && !args.includes('--queue')) {
      process.stderr.write(`agent-send: delivered to ${args[1]} by kitty-send (exit 0)\n`);
    } else if (r.status === 0 && args.includes('--queue') && !holdQueue && kittyQueueLog(target)) {
      // Queued, not delivered: the verdict arrives later and asynchronously,
      process.stderr.write(`agent-send: kitty-send queued for ${args[1]}; delivery is pending — confirm it in ${kittyQueueLog(target)} (a later exit 9 there means nothing was sent); exit 3: pending, do not resend\n`);
    }
    return r.status;
  };
  let recipient;
  // The session behind a lookup that threw (an idle seat), for the hint's name.
  let thrownSession = null;
  let typedKey = null;
  // A same-topic message already delivered to this recipient: send nothing.
  const dupCheck = (key) => {
    typedKey = key;
    if (topic == null || forceTopic || key == null) return;
    const hit = findRecentTopicDelivery({ key, topic, windowMs: topicWindow * 60_000 });
    if (!hit) return;
    process.stderr.write(`agent-send: already delivered: topic ${topic} at ${hit.ts} from ${hit.from}; nothing was sent this time (exit 15); add --force-topic or a zero --topic-window to send anyway\n`);
    process.exit(15);
  };
  // A role is not a kitty target: fall back to the window its holder's
  // beacon recorded, and fail loudly when it recorded none.
  //
  // A --queue send types into the window, so it gets the same proof as the
  // mailbox path (typingVerdict, one function): without proof nothing is typed.
  // With a mailbox key (`queueKey`, an idle seat or a role holder whose beacon
  // has no consumer flag) the text is queued there for the seat's own drain and
  // the exit is 3: for a --queue send always, for a role holder's row also when
  // kitty-send sends nothing (`requeueOnNothing`, #77). Without a key nothing is
  // queued and the exit is 1, so the sender knows the message did not go.
  const kittyFallback = (why, queueKey = null, { requeueOnNothing = false } = {}) => {
    const t = recipient?.role != null ? recipient.beaconWindowId : to;
    refuseEnding(t);
    // --no-wait and --digest only write a mailbox row: never type, never wait
    // on a proof (--digest additionally never posts to an OpenCode server;
    // see deliverThroughServer).
    if (noWait || digest) {
      const parkFlag = digest ? '--digest' : '--no-wait';
      if (queueKey == null) die(`${why}; ${parkFlag} only queues, there is no mailbox to queue in, so nothing was sent and nothing is queued`);
      const nrow = appendMessage({ to: queueKey, from: recipientKey({ cwd: process.cwd(), sessionId: senderSessionId }), priority, text, topic, id: takeRowId() });
      verdict(
        `agent-send: queued for ${to} (${why}), delivered ${digest ? 'at its turn end' : 'at its next prompt'} (id ${nrow.id}; exit 3: pending, do not resend; --cancel --id ${nrow.id} withdraws)\n`,
        `agent-send: ${why}; ${parkFlag}: queued ${nrow.id} for ${queueKey} in ${mailboxPath(queueKey)}, nothing typed (exit 3: not delivered yet, do not resend; withdraw with --cancel --id ${nrow.id})\n`,
      );
      process.exit(3);
    }
    // Park the row in the seat's own mailbox (exit 3), or say the message did not go.
    const requeueForSeat = (reason, kittyStatus = null, detail = null, proofWhy = null, when = 'at its next prompt') => {
      if (queueKey == null) return false;
      const from = recipientKey({ cwd: process.cwd(), sessionId: senderSessionId });
      const qrow = appendMessage({ to: queueKey, from, priority, text, topic, id: takeRowId() });
      verdict(
        `agent-send: queued for ${to}${detail ? ` (${detail})` : ''}, ${whenDelivered(kittyStatus, when, proofWhy)} (id ${qrow.id}; exit 3: pending, do not resend; --cancel --id ${qrow.id} withdraws)\n`,
        `agent-send: ${reason}; queued ${qrow.id} for ${queueKey} in ${mailboxPath(queueKey)}; the seat receives it ${when} (exit 3: not delivered yet, do not resend; withdraw with --cancel --id ${qrow.id})\n`,
      );
      if (rcDown(kittyStatus)) peerChannelHint({ sessionId: recipient?.sessionId ?? thrownSession, queuedId: qrow.id });
      process.exit(3);
    };
    const noQueueDie = (reason) => die(`${reason} and nothing is queued: this is a failure, the message did not go; send again when the seat is idle with an empty composer`);
    // No window to type into is not a lost message when the seat's mailbox key
    // is known: park it there and report it pending. Without a key there is
    // nowhere to put it, so say so.
    if (t == null) {
      const noWindow = `${why}, and ${recipient?.role != null ? `role ${recipient.role}` : to} has no kitty window to fall back to`;
      requeueForSeat(noWindow);
      die(noWindow);
    }
    // A typed fallback never lands on a busy seat: typing mid-turn discards the
    // tool result in flight. The busy marker is read from the window now, and a
    // busy seat gets the row in its mailbox, where its tool-boundary drain
    // picks it up (exit 3), whatever the send mode (--now and --stop included).
    // With no mailbox the row is held by kitty-send --queue (below), which types
    // only once the seat is idle.
    // --idle-when is the caller's own parked proof (a seat that spins while it
    // waits for input) and outranks every busy signal, as in kitty-send.sh.
    if ((queueKey != null || priority !== 'queue') && priority !== 'idle' && windowIsBusy(t)) {
      const busyDetail = `recipient busy, not typed${stopNote ? `; ${stopNote}` : ''}`;
      if (queueKey != null) requeueForSeat(`recipient window ${t} is busy, not typed${stopNote ? `; ${stopNote}` : ''}`, null, busyDetail, null, 'at its next tool call or when its turn ends');
      // No mailbox to park the row in: hand it to kitty-send --queue, which types
      // it at the seat's next idle point. Never exit 1, never --now: one line,
      // pending, do not resend.
      const hst = runKittySend(`recipient window ${t} is busy`, t, text, null, { holdQueue: true });
      if (hst === 0) {
        const hlog = kittyQueueLog(t);
        process.stderr.write(`agent-send: ${to} is busy; kitty-send --queue holds the message and types it at the seat's next idle point (exit 3: pending, do not resend${hlog ? `; verdict in ${hlog}` : ''})${stopNote ? `; ${stopNote}` : ''}\n`);
        process.exit(3);
      }
      if (rcDown(hst)) peerChannelHint({ sessionId: recipient?.sessionId ?? thrownSession, queuedId: null });
      process.exit(exitOfKittySend(hst));
    }
    if (priority === 'queue') {
      const v = /^\d+$/.test(String(t)) ? proofVerdict(t, { mode: 'idle', text }) : { kind: REFUSED, reason: 'the target is not a window id, so its screen cannot be proven' };
      if (v.kind !== PROVEN) {
        // A seat that is busy (a turn in progress, a record that is not idle) or
        // a tab that is not Claude Code is the detached waiter's to wait out when
        // there is no mailbox to park the row in: kitty-send --queue re-proves at
        // typing time and delivers once the seat is idle (what --queue has always
        // promised: safe to send whether the seat is idle or busy). Everything
        // else (a dialog, a draft, a slash text, a gone window) is refused.
        const waitable = v.kind === REFUSED && /^title shows a turn|^session record status|^not a Claude Code tab/.test(v.reason ?? '');
        (queueKey != null ? trace : (m) => process.stderr.write(m))(`agent-send: ${why}; not typed into ${t}: ${v.reason}\n`);
        if (queueKey != null) requeueForSeat('not typed', null, `not typed: ${v.reason}`, v.reason);
        if (!waitable) noQueueDie(`nothing was sent to ${t}`);
        const wst = runKittySend(why, t, text);
        if (wst === 0) process.exit(3);
        if (rcDown(wst)) peerChannelHint({ sessionId: recipient?.sessionId ?? thrownSession, queuedId: null });
        process.exit(exitOfKittySend(wst));
      }
    }
    // A --queue send runs kitty-send in the FOREGROUND under a short --wait-idle
    // (the proof just passed, so the seat is idle now): its verdict is the
    // sender's. A detached --queue waiter would answer exit 3 "do not resend"
    // and then, if its own late proof refused, lose the message with nobody told.
    const st = runKittySend(why, t, text, null, { requeue: (queueKey != null && (priority === 'queue' || requeueOnNothing)) || priority === 'queue', midTurnHeld: mode == null });
    // A role holder's failed typing attempt loses nothing: its mailbox key is
    // known, so the row parks there and the sender sees exit 3 (#77). Other
    // sends keep kitty-send's verdict. The mid-turn case below has its own line.
    const parksOnNothing = queueKey != null && (priority === 'queue' || requeueOnNothing);
    if (KITTY_SENT_NOTHING.has(st) && !(st === 7 && mode == null)) {
      const reason = KITTY_NOTHING_REASON[st] ?? 'see kitty-send.sh';
      if (parksOnNothing) requeueForSeat(`kitty-send exit ${st} sent nothing (${reason})`, st, `not typed: ${reason}`);
      // requeue was true, so kitty-send's own line was held: print the verdict.
      if (priority === 'queue') {
        process.stderr.write(`agent-send: kitty-send exit ${st} for ${t}: nothing was sent (${reason}) and nothing is queued: this is a failure, the message did not go; send again when the seat is idle with an empty composer\n`);
        if (rcDown(st)) peerChannelHint({ sessionId: recipient?.sessionId ?? thrownSession, queuedId: null });
        process.exit(exitOfKittySend(st));
      }
    }
    // A bare send that kitty-send found mid-turn (exit 7, nothing sent) must not
    // be dropped and must not go with --now (the in-flight tool result would be
    // discarded): hand it to kitty-send --queue, which types it at the seat's
    // next idle point, and report it pending (exit 3).
    if (st === 7 && mode == null) {
      // A seat with a mailbox gets a withdrawable row for its own drain instead of a detached waiter.
      if (queueKey != null) requeueForSeat('kitty-send found the seat mid-turn, nothing typed', 7, 'seat mid-turn, not typed', null, 'at its next tool call or when its turn ends');
      const qst = runKittySend(`${why}; target mid-turn`, t, text, null, { holdQueue: true });
      if (qst === 0) {
        process.stderr.write(`agent-send: ${to} is mid-turn; the message is held by kitty-send --queue and typed at the seat's next idle point: pending, do not resend (exit 3${kittyQueueLog(t) ? `; verdict in ${kittyQueueLog(t)}` : ''})\n`);
        process.exit(3);
      }
      if (rcDown(qst)) peerChannelHint({ sessionId: recipient?.sessionId ?? thrownSession, queuedId: null });
      process.exit(exitOfKittySend(qst));
    }
    if (rcDown(st)) peerChannelHint({ sessionId: recipient?.sessionId ?? thrownSession, queuedId: null });
    process.exit(exitOfKittySend(st));
  };
  try {
    recipient = resolveRecipient(to, { senderSessionId, senderCwd: process.cwd(), senderWindowId: senderWindowId() });
  } catch (e) {
    // Never just "no consumer": a stale beacon (parked past the presence
    // window) and no beacon at all need different next steps.
    dupCheck(e?.key ?? null);
    thrownSession = e?.sessionId ?? null;
    // kitty could not be asked at all: nothing can be looked up or typed, and no
    // row can be queued (the window has no mailbox key yet).
    if (e?.code === 'kitty-unreachable') {
      process.stderr.write(`agent-send: ${e.message}; nothing was sent and nothing is queued\n`);
      const winBeacon = /^\d+$/.test(String(to)) ? readPresenceBeacons({}).find((b) => Number(b.windowId) === Number(to)) : null;
      peerChannelHint({ sessionId: winBeacon?.sessionId ?? null, queuedId: null });
      process.exit(1);
    }
    // A poller with no composer has nothing to type into, live or not: queue.
    if (e?.code === 'mailbox-stale' && e.mailboxOnly === true && e.key != null) {
      const from = recipientKey({ cwd: process.cwd(), sessionId: senderSessionId });
      const qrow = appendMessage({ to: e.key, from, priority, text, topic });
      verdict(
        `agent-send: queued for ${to} (mailbox-only seat, nothing to type into), delivered at its next poll (id ${qrow.id}; exit 3: pending, do not resend; --cancel --id ${qrow.id} withdraws)\n`,
        `agent-send: ${e.message}; mailbox-only seat: queued ${qrow.id} for ${e.key} in ${mailboxPath(e.key)}, nothing typed (exit 3: not delivered yet, do not resend; withdraw with --cancel --id ${qrow.id})\n`,
      );
      process.exit(3);
    }
    if (e?.code === 'mailbox-stale') kittyFallback(`stale mailbox beacon for ${to} (${e.message})`);
    if (e?.code === 'mailbox-self' || e?.code === 'mailbox-no-beacon') kittyFallback(`no mailbox consumer at ${to}`);
    die(e.message);
  }

  // Mail for a role nobody holds waits for the next claimant, and the sender
  // sees only exit 3, so nobody learns the mail has no reader. When
  // AGENT_SEND_NOTICE_ROLE names a role, leave it one short notice per
  // unread role (a topic collapses repeats). Best-effort, and never for the
  // notice role itself, so two unheld roles cannot notify each other forever.
  // Topic slugs hold 64 characters; a long role name is shortened with a hash of
  // the whole name, so two roles sharing a long prefix keep separate notices.
  const roleUnreadTopic = (role) => {
    const t = `role-unread-${role}`;
    return t.length <= 64 ? t : `${t.slice(0, 51)}-${createHash('sha256').update(role).digest('hex').slice(0, 12)}`;
  };
  const noticeUnreadRole = (role, rowId, qfrom) => {
    const noticeRole = (process.env.AGENT_SEND_NOTICE_ROLE ?? '').trim();
    if (noticeRole === '' || noticeRole === role) return;
    try {
      validateRoleName(noticeRole);
      const target = resolveRecipient(`role:${noticeRole}`, { senderSessionId, senderCwd: process.cwd(), senderWindowId: senderWindowId() });
      // A notice the role already read stays read for the window: the unread
      // mail it points at is still there, and a second notice adds nothing.
      const windowMin = Number(process.env.AGENT_SEND_NOTICE_WINDOW_MIN ?? 60);
      const seen = findRecentTopicDelivery({ key: target.key, topic: roleUnreadTopic(role), windowMs: (Number.isFinite(windowMin) ? windowMin : 60) * 60_000 });
      if (seen) {
        trace(`agent-send: role ${noticeRole} already read a notice about role ${role} at ${seen.ts}; not raising another\n`);
        return;
      }
      appendMessage({
        to: target.key,
        // The switchboard's notice, not the sender's: the sender is in the text.
        from: 'switchboard',
        priority: 'now',
        text: `Mail for role ${role} has no reader: no live session holds it, and row ${rowId} (from ${qfrom}) waits for the next claimant.`,
        topic: roleUnreadTopic(role),
      });
      trace(`agent-send: told role ${noticeRole} that role ${role} has no reader\n`);
    } catch (e) {
      process.stderr.write(`agent-send: could not notify role ${noticeRole} that role ${role} has no reader: ${e.message}\n`);
    }
  };

  // Nobody holds the role and the caller said it needs a reader: refuse before anything is written.
  // Before dupCheck and the notice too, so exit 24 leaves the store exactly as it was.
  if (requireHolder && recipient.queuedForRole) {
    process.stderr.write(`agent-send: no live holder for role ${recipient.role}${recipient.holderSessionId ? ` (last holder ${recipient.holderSessionId} is gone)` : ''}; nothing was sent and nothing is queued (exit 24: not delivered, --require-holder)\n`);
    process.exit(24);
  }
  dupCheck(recipient.key);
  if (recipient.queuedForRole) {
    const qfrom = recipientKey({ cwd: process.cwd(), sessionId: senderSessionId });
    const qrow = appendMessage({ to: recipient.key, from: qfrom, priority, text, topic, id: takeRowId() });
    process.stderr.write(`agent-send: queued for role ${recipient.role}; no live holder${recipient.holderSessionId ? ` (last holder ${recipient.holderSessionId} is gone)` : ''}. Row ${qrow.id} in ${mailboxPath(recipient.key)}; the next session that claims the role receives it (exit 3: not delivered yet, do not resend; withdraw with --cancel --id ${qrow.id})\n`);
    noticeUnreadRole(recipient.role, qrow.id, qfrom);
    if (rcDown()) peerChannelHint({ sessionId: recipient.holderSessionId ?? null, queuedId: qrow.id });
    warnNoLiveSeats();
    process.exit(3);
  }
  // An OpenCode seat is reached through its own server, the way its phone
  // client reaches it, never through kitty: kitty needs the tab to redraw, and
  // under load it does not answer at all while the session keeps running. The
  // server takes the text into the session's inbox (steer: before the agent's
  // next model call, and it starts a run on an idle session; queue: after the
  // current work) and answers with the item it created, which the helper reads
  // back — from that inbox, then the message log it becomes once consumed. The
  // beacon's pid is passed too, so a `--standalone` tab's own server is asked
  // before the shared registry's, which only has the session's record. The
  // mailbox row is written and closed at once, so the recipient's own drain
  // cannot deliver the text a second time.
  //
  // A server that is not there is not an error: this falls through to the
  // mailbox and the kitty fallback exactly as before, and --verbose says which
  // of the two answered and why. --no-wait keeps its promise (one durable row,
  // no call), and --read/--who/--status never come here.
  const deliverThroughServer = () => {
    // --digest rows park in the mailbox: a server steer lands before the next
    // model call, which is exactly the mid-turn interruption the hold exists
    // to avoid. The recipient's turn-end drain releases the row instead.
    if (noWait || digest) return false;
    if (!isOpencodeSessionId(recipient.sessionId)) return false;
    // Always steer. The server's `queue` delivery waits for the end of the
    // current work, and a seat looping inside one turn (the supervisor's merge
    // queue) never ends it: 18 notes sat queued that way on 2026-11-28. A steer
    // is delivered before the agent's next model call, which is at the next
    // tool boundary: it cannot land inside a running tool call (a 40-minute
    // push wait held one for 40 minutes), so a steer the session has not
    // consumed yet is reported as queued, exit 8, not as delivered. `--drain`
    // also folds any backlog the inbox still holds into one combined note, each
    // note with the time it was queued, so a long backlog is one interruption.
    const delivery = 'steer';
    // A short --file travels as the note itself (the copy is written first, so
    // the footer's path exists); a larger file or a NUL byte keeps the pointer.
    if (inlineNote != null) ensureCopy();
    const postText = inlineNote ?? text;
    const budget = opencodeBudgetMs();
    const args = [opencodePrompt(), 'send', '--session', recipient.sessionId, '--delivery', delivery, '--drain', '--timeout', String(budget)];
    if (recipient.cwd) args.push('--directory', recipient.cwd);
    if (recipient.pid != null) args.push('--pid', String(recipient.pid));
    const r = spawnSync(process.execPath, args, { input: postText, encoding: 'utf8', timeout: opencodeSpawnTimeoutMs(budget) });
    // The output is a stream: the entry prints an `accepted` line the moment
    // the server takes the prompt, then its final answer. If this process is
    // killed between them (a slow read-back against a fixed spawn bound), the
    // accepted line is still there, and the text must NOT be delivered again.
    const { final: answer, accepted } = parsePromptStream(r.stdout);
    if (answer == null || answer.phase === 'accepted') {
      if (accepted != null) {
        recordUnproven(accepted.messageId, 'the server took the prompt but the read-back did not answer before the call was stopped');
        return true; // not reached: recordUnproven exits
      }
      trace(`agent-send: ${recipient.sessionId} is an OpenCode session but its server answered nothing usable; falling back to the mailbox\n`);
      return false;
    }
    // A drain that did not resolve means this text was NOT sent: the entry
    // stops before it posts when the backlog cannot be folded, so the row must
    // stay a mailbox row (exit 3, pending) rather than be closed as unproven.
    if (answer.phase === 'drain') {
      trace(`agent-send: the drain for ${recipient.sessionId} did not resolve (${answer.code ?? 'refused'}); this text is queued in the mailbox, not posted\n`);
      return false;
    }
    // The server knows the session and took the prompt: it is delivered, or it
    // is there and could not be read back. Either way the mailbox stays closed.
    if (answer.ok === true && typeof answer.messageId === 'string') {
      const from = recipientKey({ cwd: process.cwd(), sessionId: senderSessionId });
      const row = recordApiDelivery({
        to: recipient.key, from, priority, text: postText, topic, id: takeRowId(), delivery, messageId: answer.messageId,
      });
      // The row is closed either way (the server has the text); only the
      // verdict differs. An item the session has not consumed is still in its
      // inbox: queued, not read.
      if (answer.proof === 'inbox') {
        const since = answer.queuedAt ? `queued ${answer.queuedAt}` : 'queued just now';
        verdict(
          `agent-send: queued in ${to}'s steering inbox, not consumed yet (${since}); the seat takes it before its next model call; not lost, do not resend (message ${answer.messageId}, ${delivery}; id ${row.id}; exit 8)\n`,
          `agent-send: queued for ${to}: POST /api/session/${recipient.sessionId}/prompt with delivery ${delivery} in ${recipient.cwd ?? '(no directory)'}, message ${answer.messageId} was still in the session's inbox at two reads (${since}), so the agent has not read it; a steer lands before the agent's next model call (a busy seat: at its next tool boundary); row ${row.id} in ${mailboxPath(recipient.key)} is closed as api, not lost, do not resend (exit 8)\n`,
        );
        process.exit(8);
      }
      verdict(
        `agent-send: delivered to ${to} through its OpenCode server (message ${answer.messageId}, ${delivery}; id ${row.id}; exit 0)\n`,
        `agent-send: delivered to ${to}: POST /api/session/${recipient.sessionId}/prompt with delivery ${delivery} in ${recipient.cwd ?? '(no directory)'}, message ${answer.messageId} read back from the server; row ${row.id} in ${mailboxPath(recipient.key)} is closed as api (exit 0)\n`,
      );
      process.exit(0);
    }
    if (answer.code === 'unproven') {
      recordUnproven(answer.messageId ?? accepted?.messageId ?? null, answer.why);
      return true; // not reached: recordUnproven exits
    }
    trace(`agent-send: ${recipient.sessionId} was not delivered through its OpenCode server (${answer.code}: ${answer.why}); falling back to the mailbox\n`);
    return false;
  };
  // A prompt the server accepted but could not be proven was delivered. The
  // row is closed anyway: a resend could put the same text in the session
  // twice, which is worse than an unproven line the reader can check.
  const recordUnproven = (messageId, why) => {
    const from = recipientKey({ cwd: process.cwd(), sessionId: senderSessionId });
    const row = recordApiDelivery({
      to: recipient.key, from, priority, text, topic, id: takeRowId(), delivery: 'steer',
      messageId: messageId ?? null, unproven: true,
    });
    process.stderr.write(`agent-send: the OpenCode server took the prompt for ${to} as item ${messageId ?? '(no id)'} but it could not be read back from the inbox or message log (${why}); row ${row.id} is closed so the text cannot arrive twice, and it is not resent: look at the session before sending again (exit 3: pending, do not resend)\n`);
    process.exit(3);
  };
  // Delivered, or exited with its own verdict; returns false to fall through.
  deliverThroughServer();
  // A session addressed by id alone (no beacon) has nothing but its server: no
  // mailbox consumer reads a row for it and no window is known to type into.
  if (recipient.beaconless === true && recipient.windowId == null) {
    die(
      `session ${recipient.sessionId} has no presence beacon, and ` +
      ((noWait || digest) ? `${digest ? '--digest' : '--no-wait'} does not call its OpenCode server` : 'its OpenCode server did not take the prompt (none answered, or it does not know the session)') +
      '; nothing was sent and nothing is queued',
      1,
    );
  }
  if (!recipient.hasConsumer && recipient.mailboxOnly !== true) {
    if (recipient.idleMinutes != null) kittyFallback(`seat idle ${recipient.idleMinutes}m, typing to wake it`, recipient.key ?? null);
    // A role's holder is addressed through its mailbox, and the key is known
    // even when its beacon says no consumer: park there rather than report a
    // message that did not go (#77). A window target keeps its older contract,
    // where a flag-off window means the text was not sent.
    kittyFallback(`no mailbox consumer flag for ${to} (live beacon, flag off)`, recipient.role != null ? recipient.key ?? null : null, { requeueOnNothing: recipient.role != null });
  }
  // Where the row would be typed if nobody drains it.
  const target = recipient.windowId ?? recipient.beaconWindowId ?? (/__/.test(to) || recipient.role != null ? null : to);
  if (recipient.mailboxOnly !== true) refuseEnding(target);
  const from = recipientKey({ cwd: process.cwd(), sessionId: senderSessionId });
  const row = appendMessage({ to: recipient.key, from, priority, text, topic, id: takeRowId() });
  const mbox = mailboxPath(recipient.key);
  trace(`agent-send: queued ${row.id} for ${recipient.key} in ${mbox}; withdraw with --cancel --id ${row.id}\n`);
  // The one line a caller reads when the message is safely queued (exit 3).
  // Set once the ack wait ended without an ack: the caller cannot tell a row
  // that is still pending from one that was lost, so the exit names the
  // command that answers it.
  let ackWaitEnded = false;
  const pendingHint = (id) => {
    if (ackWaitEnded) process.stderr.write(`agent-send: pending: row ${id}; check with agent-send --status --id ${id}\n`);
  };
  const pendingLine = (id, full = undefined, note = '', status = null, proofWhy = null, when = undefined) => {
    verdict(
      `agent-send: queued for ${to}${note}, ${whenDelivered(status, when, proofWhy)} (id ${id}; exit 3: pending, do not resend; --cancel --id ${id} withdraws)\n`,
      full,
    );
    pendingHint(id);
  };
  if (noWait || digest) {
    pendingLine(row.id, undefined, '', null, null, digest ? 'at its turn end' : undefined);
    process.exit(3);
  }
  // A --queue send may wait unbounded; in the quiet default nothing else prints
  // until it exits, so a killed caller would not know the id to withdraw.
  if (priority === 'queue' && !verbose) {
    process.stderr.write(`agent-send: queued for ${to} (id ${row.id}); waiting for delivery, --cancel --id ${row.id} withdraws\n`);
  }
  // Row 58: a Claude Code consumer drains its mailbox only on
  // UserPromptSubmit, so an IDLE recipient cannot ack — waiting the full
  // 120 s is pure latency before the kitty fallback (measured 2026-09-15). Capping the wait for an IDLE recipient is safe:
  // idle (no spinner in the RECIPIENT window's title) caps at
  // AGENT_SEND_IDLE_WAIT_S (default 5 s), busy waits AGENT_SEND_BUSY_WAIT_S inside AGENT_SEND_BUDGET_S, and an explicit
  // --deadline always wins. When the recipient window or its title cannot
  // be read the wait stays 120 s. UNSURE: title-idle is a proxy — a Claude
  // Code session busy in a tool call without a spinner keeps the short cap
  // and falls back early; the re-read below still catches a late ack.
  // Busy path: one budget from process start to exit.
  // The ack wait is AGENT_SEND_BUSY_WAIT_S clamped to what the budget has left,
  // and kitty-send later gets the remainder as --timeout. Only the default
  // wait is budgeted: --deadline and --queue keep their own bounds.
  const envS = (name, dflt) => { const v = Number(process.env[name] ?? dflt); return Number.isFinite(v) && v >= 0 ? v : dflt; };
  const budgetEndMs = Date.now() - process.uptime() * 1000 + envS('AGENT_SEND_BUDGET_S', 30) * 1000;
  let busyBudgetEndMs = null;
  // The one idle/busy reading of the recipient window this call acts on (null:
  // window unreadable or unknown). Every later line names this reading, so a
  // call never calls the same recipient idle and then busy.
  let recipientTitleIdle = null;
  const clampToBudget = () => {
    deadlineMs = Math.min(envS('AGENT_SEND_BUSY_WAIT_S', 15) * 1000, Math.max(0, budgetEndMs - Date.now()));
    return budgetEndMs;
  };
  // A mailbox-only seat has no window to type into, so its title says nothing
  // about when it can ack: wait the busy bound, never the idle cap.
  if (deadline == null && recipient.mailboxOnly === true) {
    if (priority === 'queue') deadlineMs = envS('AGENT_SEND_BUSY_WAIT_S', 15) * 1000;
  } else if (deadline == null && deadlineMs != null) {
    const rwin = recipient.windowId ?? recipient.beaconWindowId ?? null;
    if (rwin != null) {
      const rIdle = windowIsIdle(rwin);
      recipientTitleIdle = rIdle;
      if (!rIdle) busyBudgetEndMs = clampToBudget();
      if (rIdle) {
        const capS = Number(process.env.AGENT_SEND_IDLE_WAIT_S ?? 5);
        deadlineMs = (Number.isFinite(capS) && capS >= 0 ? capS : 5) * 1000;
        trace(`agent-send: idle recipient ${to}: ack wait capped at ${deadlineMs / 1000}s (idle cannot ack promptly; busy waits up to AGENT_SEND_BUSY_WAIT_S inside AGENT_SEND_BUDGET_S)\n`);
      }
    }
  }
  // --queue waits for the recipient's own drain, and a Claude Code seat drains
  // only at its next tool call, its next prompt or its Stop, none of which an
  // IDLE seat makes: the ack never came and the sender waited forever (a seat
  // missed three messages for about 35 minutes, 2026-11-07). So the queue wait
  // watches the recipient's window. Busy (spinner in the title, or a title
  // that cannot be read) keeps the row queued for the drain. Idle for
  // AGENT_SEND_IDLE_WAIT_S on end (default 5 s, so the Stop drain of a turn
  // that just ended acks first) ends the wait, whether idle at send time or
  // later, and the row goes the withdraw-and-type way below, under kitty-send
  // --wait-idle, but only after typingVerdict proved the seat idle with an empty
  // composer (anything less leaves the row queued). --deadline still caps the whole wait.
  let heldWhy = null;
  const waitQueued = () => {
    const rwin = recipient.windowId ?? recipient.beaconWindowId ?? null;
    const capS = Number(process.env.AGENT_SEND_IDLE_WAIT_S ?? 5);
    const capMs = (Number.isFinite(capS) && capS >= 0 ? capS : 5) * 1000;
    const endMs = deadlineMs == null ? null : Date.now() + deadlineMs;
    let idleSince = null;
    let lastWhy = null;
    let pollAttempt = 0;
    let pollWhy;
    heldWhy = null;
    for (;;) {
      // One window read per pass, a cached answer allowed, for both checks: this
      // verdict only decides whether to try, and the typing itself goes through
      // kitty-send's own fresh proof.
      const rec = rwin != null ? windowRecord(rwin) : null;
      const why = rec != null && windowIsIdle(rwin, rec) ? typingVerdict(rwin, { text, win: rec }) : 'recipient window not idle';
      if (why !== pollWhy) pollAttempt = 0;
      pollWhy = why;
      // A window list that cannot be read never turns idle: do not wait for it.
      if (rcDown()) {
        process.stderr.write(`agent-send: kitty remote control is not answering; row ${row.id} stays queued in ${mbox} for the recipient's own drain (exit 3: not delivered yet, do not resend)\n`);
        peerChannelHint({ sessionId: recipient.sessionId, queuedId: row.id });
        ackWaitEnded = true;
        pendingHint(row.id);
        process.exit(3);
      }
      if (rwin != null && why == null) {
        idleSince ??= Date.now();
        if (Date.now() - idleSince >= capMs) {
          trace(`agent-send: idle recipient ${to}: queued row ${row.id} not drained after ${capMs / 1000}s idle, typing it into window ${rwin}\n`);
          return false;
        }
      } else {
        idleSince = null;
        // Said once per distinct reason; a busy window needs no line. The quiet
        // default says it too (`held: <reason>`): a --queue wait can last
        // hours, and a caller reading only the last line must see why.
        if (why !== 'recipient window not idle' && why !== lastWhy) {
          if (verbose) trace(`agent-send: not typed into window ${rwin}: ${why}; row ${row.id} stays queued for the recipient's own drain\n`);
          else process.stderr.write(`agent-send: held: ${why}; row ${row.id} stays queued for the recipient's own drain\n`);
        }
        lastWhy = why;
      }
      const gap = nextDelay(pollAttempt++, { baseMs: QUEUE_POLL_MS, capMs: QUEUE_POLL_CAP_MS });
      trace(`agent-send: queue poll: next window read in ${gap} ms\n`);
      const left = endMs == null ? gap : endMs - Date.now();
      const untilIdleCap = idleSince == null ? gap : idleSince + capMs - Date.now();
      if (waitForAck({ key: recipient.key, id: row.id, deadlineMs: Math.max(0, Math.min(gap, left, untilIdleCap)) })) return true;
      if (endMs != null && Date.now() >= endMs) {
        // The deadline ran out. A window whose title says idle but whose proof
        // is refused (a draft in the composer, a dialog) would be typed into by
        // the withdraw path's kitty-send --wait-idle at once; that is the
        // early verdict: hold the row instead. kitty-send re-proves at typing
        // time either way, so this never decides to TYPE, only to NOT withdraw.
        if (rwin != null && why !== 'recipient window not idle' && why != null) heldWhy = why;
        return false;
      }
    }
  };
  const ok = priority === 'queue' && recipient.mailboxOnly !== true ? waitQueued() : waitForAck({ key: recipient.key, id: row.id, deadlineMs });
  if (ok) {
    process.stderr.write(`agent-send: acked ${row.id} in ${mbox}\n`);
    process.exit(0);
  }
  // The wait limit is not the delivery verdict: a "no ack" at 20 s is
  // routinely acked seconds later (2026-09-12: queued 01:31:06, acked
  // 01:31:27 as steer). Re-read before falling through, so the fallback never
  // double-delivers a row that landed a moment later.
  if (!readUnacked(recipient.key, {}).some((r) => r.id === row.id)) {
    process.stderr.write(`agent-send: acked ${row.id} in ${mbox} (after the wait limit)\n`);
    process.exit(0);
  }
  ackWaitEnded = true;
  // A mailbox-only seat acks when its poll reaches the row; with no composer
  // there is nothing to type into, so the row stays queued, busy or not.
  if (recipient.mailboxOnly === true) {
    pendingLine(row.id, `agent-send: queued for ${to}; it is a mailbox-only seat (no composer to type into) and has not acked yet, so nothing is typed and row ${row.id} stays queued in ${mbox} for its next poll (exit 3: not delivered yet, do not resend; withdraw it with --cancel --id ${row.id})\n`, ' (mailbox-only seat, not typed)', null, null, 'at its next poll');
    process.exit(3);
  }
  // --queue --deadline ran out against a seat that looks idle but is not
  // provably safe to type into: the row stays queued, and nothing is withdrawn
  // first in the hope that kitty-send refuses.
  if (priority === 'queue' && heldWhy != null) {
    pendingLine(row.id, `agent-send: --deadline ran out; not typed into ${to}: ${heldWhy}. Row ${row.id} stays queued in ${mbox} for the recipient's own drain (exit 3: not delivered yet, do not resend; withdraw it with --cancel --id ${row.id})\n`, ` (not typed: ${heldWhy})`, null, heldWhy);
    process.exit(3);
  }
  // Still pending. Find the window BEFORE withdrawing: a mailbox
  // key whose beacon recorded no window id (a tab before its consumer
  // records one, or a cwd two sessions share) has nowhere to fall back to, so
  // the row stays queued for the consumer's next tool call, prompt or turn end.
  if (target == null) {
    pendingLine(row.id, `agent-send: queued, recipient busy/parked for ${row.id} in ${mbox}; no kitty window for ${to}, so the row stays queued and is delivered at the recipient's next tool call, next prompt or when its current turn ends (exit 3: not delivered yet, do not resend; withdraw it with --cancel --id ${row.id}, or re-send with --to <window-id>)\n`);
    process.exit(3);
  }
  // Busy path: kitty-send gets the budget's remainder, whole seconds. With
  // none left the row stays queued (the recipient drains it at its next
  // prompt), so nothing is lost or duplicated.
  let kittyTimeoutS = null;
  if (busyBudgetEndMs != null) {
    kittyTimeoutS = Math.floor((busyBudgetEndMs - Date.now()) / 1000);
    if (kittyTimeoutS < 1) {
      pendingLine(row.id, `agent-send: budget of ${envS('AGENT_SEND_BUDGET_S', 30)}s spent waiting for an ack from busy recipient ${to}; row ${row.id} stays queued in ${mbox} and is delivered at the recipient's next tool call, next prompt or when its current turn ends (exit 3: not delivered yet, do not resend; withdraw it with --cancel --id ${row.id})\n`);
      if (rcDown()) peerChannelHint({ sessionId: recipient.sessionId, queuedId: row.id });
      process.exit(3);
    }
  }
  // The ack wait is over and the row is still unacked. A recipient window that
  // still shows the busy marker is never typed into, whatever the send mode:
  // the text would land in the middle of a turn and discard the tool result in
  // flight. The row stays queued for the tool-boundary drain.
  if (priority !== 'idle' && windowIsBusy(target)) {
    pendingLine(row.id, `agent-send: queued, recipient busy for ${row.id} in ${mbox}; window ${target} is busy, so nothing is typed and the row stays queued for the recipient's next tool call or when its current turn ends${stopNote ? ` (${stopNote})` : ''} (exit 3: not delivered yet, do not resend; withdraw it with --cancel --id ${row.id})\n`, ` (recipient busy, not typed${stopNote ? `; ${stopNote}` : ''})`, null, null, 'at its next tool call or when its turn ends');
    if (rcDown()) peerChannelHint({ sessionId: recipient.sessionId, queuedId: row.id });
    process.exit(3);
  }
  // Withdraw, then deliver over kitty. The withdraw is one O_APPEND write
  // (atomic against a concurrent drain), so a late drain cannot deliver the
  // mailbox copy on top of the kitty copy; the kitty text carries an act-once
  // note for the one race left, a drain that read the row just before.
  // The withdraw decides: a drain that acked the row since the re-read above
  // has delivered it, so typing it too would deliver it twice.
  const pendingWhy = recipientTitleIdle === true ? 'idle recipient did not ack' : 'recipient busy/parked';
  const withdrawal = cancelQueued({ key: recipient.key, id: row.id });
  if (!withdrawal.withdrawn) {
    if (withdrawal.state === 'delivered') {
      process.stderr.write(`agent-send: acked ${row.id} in ${mbox} (drained just before the fallback; nothing typed)\n`);
      process.exit(0);
    }
    die(`row ${row.id} was ${withdrawal.state ?? 'not found'} before the fallback (withdrawn by --cancel?); nothing was typed and nothing is queued`);
  }
  trace(`agent-send: queued, ${pendingWhy} for ${row.id} in ${mbox}; withdrew the mailbox row, next: kitty-send to ${target} (its exit 8 means pending in the steering queue until the tool boundary, not lost)\n`);
  const status = runKittySend(
    `queued, ${pendingWhy} for ${row.id}`,
    target,
    `${text} (If this same steer reaches you twice, act on it once: the mailbox copy was withdrawn.)`,
    row.id,
    { requeue: true, timeoutS: kittyTimeoutS },
  );
  // On these codes kitty-send sent NOTHING (usage or no window, a dialog, the
  // idle wait ran out, a send already queued, mid-turn without --now). The row
  // is withdrawn, so without this the message is gone: put it back.
  if (KITTY_SENT_NOTHING.has(status)) {
    const again = appendMessage({ to: recipient.key, from, priority, text, topic, id: takeRowId(), replaces: row.id });
    pendingLine(again.id, `agent-send: kitty-send exit ${status} sent nothing (${KITTY_NOTHING_REASON[status] ?? 'see kitty-send.sh'}) for ${row.id}; re-queued as ${again.id} in ${mbox}, ${whenDelivered(status, "at the recipient's next tool call, next prompt or when its current turn ends")} (exit 3: not delivered yet, do not resend; withdraw it with --cancel --id ${again.id})\n`, ` (not typed: ${KITTY_NOTHING_REASON[status] ?? 'see kitty-send.sh'})`, status);
    if (rcDown(status)) peerChannelHint({ sessionId: recipient.sessionId, queuedId: again.id });
    process.exit(3);
  }
  if (status === 3 || status === 10 || status === KITTY_TYPED_UNSUBMITTED) {
    trace(`agent-send: kitty-send typed into window ${target} but delivery is unproven (exit ${status}) for ${row.id}; NOT re-queued (a duplicate is worse): look at the window before resending\n`);
  }
  if (status == null) {
    process.stderr.write(`agent-send: kitty-send died by a signal; delivery of ${row.id} is unknown and its mailbox row is withdrawn: check the tab before resending\n`);
  }
  process.exit(status ?? 1);
};

main(process.argv.slice(2));
