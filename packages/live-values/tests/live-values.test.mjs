// live-values.mjs is a gate: CI's --check refuses a PR whose number disagrees
// with its source, and --write is how a person makes it agree. Each rule is
// shown both ways, the defect caught and its legitimate neighbour passed,
// through the real CLI in a scratch root.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedChildEnv, trackTemp } from "./lib/test-env.mjs";
import { checkFileQuery, scanFile, storeHealth } from "../engine/live-values.mjs";

const SCRIPT = fileURLToPath(new URL("../engine/live-values.mjs", import.meta.url));
const M = (name, v) => `<!-- live:${name} -->${v}<!-- /live -->`;
const THREE = { run: "printf 3", kind: "file", format: "int" };

/** A scratch root: AGENTS.md text, a registry, optional snapshot store. */
const sandbox = ({ doc, registry = { three: THREE }, snapshot }) => {
  const root = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), "live-values-")));
  fs.writeFileSync(path.join(root, "AGENTS.md"), doc);
  if (registry !== null) fs.writeFileSync(path.join(root, "live-values.json"), JSON.stringify(registry));
  if (snapshot) fs.writeFileSync(path.join(root, "store.json"), JSON.stringify(snapshot));
  return root;
};
// The store path is always inside the scratch root, so no test reads or
// writes this machine's real store.
const storeOf = (root) => path.join(root, "store.json");
const cli = (root, ...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_CONFIG_ROOT: root, LIVE_VALUES_STORE: storeOf(root) },
  });
const doc = (root) => fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
const rows = (r) => JSON.parse(r.stdout).rows;

test("a span equal to its value is ok (exit 0)", () => {
  const root = sandbox({ doc: `We run ${M("three", "3")} servers.\n` });
  assert.equal(cli(root, "--check").status, 0);
});

test("drift is exit 1; --write fixes only the span; the next --check is 0", () => {
  const src = `# T\n\nWe run ${M("three", "2")} servers, not more.\n`;
  const root = sandbox({ doc: src });
  const check = cli(root, "--check", "--format=json");
  assert.equal(check.status, 1);
  assert.deepEqual(rows(check).map((r) => [r.result, r.value, r.expected]), [["DRIFT", "2", "3"]]);
  assert.equal(doc(root), src, "--check wrote");
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(doc(root), src.replace(M("three", "2"), M("three", "3")));
  assert.equal(cli(root, "--check").status, 0);
});

test("a table cell survives --write, including two markers in one row", () => {
  const src = `| a | b |\n|---|---:|\n| servers | ${M("three", "9")} of ${M("three", "1")} |\n`;
  const root = sandbox({ doc: src });
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(doc(root), `| a | b |\n|---|---:|\n| servers | ${M("three", "3")} of ${M("three", "3")} |\n`);
});

test("word format spells the number and keeps the span's capital", () => {
  const reg = { three: { ...THREE, format: "word" } };
  const root = sandbox({ doc: `We run ${M("three", "two")} servers. ${M("three", "Two")} work.\n`, registry: reg });
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(doc(root), `We run ${M("three", "three")} servers. ${M("three", "Three")} work.\n`);
});

test("word spells zero to twenty, keeps the capital, and renders digits above twenty", () => {
  const run = (n, current) => {
    const reg = { n: { run: `printf ${n}`, kind: "snapshot", format: "word", maxAgeDays: 7 } };
    const root = sandbox({ doc: `Has ${M("n", current)} routes.\n`, registry: reg });
    assert.equal(cli(root, "--snapshot").status, 0);
    assert.equal(cli(root, "--write").status, 0);
    assert.equal(cli(root, "--check").status, 0);
    return doc(root);
  };
  assert.match(run(20, "x"), /twenty/);
  assert.match(run(20, "Nine"), /Twenty/);
  assert.match(run(21, "nine"), /21/);
  assert.doesNotMatch(run(21, "nine"), /twenty/i);
  assert.match(run(31, "Nine"), /31/);
});

