import { abortedResult, AbortWaiter, ignoreCleanupFailure } from "./abort.js";
import { AsyncByteQueue } from "./byte-queue.js";
import { byteCount, concatenateBytes, copyByteSuffix, fixedByteView } from "./bytes.js";
import { LibterminalError } from "./index.js";

export type TerminalStreamTarget = {
  write(bytes: Uint8Array): void;
};

export async function attachTerminalStream(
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
    try {
      aborted?.dispose();
    } catch (error) {
      if (completed) {
        throw error;
      }
    }
  }
}

export type SlowSubscriberPolicy = "disconnect" | "drop-oldest";

export type FanoutEvent =
  | {
      type: "subscriber-overflow";
      subscriberId: string;
      droppedBytes: number;
      policy: SlowSubscriberPolicy;
    }
  | {
      type: "subscriber-closed";
      subscriberId: string;
      reason?: string;
    };

export type TerminalSubscription = AsyncIterable<Uint8Array> & {
  readonly id: string;
  close(reason?: string): void;
};

export class BoundedReplayBuffer {
  readonly maxBytes: number;
  private chunks: Uint8Array[] = [];
  private storedBytes = 0;

  constructor(maxBytes = 512 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("maxBytes must be a non-negative safe integer");
    }
    this.maxBytes = maxBytes;
    Object.defineProperty(this, "maxBytes", { writable: false, configurable: false });
  }

  get byteLength(): number {
    return this.storedBytes;
  }

  append(bytes: Uint8Array): void {
    const length = byteCount(bytes);
    if (length === 0 || this.maxBytes === 0) {
      return;
    }
    // Buffer.slice() aliases its source; always take ownership of retained bytes.
    const chunk = copyByteSuffix(bytes, length, this.maxBytes);
    this.chunks.push(chunk);
    this.storedBytes += chunk.byteLength;
    this.trim();
  }

  snapshot(): Uint8Array[] {
    return this.chunks.map((chunk) => chunk.slice());
  }

  clear(): void {
    this.chunks = [];
    this.storedBytes = 0;
  }

  private trim(): void {
    let removedChunks = 0;
    while (this.storedBytes > this.maxBytes) {
      const chunk = this.chunks[removedChunks];
      const excess = this.storedBytes - this.maxBytes;
      if (excess >= chunk.byteLength) {
        removedChunks += 1;
        this.storedBytes -= chunk.byteLength;
      } else {
        this.chunks[removedChunks] = chunk.slice(excess);
        this.storedBytes -= excess;
      }
    }
    if (removedChunks > 0) {
      this.chunks.splice(0, removedChunks);
    }
  }
}

export type TerminalFanoutOptions = {
  replayBytes?: number;
  subscriberBufferBytes?: number;
  slowSubscriberPolicy?: SlowSubscriberPolicy;
  onEvent?: (event: FanoutEvent) => void;
};

export class TerminalFanout {
  private readonly replay: BoundedReplayBuffer;
  private readonly subscriberBufferBytes: number;
  private readonly slowSubscriberPolicy: SlowSubscriberPolicy;
  private readonly onEvent?: (event: FanoutEvent) => void;
  private readonly subscribers = new Map<string, AsyncByteQueue>();
  private closed = false;

