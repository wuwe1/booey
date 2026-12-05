// The CLI's only way out. On macOS a pipe takes stdout writes asynchronously:
// process.exit right after console.log keeps what fit in the pipe buffer (64KB)
// and drops the rest, so a piped `booey run --json` arrived cut. Exit once
// stdout and stderr have flushed. lint/no-process-exit.grit holds cli/ to it.

/** Exit with `code` after everything written so far reached stdout and stderr. */
export function exit(code: number): Promise<never> {
  return new Promise(() => {
    let left = 2;
    const flushed = () => {
      if (--left === 0) process.exit(code);
    };
    process.stdout.write("", flushed);
    process.stderr.write("", flushed);
  });
}
