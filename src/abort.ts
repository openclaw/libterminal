export const abortedResult = Symbol("aborted");

export async function ignoreCleanupFailure(returned: Promise<unknown> | undefined): Promise<void> {
  try {
    await returned;
  } catch {
    // The caller has already failed or completed cancellation.
  }
}

// One sequential consumer per waiter. Each operation replaces the previous resolver.
export class AbortWaiter {
  private wake?: () => void;
  private readonly abort = () => this.wake?.();

  constructor(private readonly signal: AbortSignal) {
    try {
      signal.addEventListener("abort", this.abort, { once: true });
    } catch (error) {
      try {
        signal.removeEventListener("abort", this.abort);
      } catch {
        // A custom signal can install its listener before throwing.
      }
      throw error;
    }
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
