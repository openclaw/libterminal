export const abortedResult = Symbol("aborted");

// One sequential consumer per waiter. Each operation replaces the previous resolver.
export class AbortWaiter {
  private wake?: () => void;
  private readonly abort = () => this.wake?.();

  constructor(private readonly signal: AbortSignal) {
    signal.addEventListener("abort", this.abort, { once: true });
  }

  next(): Promise<typeof abortedResult> {
    return new Promise((resolve) => {
      this.wake = () => resolve(abortedResult);
      if (this.signal.aborted) {
        this.wake();
      }
    });
  }

  dispose(): void {
    this.signal.removeEventListener("abort", this.abort);
    this.wake = undefined;
  }
}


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
