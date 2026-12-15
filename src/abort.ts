export const abortedResult = Symbol("aborted");

export async function waitForAbort<T>(
  operation: T | Promise<T>,
  signal?: AbortSignal,
): Promise<T | typeof abortedResult> {
  if (!signal) {
    return operation;
  }
  let abort!: () => void;
  // Scope the pending promise to this operation so settled reads can be collected.
  const aborted = new Promise<typeof abortedResult>((resolve) => {
    abort = () => resolve(abortedResult);
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener("abort", abort, { once: true });
    }
  });
  try {
    return await Promise.race([aborted, operation]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
