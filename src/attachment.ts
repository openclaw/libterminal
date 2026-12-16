import { abortedResult, ignoreCleanupFailure } from "./abort.js";
import type { TerminalStreamTarget } from "./stream.js";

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

export function disposeAttachmentListeners(
  registration: { dispose(): void } | undefined,
  completed: boolean,
): void {
  if (completed) {
    registration?.dispose();
    return;
  }
  try {
    registration?.dispose();
  } catch {
    // A failed or cancelled stream already has its outcome.
  }
}

export function streamAttachment(onEnd?: () => void) {
  return async function attachTerminalStream(
    target: TerminalStreamTarget,
    source: AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void> {
    const iterator = source[Symbol.asyncIterator]();
    let aborted: AbortWaiter | undefined;
    let completed = false;
    try {
      aborted = signal && new AbortWaiter(signal);
      for (;;) {
        if (signal?.aborted) {
          return;
        }
        const result = aborted
          ? await Promise.race([iterator.next(), aborted.next()])
          : await iterator.next();
        if (result === abortedResult || result.done) {
          completed = result !== abortedResult;
          if (completed) {
            onEnd?.();
          }
          return;
        }
        if (signal?.aborted) {
          return;
        }
        target.write(result.value);
      }
    } finally {
      if (!completed) {
        try {
          const returned = iterator.return?.();
          if (aborted) {
            await Promise.race([aborted.next(), returned]);
          } else if (signal) {
            // Listener installation failed. Start cleanup without blocking the setup error.
            void ignoreCleanupFailure(returned);
          } else {
            await returned;
          }
        } catch {
          // Incomplete streams have already failed or been aborted; preserve that outcome.
        }
      }
      disposeAttachmentListeners(aborted, completed);
    }
  };
}