test("word with a non-integer value is an error, and a 31 snapshot stays checked clean", () => {
  const bad = { n: { run: "printf x", kind: "snapshot", format: "word", maxAgeDays: 7 } };
  const r = cli(sandbox({ doc: `Has ${M("n", "two")} routes.\n`, registry: bad }), "--snapshot");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /not a non-negative int: "x"/);
  const ok = { n: { run: "printf 31", kind: "snapshot", format: "word", maxAgeDays: 7 } };
  const root = sandbox({ doc: `Has ${M("n", "two")} routes.\n`, registry: ok });
  assert.equal(cli(root, "--snapshot").status, 0);
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(doc(root), `Has ${M("n", `31 (measured ${day(ago(0))})`)} routes.\n`);
  assert.equal(cli(root, "--check").status, 0);
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(cli(root, "--check").status, 0);
});

test("BSD wc -l padding: a space-padded count is read as the bare integer; real garbage still fails", () => {
  // macOS `wc -l` prints "       0"; the parser must trim both ends before validating.
  const reg = (run, format) => ({ n: { run, kind: "snapshot", format, maxAgeDays: 7 } });
  for (const format of ["int", "word"]) {
    const root = sandbox({ doc: `Has ${M("n", "two")} routes.\n`, registry: reg("printf '       0\\n'", format) });
    const r = cli(root, "--snapshot");
    assert.equal(r.status, 0, `${format}: ${r.stderr}${r.stdout}`);
    assert.equal(cli(root, "--write").status, 0);
    assert.match(doc(root), format === "word" ? /zero/ : /\b0\b/);
  }
  for (const bad of ["", "   ", "-1", "abc", "1 2", "+3", "1.5"]) {
    for (const format of ["int", "word"]) {
      const r = cli(sandbox({ doc: `Has ${M("n", "two")} routes.\n`, registry: reg(`printf '   ${bad}  '`, format) }), "--snapshot");
      assert.notEqual(r.status, 0, `${format} ${JSON.stringify(bad)} must fail`);
    }
  }
});

test("a dead first pipeline stage is could-not-check, never a confident 0 (BSD grep has no -P)", () => {
  // A grep that complains on stderr and prints nothing, as BSD grep does for -P.
  // `| wc -w` then prints 0, which must not be read as the count.
  const shim = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), "lv-shim-")));
  fs.writeFileSync(path.join(shim, "grep"), "#!/bin/sh\necho 'grep: invalid option -- P' >&2\nexit 2\n", { mode: 0o755 });
  const reg = (run, format) => ({ n: { run, kind: "file", format } });
  const check = (run, format, docText, withShim = true) => {
    const root = sandbox({ doc: docText, registry: reg(run, format) });
    fs.writeFileSync(path.join(root, "f.txt"), "a b c\n");
    return spawnSync(process.execPath, [SCRIPT, "--check"], {
      encoding: "utf8",
      env: { ...process.env, PATH: withShim ? `${shim}${path.delimiter}${process.env.PATH}` : process.env.PATH, CLAUDE_CONFIG_ROOT: root, LIVE_VALUES_STORE: storeOf(root) },
    });
  };
  for (const [format, shown] of [["word", "three"], ["int", "3"]]) {
    const r = check("grep -oP 'a' f.txt | wc -w", format, `Has ${M("n", shown)} things.\n`);
    const out = r.stdout + r.stderr;
    assert.equal(r.status, 3, `${format}: ${out}`);
    assert.match(out, /QUERY_FAILED|could not check/);
    assert.doesNotMatch(out, /DRIFT/);
  }
  // A grep that finds nothing and says nothing is a real zero.
  const ok = check("cat f.txt | grep -c zzz | cat", "int", `Has ${M("n", "0")} things.\n`, false);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
});