  constructor(options?: TerminalFanoutOptions) {
    this.replay = new BoundedReplayBuffer(options?.replayBytes);
    this.subscriberBufferBytes = options?.subscriberBufferBytes ?? 1024 * 1024;
    if (!Number.isSafeInteger(this.subscriberBufferBytes) || this.subscriberBufferBytes < 1) {
      throw new RangeError("subscriberBufferBytes must be a positive safe integer");
    }
    this.slowSubscriberPolicy = options?.slowSubscriberPolicy ?? "disconnect";
    this.onEvent = options?.onEvent;
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  publish(bytes: Uint8Array): void {
    if (this.closed) {
      return;
    }
    const length = byteCount(bytes);
    if (length === 0) {
      return;
    }
    const view = fixedByteView(bytes, length);
    this.replay.append(view);
    // Finish queue mutations before callbacks can publish again or replace subscribers.
    const subscribers = [...this.subscribers];
    const events: FanoutEvent[] = [];
    for (const [subscriberId, subscriber] of subscribers) {
      const droppedBytes = subscriber.enqueue(view, this.slowSubscriberPolicy);
      if (droppedBytes === 0) {
        continue;
      }
      events.push({
        type: "subscriber-overflow",
        subscriberId,
        droppedBytes,
        policy: this.slowSubscriberPolicy,
      });
      if (this.slowSubscriberPolicy === "disconnect") {
        const closed = this.removeSubscriber(
          subscriberId,
          subscriber,
          "subscriber buffer overflow",
        );
        if (closed) {
          events.push(closed);
        }
      }
    }
    this.notify(events);
  }

  private assertCanSubscribe(id: string): void {
    if (this.closed) {
      throw new LibterminalError("transport_closed", "terminal fanout is closed");
    }
    if (this.subscribers.has(id)) {
      throw new Error(`terminal subscriber ${id} already exists`);
    }
  }

  subscribe(id: string, options?: { replay?: boolean }): TerminalSubscription {
    this.assertCanSubscribe(id);
    const replay = options?.replay !== false;
    this.assertCanSubscribe(id);
    const subscriber = new AsyncByteQueue(this.subscriberBufferBytes);
    if (replay) {
      for (const chunk of this.replay.snapshot()) {
        subscriber.enqueue(chunk, "drop-oldest");
      }
    }

    this.subscribers.set(id, subscriber);
    return {
      id,
      [Symbol.asyncIterator]: () => subscriber,
      close: (reason?: string) => {
        const event = this.removeSubscriber(id, subscriber, reason);
        if (event) {
          this.notify([event]);
        }
      },
    };
  }

  close(reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const events: FanoutEvent[] = [];
    for (const [subscriberId, subscriber] of this.subscribers) {
      const event = this.removeSubscriber(subscriberId, subscriber, reason);
      if (event) {
        events.push(event);
      }
    }
    this.replay.clear();
    this.notify(events);
  }

  private removeSubscriber(
    id: string,
    subscriber: AsyncByteQueue,
    reason?: string,
  ): FanoutEvent | undefined {
    if (this.subscribers.get(id) !== subscriber) {
      return undefined;
    }
    this.subscribers.delete(id);
    subscriber.close();
    return { type: "subscriber-closed", subscriberId: id, reason };
  }

  private notify(events: FanoutEvent[]): void {
    let failed = false;
    let failure: unknown;
    for (const event of events) {
      try {
        this.onEvent?.(event);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) {
      throw failure;
    }
  }
}

const maxTimerDelay = 2_147_483_647;

export type BatchPublisherOptions = {
  maxBatchBytes?: number;
  flushIntervalMs?: number;
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
};

async function runPublisherAction(
  action: () => Promise<void>,
  onFailure: (error: unknown) => void,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    onFailure(error);
  }
}

const shortTimerGroup = Symbol("shortTimerGroup");
const armShortTimer = Symbol("armShortTimer");

export class BatchPublisher {
  private readonly sink: (bytes: Uint8Array) => Promise<void>;
  private readonly maxBatchBytes: number;
  private readonly flushIntervalMs: number;
  private readonly onError?: (error: unknown) => void;
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private [shortTimerGroup]?: { handles: Set<ReturnType<typeof setTimeout>>; fired: boolean };
  private pending: Promise<void> = Promise.resolve();
  private stopFlush?: Promise<void>;
  private failureReported = false;
  private stopped = false;
  private abortSignal?: AbortSignal;
  private abortHandler?: () => void;

