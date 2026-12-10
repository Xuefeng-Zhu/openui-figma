export async function* replayTokens(
  trace: readonly (readonly [delay: number, chunk: string])[],
  signal: AbortSignal,
): AsyncGenerator<string> {
  for (const [delay, chunk] of trace) {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, delay);
      function finish() {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
      signal.addEventListener("abort", finish, { once: true });
    });
    if (signal.aborted) return;
    yield chunk;
  }
}