test("a dead earlier stage is could-not-check even when stderr is silent (a dead stage under wc -w reads 0)", () => {
  const shim = trackTemp(fs.mkdtempSync(path.join(os.tmpdir(), "lv-shim-")));
  // BSD grep with -P: complains, prints nothing, exits 2. The author silenced stderr.
  fs.writeFileSync(path.join(shim, "grep"), "#!/bin/sh\necho 'grep: invalid option -- P' >&2\nexit 2\n", { mode: 0o755 });
  const check = (run, format, shown, withShim = false) => {
    const root = sandbox({ doc: `Has ${M("n", shown)} things.\n`, registry: { n: { run, kind: "snapshot", format, maxAgeDays: 7 } } });
    fs.writeFileSync(path.join(root, "f.txt"), "a b c\n");
    const env = { ...process.env, PATH: withShim ? `${shim}${path.delimiter}${process.env.PATH}` : process.env.PATH, CLAUDE_CONFIG_ROOT: root, LIVE_VALUES_STORE: storeOf(root) };
    return spawnSync(process.execPath, [SCRIPT, "--snapshot", "--format=json"], { encoding: "utf8", env });
  };
  for (const format of ["word", "int"]) {
    const dead = check("cat /nonexistent | wc -w", format, "3");
    assert.equal(dead.status, 1, `${format}: ${dead.stdout}${dead.stderr}`);
    assert.match(dead.stdout, /stderr:/);
    const silenced = check("grep -oP 'a' f.txt 2>/dev/null | wc -w", format, "3", true);
    assert.equal(silenced.status, 1, `${format} silenced: ${silenced.stdout}${silenced.stderr}`);
    assert.match(silenced.stdout, /exited 2/);
  }
  // Exit 1 from an earlier stage is "no match" or "false", never death: grep, awk 'END{exit !f}',
  // a loop whose last test was false (git grep, git diff --quiet and jq -e behave the same).
  for (const run of [
    "awk 'END{exit !f}' f.txt | wc -l | tr -d ' '",
    "for i in 1 2; do test -f nope; done | wc -l | tr -d ' '",
  ]) {
    const r = check(run, "int", "0");
    assert.equal(r.status, 0, `${run}: ${r.stdout}${r.stderr}`);
  }
  // SIGPIPE (141) on a stage whose reader closed early is not death, however much it wrote.
  const piped = check("yes | head -1 | wc -l | tr -d ' '", "int", "1");
  assert.equal(piped.status, 0, piped.stdout + piped.stderr);
  const none = check("cat f.txt | grep zzz | wc -l | tr -d ' '", "int", "0");
  assert.equal(none.status, 0, none.stdout + none.stderr);
  const lastDead = check("cat f.txt | false", "int", "0");
  assert.equal(lastDead.status, 1);
});

test("--snapshot: an int query that writes to stderr keeps the old value and exits 1", () => {
  const reg = { n: { run: "printf 9; echo oops >&2", kind: "snapshot", format: "int", maxAgeDays: 7 } };
  const root = sandbox({ doc: "No markers.\n", registry: reg, snapshot: { n: { value: "7", measuredAt: new Date().toISOString() } } });
  const r = cli(root, "--snapshot", "--format=json");
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).kept, ["n"]);
  assert.equal(JSON.parse(fs.readFileSync(storeOf(root), "utf8")).n.value, "7", "old value kept");
});

test("an unknown NAME is exit 1, and a registered name no doc shows is exit 1", () => {
  const unknown = sandbox({ doc: `We run ${M("nope", "3")} servers.\n` });
  assert.deepEqual(rows(cli(unknown, "--check", "--format=json")).map((r) => r.result), ["UNKNOWN", "UNUSED"]);
  const unused = sandbox({ doc: "No markers.\n" });
  const r = cli(unused, "--check", "--format=json");
  assert.equal(r.status, 1);
  assert.deepEqual(rows(r).map((x) => [x.result, x.name]), [["UNUSED", "three"]]);
});