  constructor(sink: (bytes: Uint8Array) => Promise<void>, options?: BatchPublisherOptions) {
    this.sink = sink;
    this.maxBatchBytes = options?.maxBatchBytes ?? 64 * 1024;
    this.flushIntervalMs = options?.flushIntervalMs ?? 40;
    this.onError = options?.onError;
    if (!Number.isSafeInteger(this.maxBatchBytes) || this.maxBatchBytes < 1) {
      throw new RangeError("maxBatchBytes must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.flushIntervalMs) || this.flushIntervalMs < 0) {
      throw new RangeError("flushIntervalMs must be a non-negative safe integer");
    }
    const signal = options?.signal;
    if (signal?.aborted) {
      this.stopped = true;
      return;
    }
    if (!signal) {
      return;
    }
    const abort = () =>
      void runPublisherAction(
        () => this.stop(),
        (error) => this.reportFailure(error),
      );
    try {
      signal.addEventListener("abort", abort, { once: true });
      if (!this.stopped && signal.aborted) {
        this.stopped = true;
      }
    } catch (error) {
      try {
        signal.removeEventListener("abort", abort);
      } catch {
        // Preserve the registration error after attempting to release the listener.
      }
      throw error;
    }
    if (this.stopped) {
      signal.removeEventListener("abort", abort);
      return;
    }
    this.abortSignal = signal;
    this.abortHandler = abort;
  }

  write(bytes: Uint8Array): void {
    if (this.stopped || byteCount(bytes) === 0) {
      return;
    }
    const chunk = new Uint8Array(bytes);
    this.chunks.push(chunk);
    this.bytes += chunk.byteLength;
    if (this.bytes >= this.maxBatchBytes) {
      void runPublisherAction(
        () => this.flush(),
        (error) => this.reportFailure(error),
      );
      return;
    }
    if (this.timer !== undefined || this[shortTimerGroup]?.handles.size) {
      return;
    }
    const interval = this.flushIntervalMs;
    if (interval <= maxTimerDelay) {
      this[armShortTimer](interval);
      return;
    }

    const flush = () => {
      this.timer = undefined;
      void runPublisherAction(
        () => this.flush(),
        (error) => this.reportFailure(error),
      );
    };
    const batch = this.chunks;
    // Host timers accept a signed 32-bit delay. Recheck elapsed time after each slice.
    let started: number;
    const arm = (delay: number) => {
      const previous = this.timer;
      const next = setTimeout(checkDeadline, delay);
      if (this.chunks !== batch || this.timer !== previous) {
        clearTimeout(next);
        return false;
      }
      this.timer = next;
      return true;
    };
    const checkDeadline = () => {
      try {
        const remaining = interval - (performance.now() - started);
        // Reading an instrumented clock can flush this batch and start another.
        if (this.chunks !== batch) {
          return;
        }
        if (remaining <= 0) {
          flush();
        } else {
          arm(Math.min(maxTimerDelay, Math.ceil(remaining)));
        }
      } catch (error) {
        if (this.chunks === batch) {
          this.clearTimer();
        }
        this.reportFailure(error);
      }
    };
    // Give a reentrant stop or flush a handle it can cancel during the first clock read.
    if (!arm(maxTimerDelay)) {
      return;
    }
    try {
      started = performance.now();
    } catch (error) {
      if (this.chunks === batch) {
        this.clearTimer();
      }
      throw error;
    }
  }

  private [armShortTimer](interval: number): void {
    // Reentrant registrations can reach the host in either order.
    const batch = this.chunks;
    const group = (this[shortTimerGroup] ??= { handles: new Set(), fired: false });
    let handle: ReturnType<typeof setTimeout> | undefined;
    let delivered = false;
    handle = setTimeout(() => {
      delivered = true;
      if (this[shortTimerGroup] !== group || group.fired) {
        return;
      }
      group.fired = true;
      if (handle !== undefined) {
        group.handles.delete(handle);
      }
      void runPublisherAction(
        () => {
          this.clearTimer();
          return this.chunks === batch ? this.flush() : Promise.resolve();
        },
        (error) => this.reportFailure(error),
      );
    }, interval);
    if (!delivered) {
      if (this[shortTimerGroup] === group && !group.fired) {
        group.handles.add(handle);
      } else {
        clearTimeout(handle);
      }
    }
  }

  async flush(): Promise<void> {
    this.clearTimer();
    if (this.chunks.length === 0) {
      await this.pending;
      return;
    }

    const batch = concatenateBytes(this.chunks, this.bytes);
    this.chunks = [];
    this.bytes = 0;
    this.pending = this.pending
      .then(() => this.sink(batch))
      .catch((error: unknown) => {
        this.stopped = true;
        this.dropBufferedChunks();
        try {
          this.detachAbort();
        } catch {
          // A later stop can retry removal. Keep the sink rejection on the pending batch.
        }
        throw error;
      });
    await this.pending;
  }

  async stop(): Promise<void> {
    if (!this.stopped) {
      this.stopped = true;
      // An overridden flush or a listener remover may reenter stop().
      let resolveFlush!: (result: Promise<void>) => void;
      let rejectFlush!: (error: unknown) => void;
      this.stopFlush = new Promise<void>((resolve, reject) => {
        resolveFlush = resolve;
        rejectFlush = reject;
      });
      try {
        resolveFlush(this.flush());
      } catch (error) {
        rejectFlush(error);
      }
    }
    try {
      this.detachAbort();
    } finally {
      try {
        await (this.stopFlush ?? this.pending);
      } finally {
        // A deferred flush can use the deadline until it settles.
        if (this.flushIntervalMs > maxTimerDelay) {
          this.clearTimer();
        }
      }
    }
  }

  private reportFailure(error: unknown): void {
    if (this.failureReported) {
      return;
    }
    this.failureReported = true;
    this.onError?.(error);
  }

  private dropBufferedChunks(): void {
    this.chunks = [];
    this.bytes = 0;
    this.clearTimer();
  }

  private clearTimer(): void {
    const group = this[shortTimerGroup];
    if (group) {
      for (const handle of group.handles) {
        clearTimeout(handle);
        group.handles.delete(handle);
      }
      if (this[shortTimerGroup] === group) {
        this[shortTimerGroup] = undefined;
      }
      return;
    }
    if (this.timer === undefined) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private detachAbort(): void {
    const signal = this.abortSignal;
    const handler = this.abortHandler;
    if (!signal || !handler) {
      return;
    }
    this.abortSignal = undefined;
    this.abortHandler = undefined;
    try {
      signal.removeEventListener("abort", handler);
    } catch (error) {
      this.abortSignal = signal;
      this.abortHandler = handler;
      throw error;
    }
  }
}
