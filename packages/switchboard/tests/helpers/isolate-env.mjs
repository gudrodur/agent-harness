// Test isolation: no test may read or write the live switchboard store.
//
// After the store cutover every delegated process (and every agent tab) carries
// AGENT_SWITCHBOARD_DB, which outranks the old tests' AGENT_MAILBOX_DIR /
// presence-file pins: a spawned child resolves the ambient db and writes test
// rows into the live state.db. Every child-process environment in this suite
// is therefore built through isolatedEnv(), which strips every
// AGENT_SWITCHBOARD_* and AGENT_MAILBOX_* variable from process.env before
// adding the test's own pins. In-process tests get the same scrub from
// isolate-setup.mjs (loaded via --import, before any lib import captures env).

const ISOLATED_PREFIXES = ['AGENT_SWITCHBOARD_', 'AGENT_MAILBOX_'];

// The window identity presence records is KITTY_WINDOW_ID. A suite run
// inside an agent tab inherits it, so a window-less test would silently
// become a with-window test there. A test that needs either sets it
// itself, after this scrub (an explicit isolatedEnv() extra wins).
// AGENT_SEAT_ROLE too: a seat started with `claude-tab.sh --role` carries it,
// and claimRoleFromEnv/claimNudge read it as their default, so a suite run
// from such a seat claims a role where a test expects the claim nudge (two
// failures measured 2026-10-26).
// AGENT_SEND_NOTICE_ROLE and AGENT_SEND_VERBOSE change what agent-send writes, so an
// ambient value must not reach a test.
// OPENCODE_SESSION_ID too: an OpenCode seat's shell carries it, and agent-send reads it as the
// sender when CLAUDE_CODE_SESSION_ID is unset, so a suite run from such a seat would send as
// that seat where a test expects the anonymous sender.
const ISOLATED_KEYS = new Set(['KITTY_WINDOW_ID', 'AGENT_SEAT_ROLE', 'AGENT_SEND_NOTICE_ROLE', 'AGENT_SEND_VERBOSE', 'OPENCODE_SESSION_ID']);

export const isIsolatedKey = (key) => ISOLATED_KEYS.has(key) || ISOLATED_PREFIXES.some((p) => key.startsWith(p));

// Copy of env without the switchboard/mailbox pins and the identity keys.
export const stripIsolatedVars = (env = process.env) => {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (isIsolatedKey(key)) delete out[key];
  }
  return out;
};

// Child-process environment: stripped base plus the test's own pins.
// The host probe is off by default: a test process descends from whatever
// agent runs the suite, and recording that agent as the host of a test row
// would tie test rows to the live process table. A test of the probe turns it on.
export const isolatedEnv = (extra = {}) => ({ ...stripIsolatedVars(), AGENT_SWITCHBOARD_HOST_PROBE: 'off', ...extra });

// In-process scrub: delete the pins from this process before importing the
// lib (module constants such as MAILBOX_DIR capture env at import time).
export const scrubProcessEnv = () => {
  for (const key of Object.keys(process.env)) {
    if (isIsolatedKey(key)) delete process.env[key];
  }
};