test("a marker that opens a line, list item or quote is MALFORMED; a word before it is fine", () => {
  for (const bad of [`${M("three", "3")} servers.`, `- ${M("three", "3")} servers`, `* ${M("three", "3")} servers`, `1. ${M("three", "3")} servers`, `> ${M("three", "3")} servers`, `  ${M("three", "3")} servers`]) {
    const r = cli(sandbox({ doc: `${bad}\n` }), "--check", "--format=json");
    assert.equal(r.status, 1, bad);
    assert.equal(rows(r)[0].result, "MALFORMED", bad);
  }
  // Emphasis glued to the marker is not a list item: GitHub renders it.
  for (const good of [`We run ${M("three", "3")} servers.`, `- we run ${M("three", "3")}`, `| ${M("three", "3")} |`, `## ${M("three", "3")} servers`, `**${M("three", "3")} servers** run.`, `*${M("three", "3")} servers* run.`, `- **${M("three", "3")} servers**`]) {
    assert.equal(cli(sandbox({ doc: `${good}\n` }), "--check").status, 0, good);
  }
});

test("a marker after a proof on the same line is MALFORMED; before the proof is fine", () => {
  const proof = `<!-- proof: {"run": "echo 3", "match": "^3$"} -->`;
  const after = cli(sandbox({ doc: `We run 3 ${proof} and ${M("three", "3")}.\n` }), "--check", "--format=json");
  assert.equal(after.status, 1);
  assert.match(rows(after)[0].detail, /after a proof/);
  assert.equal(cli(sandbox({ doc: `We run ${M("three", "3")} servers. ${proof}\n` }), "--check").status, 0);
});

test("a marker inside an AUTO-GEN block is MISPLACED, even after a row that quotes the markers", () => {
  const block = [
    "<!-- AUTO-GEN:start t -->",
    "| row that quotes <!-- AUTO-GEN:start t --> and <!-- AUTO-GEN:end t --> |",
    `| later row ${M("three", "3")} |`,
    "<!-- AUTO-GEN:end t -->",
    `After it: ${M("three", "3")}.`,
  ].join("\n");
  const r = cli(sandbox({ doc: `${block}\n` }), "--check", "--format=json");
  assert.equal(r.status, 1);
  assert.deepEqual(rows(r).map((x) => [x.line, x.result]), [[3, "MISPLACED"], [5, "OK"]]);
});

test("markers in backticks or fenced code are text, not markers", () => {
  const src = `Write \`${M("three", "7")}\` like this.\n\n\`\`\`md\nWe run ${M("three", "7")}.\n\`\`\`\n\nWe run ${M("three", "3")}.\n`;
  const root = sandbox({ doc: src });
  const r = cli(root, "--check", "--format=json");
  assert.equal(r.status, 0);
  assert.equal(rows(r).length, 1);
  cli(root, "--write");
  assert.equal(doc(root), src);
});

test("an opener with no closer on its line is MALFORMED", () => {
  const r = cli(sandbox({ doc: `We run <!-- live:three -->3\nservers<!-- /live -->.\n` }), "--check", "--format=json");
  assert.equal(r.status, 1);
  assert.ok(rows(r).every((x) => x.result === "MALFORMED" || x.result === "UNUSED"));
});

test("a failing query or an off-format value is exit 3, and --write leaves the file alone", () => {
  const src = `We run ${M("three", "2")} servers.\n`;
  for (const run of ["cat no-such-file", "printf three"]) {
    const root = sandbox({ doc: src, registry: { three: { ...THREE, run } } });
    const r = cli(root, "--write", "--format=json");
    assert.equal(r.status, 3, run);
    assert.equal(rows(r)[0].result, "QUERY_FAILED", run);
    assert.equal(doc(root), src, run);
  }
});

test("a bad registry is a usage error (exit 2) before anything runs", () => {
  const cases = [
    { three: { ...THREE, extra: 1 } },
    { three: { ...THREE, kind: "live" } },
    { three: { ...THREE, format: "float" } },
    { three: { run: "printf 3", kind: "snapshot", format: "int" } },
    { three: { ...THREE, run: "gh api repos/x | wc -l" } },
    { three: { ...THREE, run: "wc -l ~/notes.md" } },
    { three: { ...THREE, run: "git log --oneline | wc -l" } },
  ];
  for (const registry of cases) {
    const r = cli(sandbox({ doc: `We run ${M("three", "3")}.\n`, registry }), "--check");
    assert.equal(r.status, 2, JSON.stringify(registry));
  }
  assert.equal(cli(sandbox({ doc: "x\n", registry: null }), "--check").status, 3, "a missing registry is could-not-check");
});

