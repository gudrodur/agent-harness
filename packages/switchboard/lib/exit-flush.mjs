// Exit with a code once stdout and stderr have taken everything written to them.
//
// A pipe takes a write asynchronously, so process.exit() straight after a large
// write drops whatever the pipe has not yet accepted: a reader sees the first
// 64 KiB and the exit code of a run that printed more. An empty write's
// callback runs after every earlier write on that stream has been flushed.
// Every CLI here whose output can pass 64 KiB ends through this instead of a
// bare process.exit(). A stream that fails (the reader closed early) still
// lets the exit happen, with the code asked for.
export const exitAfterFlush = (code) => {
  process.exitCode = code;
  let pending = 2;
  const done = () => {
    pending -= 1;
    if (pending === 0) process.exit(code);
  };
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', () => {}); // a closed reader must not turn into a crash with another code
    stream.write('', done);
  }
};
