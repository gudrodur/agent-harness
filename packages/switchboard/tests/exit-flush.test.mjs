// lib/exit-flush.mjs: exit with a code after stdout and stderr took everything.
//
// A pipe takes a write asynchronously, so a bare process.exit() straight after
// a large write drops whatever the pipe has not yet accepted: the reader sees
// 65536 bytes and exit 0. The readers here attach late and read in small
// chunks, so the child always meets a full pipe.
//
// Run: node --import ./tests/helpers/isolate-setup.mjs --test tests/exit-flush.test.mjs
import './helpers/isolate-setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isolatedEnv } from './helpers/isolate-env.mjs';

const MOD = new URL('../lib/exit-flush.mjs', import.meta.url).href;
const SIZE = 300_000;

const runChild = (code, { lateMs = 400, abandon = false } = {}) => new Promise((resolve) => {
  const src = `import { exitAfterFlush } from ${JSON.stringify(MOD)};
process.stdout.write('o'.repeat(${SIZE}));
process.stderr.write('e'.repeat(${SIZE}));
exitAfterFlush(${code});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { env: isolatedEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const got = { out: 0, err: 0 };
  child.stdout.pause();
  child.stderr.pause();
  setTimeout(() => {
    if (abandon) {
      // The reader goes away: the write fails, and the exit code must still win.
      child.stdout.destroy();
      child.stderr.destroy();
      return;
    }
    child.stdout.on('data', (d) => { got.out += d.length; });
    child.stderr.on('data', (d) => { got.err += d.length; });
    child.stdout.resume();
    child.stderr.resume();
  }, lateMs);
  const guard = setTimeout(() => { child.kill('SIGKILL'); }, 20_000);
  child.on('close', (status, signal) => { clearTimeout(guard); resolve({ status, signal, ...got }); });
});

test('exitAfterFlush: both streams arrive whole through pipes read late, and the code is kept', async () => {
  const r = await runChild(3);
  assert.equal(r.status, 3, `signal ${r.signal}`);
  assert.equal(r.out, SIZE, 'stdout');
  assert.equal(r.err, SIZE, 'stderr');
});

test('exitAfterFlush: a reader that went away does not hang the exit or change its code', async () => {
  const r = await runChild(75, { abandon: true });
  assert.equal(r.status, 75, `signal ${r.signal}`);
});