test("the kind:file gate allows quoted patterns that look like paths", () => {
  assert.deepEqual(checkFileQuery(`git grep -lF 'docs/guide.md' -- . | wc -l`), { ok: true });
  assert.equal(checkFileQuery(`cat /etc/hostname`).ok, false);
});

const HOST = { host: { run: "systemctl list-units | wc -l", kind: "snapshot", format: "int", maxAgeDays: 7 } };
const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
const day = (iso) => iso.slice(0, 10);
const hostDoc = (span) => `We see ${M("host", span)} units.\n`;

test("with no store (CI), a snapshot span is judged by its own date", () => {
  assert.equal(cli(sandbox({ doc: hostDoc(`5 (measured ${day(ago(2))})`), registry: HOST }), "--check").status, 0);
  const stale = cli(sandbox({ doc: hostDoc(`5 (measured ${day(ago(9))})`), registry: HOST }), "--check", "--format=json");
  assert.equal(stale.status, 1);
  assert.equal(rows(stale)[0].result, "STALE");
  assert.match(rows(stale)[0].detail, /9 days ago, maxAgeDays 7/);
  const undated = cli(sandbox({ doc: hostDoc("5"), registry: HOST }), "--check", "--format=json");
  assert.equal(undated.status, 1);
  assert.equal(rows(undated)[0].result, "MALFORMED");
});

test("with a store, the value must match it and --write fills value and date", () => {
  const measured = ago(1);
  const root = sandbox({ doc: hostDoc("4"), registry: HOST, snapshot: { host: { value: "5", measuredAt: measured } } });
  const check = cli(root, "--check", "--format=json");
  assert.equal(check.status, 1);
  assert.equal(rows(check)[0].result, "DRIFT");
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(doc(root), hostDoc(`5 (measured ${day(measured)})`));
  assert.equal(cli(root, "--check").status, 0);
});

test("--snapshot stores the raw value, so a word-format span renders from it", () => {
  const reg = { n: { run: "printf 5", kind: "snapshot", format: "word", maxAgeDays: 7 } };
  const root = sandbox({ doc: `It has ${M("n", "Four")} routes.\n`, registry: reg });
  assert.equal(cli(root, "--snapshot").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(storeOf(root), "utf8")).n.value, "5");
  assert.equal(cli(root, "--write").status, 0);
  assert.equal(doc(root), `It has ${M("n", `Five (measured ${day(ago(0))})`)} routes.\n`);
  assert.equal(cli(root, "--check").status, 0);
});

test("a same-value span is refreshed only once half its maxAge has passed", () => {
  const fresh = { host: { value: "5", measuredAt: ago(0) } };
  const young = sandbox({ doc: hostDoc(`5 (measured ${day(ago(2))})`), registry: HOST, snapshot: fresh });
  assert.equal(cli(young, "--check").status, 0, "2 of 7 days: no date churn");
  const aging = sandbox({ doc: hostDoc(`5 (measured ${day(ago(4))})`), registry: HOST, snapshot: fresh });
  assert.equal(cli(aging, "--check").status, 1, "4 of 7 days: refresh due");
  cli(aging, "--write");
  assert.equal(doc(aging), hostDoc(`5 (measured ${day(ago(0))})`));
});

test("a store past maxAge is STALE and names the timer; an unreadable store is could-not-check", () => {
  const stale = cli(sandbox({ doc: hostDoc(`5 (measured ${day(ago(8))})`), registry: HOST, snapshot: { host: { value: "5", measuredAt: ago(8) } } }), "--check", "--format=json");
  assert.equal(stale.status, 1);
  assert.match(rows(stale)[0].detail, /8\.0 days old, maxAgeDays 7.*scheduled --snapshot run is behind/);
  const root = sandbox({ doc: hostDoc(`5 (measured ${day(ago(1))})`), registry: HOST });
  fs.writeFileSync(storeOf(root), "{oops");
  assert.equal(cli(root, "--check").status, 3);
});

test("--help and a bad argument write nothing; exactly one mode is required", () => {
  const src = `We run ${M("three", "2")} servers.\n`;
  const root = sandbox({ doc: src });
  const file = path.join(root, "AGENTS.md");
  const before = fs.statSync(file).mtimeMs;
  const help = cli(root, "--help", "--write");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: /);
  for (const args of [["--wirte"], [], ["--check", "--write"]]) assert.equal(cli(root, ...args).status, 2, args.join(" "));
  assert.equal(doc(root), src);
  assert.equal(fs.statSync(file).mtimeMs, before);
});

test("--list names each entry and where it is shown, without running queries", () => {
  const root = sandbox({ doc: `We run ${M("three", "3")} servers.\n`, registry: { three: { ...THREE, run: "cat no-such-file" } } });
  const r = cli(root, "--list", "--format=json");
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), [{ name: "three", kind: "file", format: "int", uses: ["AGENTS.md:1"] }]);
});

test("scanFile reports 1-based lines and the span's current text", () => {
  assert.deepEqual(
    scanFile(`a\nWe run ${M("x", "4")}.\n`, "f.md").map(({ line, name, value, result }) => ({ line, name, value, result })),
    [{ line: 2, name: "x", value: "4", result: undefined }],
  );
});

test("--snapshot measures snapshot entries into the store, keeps old on failure", () => {
  const reg = {
    good: { run: "printf 7", kind: "snapshot", format: "int", maxAgeDays: 7 },
    bad: { run: "cat no-such-file", kind: "snapshot", format: "int", maxAgeDays: 7 },
  };
  const root = sandbox({ doc: "No markers.\n", registry: reg });
  const r = cli(root, "--snapshot", "--format=json");
  assert.equal(r.status, 1, "one failure => exit 1");
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.measured, ["good"]);
  assert.deepEqual(out.missing, ["bad"]);
  assert.equal(out.failed.length, 1);
  const store = JSON.parse(fs.readFileSync(storeOf(root), "utf8"));
  assert.equal(store.good.value, "7");
  assert.ok(Date.parse(store.good.measuredAt), "measuredAt is a date");
  assert.equal(store.bad, undefined, "a never-measured failure stays absent");
  // Second run: the good query now fails, the old value is kept with its date.
  const reg2 = { good: { ...reg.good, run: "cat no-such-file" } };
  fs.writeFileSync(path.join(root, "live-values.json"), JSON.stringify(reg2));
  const r2 = cli(root, "--snapshot", "--format=json");
  const out2 = JSON.parse(r2.stdout);
  assert.deepEqual(out2.kept, ["good"]);
  const store2 = JSON.parse(fs.readFileSync(storeOf(root), "utf8"));
  assert.equal(store2.good.value, "7", "old value kept");
});

test("--snapshot refuses a bad registry or store with exit 2 and writes nothing", () => {
  const root = sandbox({ doc: "x\n", registry: { bad: { run: "printf 1", kind: "snapshot", format: "int" } } });
  const r = cli(root, "--snapshot");
  assert.equal(r.status, 2, "maxAgeDays missing => usage");
  assert.equal(fs.existsSync(storeOf(root)), false);
  const root2 = sandbox({ doc: "x\n", registry: { good: { run: "printf 1", kind: "snapshot", format: "int", maxAgeDays: 7 } } });
  fs.writeFileSync(storeOf(root2), "{oops");
  assert.equal(cli(root2, "--snapshot").status, 2);
});

test("--snapshot mode is required exactly once, like the other modes", () => {
  const root = sandbox({ doc: "x\n" });
  assert.equal(cli(root, "--snapshot", "--check").status, 2);
  const help = cli(root, "--help");
  assert.match(help.stdout, /--snapshot/);
});

test("storeHealth: silent when kept or when nothing is a snapshot; one line per defect otherwise", () => {
  const reg = { host: HOST.host, other: { ...HOST.host, maxAgeDays: 30 } };
  const at = (days) => ({ value: "5", measuredAt: ago(days) });
  const health = ({ registry = reg, snapshot, timer = true }) => {
    const root = sandbox({ doc: "x\n", registry, snapshot });
    const prev = process.env.LIVE_VALUES_STORE;
    process.env.LIVE_VALUES_STORE = storeOf(root);
    try {
      return storeHealth({ root, timerEnabled: () => timer });
    } finally {
      if (prev === undefined) delete process.env.LIVE_VALUES_STORE;
      else process.env.LIVE_VALUES_STORE = prev;
    }
  };
  assert.deepEqual(health({ snapshot: { host: at(1), other: at(20) } }), [], "within each own maxAge");
  assert.deepEqual(health({ registry: { three: THREE }, timer: false }), [], "no snapshot entry: nothing to keep");
  assert.deepEqual(health({ registry: null, timer: false }), [], "no registry: nothing to keep");
  assert.match(health({ snapshot: { host: at(1), other: at(1) }, timer: false }).join(), /automatic snapshot refresh is NOT enabled/);
  assert.match(health({}).join(), /no snapshot store at/);
  const stale = health({ snapshot: { host: at(9) } });
  assert.equal(stale.length, 1);
  assert.match(stale[0], /host\(9d>7d\) other\(never measured\)/);
});

// ---- "source": "world" ------------------------------------------------------
const FOUR_WORLD = { run: "printf 4", kind: "file", format: "int", source: "world" };
// A registered name no doc shows is UNUSED (exit 1), so each box registers what its doc uses.
const worldBox = (doc) => sandbox({ doc, registry: { ...(doc.includes("live:three") ? { three: THREE } : {}), four: FOUR_WORLD } });

test("world drift prints a refresh line and exits 0; repo drift still exits 1", () => {
  const src = `A ${M("four", "9")} here.\n`;
  const root = worldBox(src);
  const r = cli(root, "--check");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /refresh four: doc "9", world "4" \(run --refresh-world\)/);
  assert.equal(doc(root), src, "--check wrote");
  const both = worldBox(`A ${M("four", "9")} and ${M("three", "2")}.\n`);
  const b = cli(both, "--check");
  assert.equal(b.status, 1);
  assert.match(b.stdout, /refresh four/);
  assert.match(b.stdout, /DRIFT .*three/);
});

test("--refresh-world rewrites only world-sourced spans and exits 0", () => {
  const root = worldBox(`A ${M("four", "9")} and ${M("three", "2")}.\n`);
  const r = cli(root, "--refresh-world");
  assert.equal(r.status, 1, "the repo drift left behind still fails the verdict");
  assert.equal(doc(root), `A ${M("four", "4")} and ${M("three", "2")}.\n`);
  const only = worldBox(`A ${M("four", "9")}.\n`);
  assert.equal(cli(only, "--refresh-world").status, 0);
  assert.equal(doc(only), `A ${M("four", "4")}.\n`);
  assert.equal(cli(only, "--check").status, 0);
});

test("--refresh-world is one mode, and source must be repo or world", () => {
  const root = worldBox(`A ${M("four", "4")}.\n`);
  assert.equal(cli(root, "--refresh-world", "--check").status, 2);
  for (const source of ["moon", 1]) {
    const bad = sandbox({ doc: `A ${M("four", "4")}.\n`, registry: { four: { ...FOUR_WORLD, source } } });
    assert.equal(cli(bad, "--check").status, 2, String(source));
  }
  const ok = sandbox({ doc: `A ${M("three", "3")}.\n`, registry: { three: { ...THREE, source: "repo" } } });
  assert.equal(cli(ok, "--check").status, 0);
});

// ---- a linked worktree shares the main checkout's store --------------------
// Retro row 57: data/live-snapshots.json is gitignored, so a linked worktree has
// no store of its own. The one store is the main checkout's: every worktree reads
// it and the scheduled --snapshot writes it there, never a second copy in the
// worktree (which would then shadow the main store for that tree).
const UNITS = { units: { run: "printf 5", kind: "snapshot", format: "int", maxAgeDays: 7 } };
const unitsDoc = (span) => `We see ${M("units", span)} units.\n`;

/** A committed repo with a snapshot store and a linked worktree of it. */
const linkedWorktree = ({ store = { units: { value: "5", measuredAt: ago(1) } } } = {}) => {
  const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  const main = sandbox({ doc: unitsDoc("5"), registry: UNITS });
  assert.equal(git(main, "init", "-q", "-b", "main").status, 0);
  assert.equal(git(main, "add", "AGENTS.md", "live-values.json").status, 0);
  assert.equal(git(main, "commit", "-q", "-m", "x").status, 0);
  const storeFile = path.join(main, "data", "live-snapshots.json");
  if (store) {
    fs.mkdirSync(path.dirname(storeFile));
    fs.writeFileSync(storeFile, JSON.stringify(store));
  }
  const wt = trackTemp(path.join(main, "..", `${path.basename(main)}-wt`));
  assert.equal(git(main, "worktree", "add", "-q", "-b", "w", wt).status, 0);
  // No store/root pins: the worktree resolves its own store, as a hook would.
  const env = isolatedChildEnv(null, { CLAUDE_CONFIG_ROOT: wt });
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env });
  return { main, wt, storeFile, run, own: path.join(wt, "data", "live-snapshots.json") };
};

test("a linked worktree reads the main checkout's snapshot store", () => {
  const measured = ago(1);
  const { wt, storeFile, run, own } = linkedWorktree({ store: { units: { value: "5", measuredAt: measured } } });

  // The engine names the store it used: the main checkout's, not the worktree's.
  const health = run("--store-health", "--format=json");
  assert.equal(JSON.parse(health.stdout).store, storeFile, health.stdout);

  // The undated span is judged against that store: its value and its date.
  const check = run("--check", "--format=json");
  assert.equal(rows(check)[0].result, "DRIFT", "without the store the span is MALFORMED");
  assert.equal(rows(check)[0].expected, `5 (measured ${day(measured)})`);
  assert.equal(run("--write").status, 0);
  assert.equal(fs.readFileSync(path.join(wt, "AGENTS.md"), "utf8"), unitsDoc(`5 (measured ${day(measured)})`));
  assert.equal(run("--check").status, 0);
  assert.equal(fs.existsSync(own), false, "a read created a store in the worktree");
});

test("--snapshot in a linked worktree writes the main checkout's store, not a second one", () => {
  const { storeFile, run, own } = linkedWorktree();
  const before = JSON.parse(fs.readFileSync(storeFile, "utf8")).units.measuredAt;
  assert.equal(run("--snapshot").status, 0);
  assert.equal(fs.existsSync(own), false, "--snapshot created a second store in the worktree");
  const after = JSON.parse(fs.readFileSync(storeFile, "utf8")).units;
  assert.notEqual(after.measuredAt, before, "--snapshot did not refresh the main store");
  assert.equal(after.measuredAt.slice(0, 10), day(ago(0)));
});

test("with the main store absent, a linked worktree keeps the no-store behaviour", () => {
  const { wt, run, own } = linkedWorktree({ store: null });
  assert.equal(JSON.parse(run("--store-health", "--format=json").stdout).store, own);
  const prev = process.env.LIVE_VALUES_STORE;
  delete process.env.LIVE_VALUES_STORE;
  try {
    const problems = storeHealth({ root: wt, timerEnabled: () => true });
    assert.equal(problems.length, 1);
    assert.ok(problems[0].includes(`no snapshot store at ${own}`), problems[0]);
  } finally {
    if (prev !== undefined) process.env.LIVE_VALUES_STORE = prev;
  }
  // No store: the dated-span rule applies, and nothing throws.
  const check = run("--check", "--format=json");
  assert.equal(check.status, 1, check.stdout + check.stderr);
  assert.equal(rows(check)[0].result, "MALFORMED");
  assert.doesNotMatch(check.stderr, /could not check/);
  assert.equal(fs.existsSync(own), false);
});
