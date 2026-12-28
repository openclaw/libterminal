import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { ByteChunks } from "../src/byte-queue.js";
import { BatchPublisher, BoundedReplayBuffer, TerminalFanout } from "../src/stream.js";
import {
  collectTerminalOutput,
  terminalBytes as bytes,
  terminalText as text,
} from "../src/testing.js";

describe("ByteChunks", () => {
  it.each([5, 6])("releases entries before compacting a queue of %i chunks", (length) => {
    const queue = new ByteChunks();
    const chunks = Array.from({ length }, (_, index) => Uint8Array.of(index));
    for (const chunk of chunks) {
      queue.push(chunk);
    }

    const storage = (): unknown => Reflect.get(queue, "chunks");
    const original = storage();
    const half = Math.ceil(length / 2);
    for (let consumed = 1; consumed <= half; consumed++) {
      expect(queue.shift()).toBe(chunks[consumed - 1]);
      expect(original).toEqual(
        chunks.map((chunk, index) => (index < consumed ? undefined : chunk)),
      );
      if (consumed < half) {
        expect(storage()).toBe(original);
      }
    }
    expect(storage()).not.toBe(original);
    expect(storage()).toEqual(chunks.slice(half));
    expect(queue.byteLength).toBe(length - half);
  });

  it.each([9, 8, 7])("retains the bounded backing store after trimming to %i bytes", (limit) => {
    const queue = new ByteChunks();
    const input = Uint8Array.from({ length: 16 }, (_, index) => index);
    queue.push(input);
    for (const size of [15, 9, 8, 7]) {
      queue.trimReplay(size);
      if (size === limit) {
        break;
      }
    }

    const output = queue.shift();
    const backingSize = limit > 8 ? 16 : 8;
    expect(output).toEqual(input.subarray(16 - limit));
    expect(output?.buffer === input.buffer).toBe(limit > 8);
    expect(output?.buffer.byteLength).toBe(backingSize);
    expect(output?.byteOffset).toBe(backingSize - limit);
  });

  it("copies the retained suffix after dropping a whole chunk", () => {
    const queue = new ByteChunks();
    const middle = Uint8Array.from({ length: 16 }, (_, index) => index);
    const last = Uint8Array.of(42);
    queue.push(Uint8Array.of(0));
    queue.push(middle);
    queue.push(last);

    queue.trimReplay(9);

    const retained = queue.shift();
    expect(retained).toEqual(middle.subarray(8));
    expect(retained?.buffer.byteLength).toBe(8);
    expect(queue.shift()).toEqual(last);
  });
});

describe("BoundedReplayBuffer", () => {
  it("keeps its validated capacity for the lifetime of the buffer", () => {
    const replay = new BoundedReplayBuffer(2);
    replay.append(Uint8Array.of(1));
    expect(Reflect.set(replay, "maxBytes", 10)).toBe(false);
    expect(Reflect.defineProperty(replay, "maxBytes", { value: 0 })).toBe(false);
    replay.append(Uint8Array.of(2, 3));
    expect(replay.maxBytes).toBe(2);
    expect(replay.byteLength).toBe(2);
    expect(replay.snapshot()).toEqual([Uint8Array.of(2, 3)]);
  });

  it("selects the retained suffix from the backing bytes", () => {
    const replay = new BoundedReplayBuffer(2);
    const chunk = Uint8Array.of(9, 1, 2, 3, 4).subarray(1);
    Object.defineProperty(chunk, "subarray", { value: () => Uint8Array.of(99) });
    replay.append(chunk);
    expect(replay.snapshot()).toEqual([Uint8Array.of(3, 4)]);
  });

  it("retains the same suffix across every partition of a short byte stream", () => {
    const input = Uint8Array.of(0, 1, 2, 253, 254, 255);
    for (let capacity = 0; capacity <= input.length + 1; capacity++) {
      for (let cuts = 0; cuts < 1 << (input.length - 1); cuts++) {
        const replay = new BoundedReplayBuffer(capacity);
        let start = 0;
        for (let end = 1; end <= input.length; end++) {
          if (end === input.length || (cuts & (1 << (end - 1))) !== 0) {
            const chunk = Buffer.from(input.subarray(start, end));
            replay.append(chunk);
            chunk.fill(42);
            const snapshot = replay.snapshot();
            expect(Buffer.concat(snapshot)).toEqual(
              Buffer.from(input.subarray(Math.max(0, end - capacity), end)),
            );
            expect(replay.byteLength).toBe(Math.min(capacity, end));
            for (const retained of snapshot) {
              retained.fill(99);
            }
            start = end;
          }
        }
      }
    }
  });

  it.each([4, 6, 8])("owns Buffer input and snapshots with a %i-byte limit", (limit) => {
    const replay = new BoundedReplayBuffer(limit);
    const source = Buffer.from("_abcdef_").subarray(1, 7);
    const expected = "abcdef".slice(-limit);
    replay.append(source);
    source.fill(120);
    expect(text(replay.snapshot())).toBe(expected);

    replay.snapshot()[0].fill(121);
    expect(text(replay.snapshot())).toBe(expected);

    replay.append(bytes("gh"));
    expect(text(replay.snapshot())).toBe(`${expected}gh`.slice(-limit));
  });

  it("retains only the newest bounded output", () => {
    const replay = new BoundedReplayBuffer(5);
    replay.append(bytes("abc"));
    replay.append(bytes("def"));
    expect(text(replay.snapshot())).toBe("bcdef");
    replay.append(bytes("123456"));
    expect(text(replay.snapshot())).toBe("23456");
  });

  it("keeps chunk boundaries and independent snapshots while the oldest chunk shrinks", () => {
    const replay = new BoundedReplayBuffer(16);
    replay.append(bytes("abcdefghijklmnop"));
    const digits = Array.from("0123456789");
    const parts = () => replay.snapshot().map((chunk) => text([chunk]));
    for (const letter of digits) {
      replay.append(bytes(letter));
      const snapshot = replay.snapshot();
      expect(snapshot[0].buffer.byteLength).toBe(snapshot[0].byteLength);
      snapshot[0].fill(0);
    }
    expect(parts()).toEqual(["klmnop", ...digits]);
    replay.append(bytes("abcdefgh"));
    expect(parts()).toEqual([...digits.slice(2), "abcdefgh"]);
    replay.clear();
    expect(replay.byteLength).toBe(0);
    expect(replay.snapshot()).toEqual([]);
    replay.append(bytes("after"));
    expect(replay.snapshot()).toEqual([bytes("after")]);
  });

  it("trims a large fragmented buffer", () => {
    const limit = 100_000;
    const replay = new BoundedReplayBuffer(limit);
    for (let index = 0; index < limit; index += 1) {
      replay.append(new Uint8Array([index % 256]));
    }

    expect(replay.byteLength).toBe(limit);
    const fragments = replay.snapshot();
    expect(fragments).toHaveLength(limit);
    expect(
      fragments.findIndex((chunk, index) => chunk.byteLength !== 1 || chunk[0] !== index % 256),
    ).toBe(-1);

    replay.append(new Uint8Array(limit).fill(42));
    expect(replay.byteLength).toBe(limit);
    expect(replay.snapshot()).toHaveLength(1);
    expect(replay.snapshot()[0]).toEqual(new Uint8Array(limit).fill(42));
  });
});

describe("TerminalFanout", () => {
  it("leaves the subscriber ID available when reading replay fails", () => {
    const fanout = new TerminalFanout();
    const failure = new Error("replay option failed");
    expect(() =>
      fanout.subscribe("client", {
        get replay(): boolean {
          throw failure;
        },
      }),
    ).toThrow(failure);
    expect(fanout.subscriberCount).toBe(0);
    fanout.subscribe("client").close();
  });

  it("preserves close and nested subscribers created while reading replay", async () => {
    const closed = new TerminalFanout();
    expect(() =>
      closed.subscribe("client", {
        get replay() {
          closed.close();
          return true;
        },
      }),
    ).toThrow("terminal fanout is closed");
    expect(closed.subscriberCount).toBe(0);

    const fanout = new TerminalFanout();
    let nested: ReturnType<typeof fanout.subscribe> | undefined;
    expect(() =>
      fanout.subscribe("client", {
        get replay() {
          nested = fanout.subscribe("client");
          return true;
        },
      }),
    ).toThrow("already exists");
    expect(fanout.subscriberCount).toBe(1);
    fanout.publish(Uint8Array.of(7));
    fanout.close();
    expect(await collectTerminalOutput(nested!)).toEqual([Uint8Array.of(7)]);
  });

  it.each(["drop-oldest", "disconnect"] as const)(
    "uses actual bytes for %s overflow",
    async (policy) => {
      const onEvent = vi.fn();
      const fanout = new TerminalFanout({
        replayBytes: 0,
        subscriberBufferBytes: 2,
        slowSubscriberPolicy: policy,
        onEvent,
      });
      const iterator = fanout.subscribe("slow")[Symbol.asyncIterator]();
      const chunk = Uint8Array.of(1, 2, 3, 4);
      Object.defineProperty(chunk, "byteLength", { value: 1 });
      fanout.publish(chunk);
      expect(onEvent).toHaveBeenCalledWith({
        type: "subscriber-overflow",
        subscriberId: "slow",
        policy,
        droppedBytes: policy === "disconnect" ? 4 : 2,
      });
      if (policy === "disconnect") {
        expect((await iterator.next()).done).toBe(true);
      } else {
        expect((await iterator.next()).value).toEqual(Uint8Array.of(3, 4));
      }
    },
  );

  it("drops whole queued chunks and reports their exact byte counts", async () => {
    const dropped: number[] = [];
    const fanout = new TerminalFanout({
      replayBytes: 0,
      subscriberBufferBytes: 5,
      slowSubscriberPolicy: "drop-oldest",
      onEvent: (event) => {
        if (event.type === "subscriber-overflow") {
          dropped.push(event.droppedBytes);
        }
      },
    });
    const subscriber = fanout.subscribe("viewer");
    for (const chunk of ["ab", "cd", "e", "fg", "hij"]) {
      fanout.publish(bytes(chunk));
    }
    fanout.close();
    const chunks: Uint8Array[] = [];
    for await (const chunk of subscriber) {
      chunks.push(chunk);
    }
    expect(chunks.map((chunk) => text([chunk]))).toEqual(["fg", "hij"]);
    expect(dropped).toEqual([2, 3]);
  });

  it.each([
    { input: ["aa", "b", "cc"], expected: ["b", "cc"] },
    { input: ["abcdefgh", "i"], expected: ["i"] },
    { input: ["a", "bcdefg"], expected: ["defg"] },
    { input: ["aa", "bb", "cc"], expected: ["bb", "cc"] },
  ])("seeds a smaller subscriber queue from $input", async ({ input, expected }) => {
    const onEvent = vi.fn();
    const fanout = new TerminalFanout({ replayBytes: 8, subscriberBufferBytes: 4, onEvent });
    for (const chunk of input) {
      fanout.publish(bytes(chunk));
    }
    const viewer = fanout.subscribe("viewer");
    expect(onEvent).not.toHaveBeenCalled();
    fanout.close();
    expect(await collectTerminalOutput(viewer)).toEqual(expected.map(bytes));
  });

  it("isolates replay copies across subscribers and later reconnects", async () => {
    const fanout = new TerminalFanout({ replayBytes: 5, subscriberBufferBytes: 3 });
    fanout.publish(bytes("abcd"));
    fanout.publish(bytes("ef"));
    const first = fanout.subscribe("one")[Symbol.asyncIterator]();
    const second = fanout.subscribe("two");
    const received = await first.next();
    expect(received.value).toEqual(bytes("ef"));
    received.value.fill(0);
    const third = fanout.subscribe("three");
    fanout.publish(bytes("g"));
    fanout.close();
    for (const viewer of [second, third]) {
      expect(await collectTerminalOutput(viewer)).toEqual([bytes("ef"), bytes("g")]);
    }
  });

  it("preserves replay and live order through repeated eviction, reads and close", async () => {
    const fanout = new TerminalFanout({
      replayBytes: 32,
      subscriberBufferBytes: 32,
      slowSubscriberPolicy: "drop-oldest",
    });
    const live = fanout.subscribe("live")[Symbol.asyncIterator]();
    for (let index = 0; index < 256; index++) {
      fanout.publish(Uint8Array.of(index));
      if (index % 2 === 1 && index >= 31) {
        expect(await live.next()).toEqual({ done: false, value: Uint8Array.of(index - 31) });
      }
    }
    const replay = fanout.subscribe("replay");
    fanout.close();
    const expected = Array.from({ length: 32 }, (_, index) => Uint8Array.of(index + 224));
    expect(await collectTerminalOutput(replay)).toEqual(expected);
    for (const value of expected.slice(1)) {
      expect(await live.next()).toEqual({ done: false, value });
    }
    expect((await live.next()).done).toBe(true);
  });

  it.each(["queued", "waiting", "overflow"])(
    "isolates Buffer input, subscribers, and replay for %s delivery",
    async (mode) => {
      const fanout = new TerminalFanout({
        subscriberBufferBytes: mode === "overflow" ? 3 : 4,
        slowSubscriberPolicy: "drop-oldest",
      });
      const first = fanout.subscribe("first")[Symbol.asyncIterator]();
      const second = fanout.subscribe("second")[Symbol.asyncIterator]();
      const waiting = mode === "waiting" ? first.next() : undefined;
      const source = Buffer.from("_safe_").subarray(1, 5);
      fanout.publish(source);
      source.fill(120);

      const expected = mode === "overflow" ? "afe" : "safe";
      const received = await (waiting ?? first.next());
      expect(received.value).toEqual(bytes(expected));
      received.value.fill(121);
      expect((await second.next()).value).toEqual(bytes(expected));
      const replay = fanout.subscribe("replay")[Symbol.asyncIterator]();
      expect((await replay.next()).value).toEqual(bytes(expected));
      fanout.close();
    },
  );

  it("does not let an old handle close a replacement with the same id", async () => {
    const fanout = new TerminalFanout();
    const old = fanout.subscribe("viewer");
    old.close();
    const replacement = fanout.subscribe("viewer");

    old.close();
    expect(fanout.subscriberCount).toBe(1);
    fanout.publish(bytes("live"));
    expect((await replacement[Symbol.asyncIterator]().next()).value).toEqual(bytes("live"));
    replacement.close();
    expect(fanout.subscriberCount).toBe(0);
  });

  it("preserves a replacement created by the overflow callback", () => {
    const fanout = new TerminalFanout({
      replayBytes: 0,
      subscriberBufferBytes: 4,
      onEvent: (event) => {
        if (event.type === "subscriber-overflow") {
          old.close();
          fanout.subscribe("viewer");
        }
      },
    });
    const old = fanout.subscribe("viewer");
    fanout.publish(bytes("1234"));
    fanout.publish(bytes("5"));

    expect(fanout.subscriberCount).toBe(1);
    fanout.close();
  });

  it("does not publish an oversized chunk to reentrant replacements", async () => {
    let overflows = 0;
    const fanout = new TerminalFanout({
      replayBytes: 0,
      subscriberBufferBytes: 4,
      onEvent: (event) => {
        if (event.type === "subscriber-overflow") {
          expect(++overflows).toBe(1);
          subscription.close();
          subscription = fanout.subscribe("viewer", { replay: false });
        }
      },
    });
    let subscription = fanout.subscribe("viewer");

    fanout.publish(bytes("12345"));
    expect(overflows).toBe(1);
    expect(fanout.subscriberCount).toBe(1);
    fanout.publish(bytes("ok"));
    expect((await subscription[Symbol.asyncIterator]().next()).value).toEqual(bytes("ok"));
    fanout.close();
  });

  it("replays output and fans out new chunks", async () => {
    const fanout = new TerminalFanout({ replayBytes: 8, subscriberBufferBytes: 8 });
    fanout.publish(bytes("before"));
    const subscription = fanout.subscribe("viewer");
    const iterator = subscription[Symbol.asyncIterator]();
    expect(new TextDecoder().decode((await iterator.next()).value)).toBe("before");
    fanout.publish(bytes("after"));
    expect(new TextDecoder().decode((await iterator.next()).value)).toBe("after");
    subscription.close();
    expect((await iterator.next()).done).toBe(true);
  });

  it("preserves publication order when an overflow callback publishes again", async () => {
    const fanout = new TerminalFanout({
      replayBytes: 0,
      subscriberBufferBytes: 4,
      onEvent: (event) => {
        if (event.type === "subscriber-overflow") {
          slow.close();
          fanout.publish(bytes("b"));
        }
      },
    });
    const slow = fanout.subscribe("slow");
    const fast = fanout.subscribe("fast")[Symbol.asyncIterator]();
    fanout.publish(bytes("1234"));
    await fast.next();

    fanout.publish(bytes("a"));

    expect((await fast.next()).value).toEqual(bytes("a"));
    expect((await fast.next()).value).toEqual(bytes("b"));
    fanout.close();
  });

  it("finishes publication when an overflow callback throws", async () => {
    const failure = new Error("overflow callback failed");
    const fanout = new TerminalFanout({
      replayBytes: 0,
      subscriberBufferBytes: 4,
      onEvent: (event) => {
        if (event.type === "subscriber-overflow") {
          throw failure;
        }
      },
    });
    const slow = fanout.subscribe("slow")[Symbol.asyncIterator]();
    const fast = fanout.subscribe("fast")[Symbol.asyncIterator]();
    fanout.publish(bytes("1234"));
    await fast.next();

    expect(() => fanout.publish(bytes("5"))).toThrow(failure);

    expect(fanout.subscriberCount).toBe(1);
    expect((await fast.next()).value).toEqual(bytes("5"));
    expect((await slow.next()).value).toEqual(bytes("1234"));
    expect((await slow.next()).done).toBe(true);
    fanout.close();
  });

  it("closes every subscriber before propagating a callback failure", async () => {
    const failure = new Error("first close callback failed");
    const notified: string[] = [];
    const fanout = new TerminalFanout({
      onEvent: (event) => {
        notified.push(event.subscriberId);
        throw notified.length === 1 ? failure : new Error("later callback failed");
      },
    });
    const first = fanout.subscribe("first")[Symbol.asyncIterator]();
    const second = fanout.subscribe("second")[Symbol.asyncIterator]();
    const pending = [first.next(), second.next()];

    expect(() => fanout.close()).toThrow(failure);

    expect(fanout.subscriberCount).toBe(0);
    expect(notified).toEqual(["first", "second"]);
    expect((await Promise.all(pending)).every((result) => result.done)).toBe(true);
    expect(() => fanout.close()).not.toThrow();
  });

  it("disconnects slow subscribers without affecting other subscribers", async () => {
    const events: string[] = [];
    const fanout = new TerminalFanout({
      replayBytes: 0,
      subscriberBufferBytes: 4,
      slowSubscriberPolicy: "disconnect",
      onEvent: (event) => events.push(event.type),
    });
    const slow = fanout.subscribe("slow", { replay: false });
    const fast = fanout.subscribe("fast", { replay: false })[Symbol.asyncIterator]();
    fanout.publish(bytes("1234"));
    expect((await fast.next()).value).toEqual(bytes("1234"));
    fanout.publish(bytes("5"));
    expect(events).toEqual(["subscriber-overflow", "subscriber-closed"]);
    const iterator = slow[Symbol.asyncIterator]();
    expect(new TextDecoder().decode((await iterator.next()).value)).toBe("1234");
    expect((await iterator.next()).done).toBe(true);
    expect(fanout.subscriberCount).toBe(1);
    expect((await fast.next()).value).toEqual(bytes("5"));
    fanout.close();
    expect((await fast.next()).done).toBe(true);
  });
});

describe("BatchPublisher", () => {
  it("waits for the configured interval across native timer boundaries", async () => {
    vi.useFakeTimers();
    const maxDelay = 2_147_483_647;
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new BatchPublisher(sink, { flushIntervalMs: 2 * maxDelay + 3 });
    try {
      publisher.write(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(maxDelay);
      expect(sink).not.toHaveBeenCalled();
      publisher.write(Uint8Array.of(2));
      await vi.advanceTimersByTimeAsync(maxDelay + 2);
      expect(sink).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1, 2));
    } finally {
      await publisher.stop();
      vi.useRealTimers();
    }
  });

  it.each(["stop", "replace"] as const)(
    "releases an obsolete short timer after a reentrant %s",
    async (action) => {
      vi.useFakeTimers();
      const schedule = globalThis.setTimeout;
      const sink = vi.fn(async (_batch: Uint8Array) => {});
      const publisher = new BatchPublisher(sink, { flushIntervalMs: 40 });
      const timer = vi.spyOn(globalThis, "setTimeout");
      let settled: Promise<void> | undefined;
      try {
        timer.mockImplementationOnce((callback, delay) => {
          const handle = schedule(callback, delay);
          if (action === "stop") {
            settled = publisher.stop();
          } else {
            vi.advanceTimersByTime(10);
            settled = publisher.flush();
            publisher.write(Uint8Array.of(2));
          }
          return handle;
        });
        publisher.write(Uint8Array.of(1));
        expect(settled).toBeDefined();
        await settled;
        expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1));
        expect(vi.getTimerCount()).toBe(action === "stop" ? 0 : 1);
        if (action === "replace") {
          await vi.advanceTimersByTimeAsync(39);
          expect(sink).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(1);
          expect(sink).toHaveBeenNthCalledWith(2, Uint8Array.of(2));
        }
      } finally {
        timer.mockRestore();
        await publisher.stop();
        vi.useRealTimers();
      }
    },
  );

  it.each(["append", "append before return", "replace before return"] as const)(
    "honors the owning batch deadline during reentrant registration (%s)",
    async (action) => {
      vi.useFakeTimers();
      const schedule = globalThis.setTimeout;
      const sink = vi.fn(async (_batch: Uint8Array) => {});
      const publisher = new BatchPublisher(sink, { flushIntervalMs: 40 });
      const timer = vi.spyOn(globalThis, "setTimeout");
      try {
        timer.mockImplementationOnce((callback, delay) => {
          const handle = schedule(callback, delay);
          vi.advanceTimersByTime(10);
          if (action === "replace before return") {
            void publisher.flush();
          }
          publisher.write(Uint8Array.of(2));
          if (action !== "append") {
            // The outer registration has not returned its handle at t=40.
            vi.advanceTimersByTime(30);
          }
          return handle;
        });
        publisher.write(Uint8Array.of(1));
        await vi.advanceTimersByTimeAsync(action === "append" ? 30 : 0);
        if (action !== "replace before return") {
          expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1, 2));
          expect(vi.getTimerCount()).toBe(0);
        } else {
          expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1));
          expect(vi.getTimerCount()).toBe(1);
          await vi.advanceTimersByTimeAsync(10);
          expect(sink).toHaveBeenNthCalledWith(2, Uint8Array.of(2));
        }
      } finally {
        timer.mockRestore();
        await publisher.stop();
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true])(
    "uses the first registered short deadline (deferred %s)",
    async (defer) => {
      vi.useFakeTimers();
      const schedule = globalThis.setTimeout;
      const sink = vi.fn(async (_batch: Uint8Array) => {});
      const publisher = new BatchPublisher(sink, { flushIntervalMs: 40 });
      const flush = vi.spyOn(publisher, "flush");
      if (defer) {
        flush.mockResolvedValueOnce(undefined);
      }
      const timer = vi.spyOn(globalThis, "setTimeout");
      try {
        timer.mockImplementationOnce((callback, delay) => {
          vi.advanceTimersByTime(10);
          publisher.write(Uint8Array.of(2));
          vi.advanceTimersByTime(10);
          return schedule(callback, delay);
        });
        publisher.write(Uint8Array.of(1));
        await vi.advanceTimersByTimeAsync(29);
        expect(flush).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(flush).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(10);
        expect(flush).toHaveBeenCalledTimes(1);
        if (defer) {
          expect(sink).not.toHaveBeenCalled();
          await publisher.flush();
        }
        expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1, 2));
      } finally {
        timer.mockRestore();
        flush.mockRestore();
        await publisher.stop();
        vi.useRealTimers();
      }
    },
  );

  it("preserves subclass members and the flush receiver when arming a short timer", async () => {
    vi.useFakeTimers();
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const receivers: BatchPublisher[] = [];
    class Publisher extends BatchPublisher {
      shortTimers = 0;
      armShortTimer() {
        this.shortTimers++;
      }
      override async flush(): Promise<void> {
        receivers.push(this);
        await super.flush();
      }
    }
    const publisher = new Proxy(new Publisher(sink, { flushIntervalMs: 1 }), {});
    try {
      publisher.write(Uint8Array.of(3));
      await vi.advanceTimersByTimeAsync(1);
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(3));
      expect(publisher.shortTimers).toBe(0);
      expect(receivers).toHaveLength(1);
      expect(receivers[0]).toBe(publisher);
    } finally {
      await publisher.stop();
      vi.useRealTimers();
    }
  });

  it("flushes on the first timer wake after a long deadline has passed", async () => {
    vi.useFakeTimers();
    const now = vi.spyOn(performance, "now").mockReturnValue(500);
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new BatchPublisher(sink, { flushIntervalMs: 2_147_483_648 });
    try {
      publisher.write(Uint8Array.of(3));
      now.mockReturnValue(2_147_483_648 + 600);
      await vi.advanceTimersToNextTimerAsync();
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(3));
    } finally {
      await publisher.stop();
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["initial", "wake"] as const)("stays stopped during the %s clock read", async (phase) => {
    vi.useFakeTimers();
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new BatchPublisher(sink, { flushIntervalMs: 2_147_483_648 });
    const now = vi.spyOn(performance, "now");
    let stopped: Promise<void> | undefined;
    const stopDuringRead = () => {
      now.mockImplementationOnce(() => {
        stopped = publisher.stop();
        return 0;
      });
    };
    try {
      if (phase === "initial") {
        stopDuringRead();
      }
      publisher.write(Uint8Array.of(9));
      if (phase === "wake") {
        stopDuringRead();
        await vi.advanceTimersToNextTimerAsync();
      }
      expect(stopped).toBeDefined();
      await stopped;
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(9));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["initial", "wake"] as const)(
    "releases the timer if the %s clock read throws",
    async (phase) => {
      vi.useFakeTimers();
      const reason = new Error("clock unavailable");
      const sink = vi.fn(async (_batch: Uint8Array) => {});
      const onError = vi.fn();
      const publisher = new BatchPublisher(sink, { flushIntervalMs: 2_147_483_648, onError });
      const now = vi.spyOn(performance, "now");
      const failRead = () =>
        now.mockImplementationOnce(() => {
          throw reason;
        });
      try {
        if (phase === "initial") {
          failRead();
          expect(() => publisher.write(Uint8Array.of(3))).toThrow(reason);
        } else {
          publisher.write(Uint8Array.of(3));
          failRead();
          await vi.advanceTimersToNextTimerAsync();
          expect(onError).toHaveBeenCalledExactlyOnceWith(reason);
        }
        expect(vi.getTimerCount()).toBe(0);
        await publisher.stop();
        expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(3));
      } finally {
        now.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("keeps a replacement batch pending when the previous wake resumes", async () => {
    vi.useFakeTimers();
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new BatchPublisher(sink, { flushIntervalMs: 2_147_483_648 });
    const now = vi.spyOn(performance, "now");
    try {
      publisher.write(Uint8Array.of(1));
      now.mockImplementationOnce(() => {
        void publisher.flush();
        publisher.write(Uint8Array.of(2));
        return 2_147_483_650;
      });
      await vi.advanceTimersToNextTimerAsync();
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1));
      await publisher.stop();
      expect(sink).toHaveBeenNthCalledWith(2, Uint8Array.of(2));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it("lets a pending stop use the long deadline to forward its flush", async () => {
    vi.useFakeTimers();
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new BatchPublisher(sink, { flushIntervalMs: 2_147_483_648 });
    let finish!: () => void;
    const delivered = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const flush = publisher.flush.bind(publisher);
    const override = vi
      .spyOn(publisher, "flush")
      .mockImplementationOnce(() => delivered)
      .mockImplementationOnce(async () => {
        await flush();
        finish();
      });
    try {
      publisher.write(Uint8Array.of(7));
      const stop = publisher.stop();
      await vi.advanceTimersByTimeAsync(2_147_483_648);
      expect(override).toHaveBeenCalledTimes(2);
      await stop;
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(7));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      finish();
      vi.useRealTimers();
    }
  });

  it("releases an owned long timer once an overridden stop flush settles", async () => {
    vi.useFakeTimers();
    const publisher = new BatchPublisher(async () => {}, { flushIntervalMs: 2_147_483_648 });
    vi.spyOn(publisher, "flush").mockResolvedValueOnce(undefined);
    let stop: Promise<void> | undefined;
    const now = vi.spyOn(performance, "now").mockImplementationOnce(() => {
      stop = publisher.stop();
      return 0;
    });
    try {
      publisher.write(Uint8Array.of(1));
      expect(stop).toBeDefined();
      await stop;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      now.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each([false, true])(
    "recovers from a failed long timer rearm, replacement %s",
    async (replace) => {
      vi.useFakeTimers();
      const reason = new Error("rearm failed");
      const sink = vi.fn(async (_batch: Uint8Array) => {});
      const onError = vi.fn();
      const publisher = new BatchPublisher(sink, { flushIntervalMs: 2_147_483_648, onError });
      const timer = vi.spyOn(globalThis, "setTimeout");
      try {
        publisher.write(Uint8Array.of(1));
        timer.mockImplementationOnce(() => {
          if (replace) {
            void publisher.flush();
            publisher.write(Uint8Array.of(2));
          }
          throw reason;
        });
        await vi.advanceTimersToNextTimerAsync();
        expect(onError).toHaveBeenCalledExactlyOnceWith(reason);
        expect(vi.getTimerCount()).toBe(replace ? 1 : 0);
        publisher.write(Uint8Array.of(3));
        await vi.advanceTimersByTimeAsync(2_147_483_648);
        const batches = sink.mock.calls.map(([chunk]) => Array.from(chunk));
        expect(batches).toEqual(replace ? [[1], [2, 3]] : [[1, 3]]);
        await publisher.stop();
      } finally {
        timer.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("cancels a rearmed long timer when the publisher stops", async () => {
    vi.useFakeTimers();
    const maxDelay = 2_147_483_647;
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new BatchPublisher(sink, { flushIntervalMs: maxDelay + 100 });
    try {
      publisher.write(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(maxDelay);
      expect(sink).not.toHaveBeenCalled();
      await publisher.stop();
      expect(sink).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushes at the number of owned bytes even when the producer shadows byteLength", async () => {
    const batches: Uint8Array[] = [];
    const publisher = new BatchPublisher(
      async (batch) => {
        batches.push(batch);
      },
      { maxBatchBytes: 4, flushIntervalMs: 60_000 },
    );
    const chunk = Uint8Array.of(2, 3, 4);
    Object.defineProperty(chunk, "byteLength", { value: 1 });
    publisher.write(Uint8Array.of(1));
    publisher.write(chunk);
    await Promise.resolve();
    try {
      expect(batches).toEqual([Uint8Array.of(1, 2, 3, 4)]);
    } finally {
      await publisher.stop();
    }
  });

  it("keeps source bytes reusable when a sink mutates single-chunk batches", async () => {
    const batches: Uint8Array[] = [];
    const publisher = new BatchPublisher(async (batch) => {
      batches.push(batch.slice());
      batch.fill(0);
    });
    const source = bytes("safe");
    publisher.write(source);
    await publisher.flush();
    expect(source).toEqual(bytes("safe"));
    publisher.write(source);
    await publisher.stop();
    expect(batches.map((batch) => text([batch]))).toEqual(["safe", "safe"]);
  });

  it("copies Buffer input before a deferred flush", async () => {
    const batches: Uint8Array[] = [];
    const publisher = new BatchPublisher(async (batch) => {
      batches.push(batch);
    });
    const source = Buffer.from("_safe_").subarray(1, 5);
    publisher.write(source);
    source.fill(120);
    await publisher.stop();
    expect(text(batches)).toBe("safe");
  });

  it("publishes ordered batches at the byte threshold and on stop", async () => {
    const batches: string[] = [];
    const publisher = new BatchPublisher(
      async (batch) => {
        batches.push(new TextDecoder().decode(batch));
      },
      { maxBatchBytes: 4, flushIntervalMs: 10_000 },
    );
    publisher.write(bytes("ab"));
    publisher.write(bytes("cd"));
    await vi.waitFor(() => expect(batches).toEqual(["abcd"]));
    publisher.write(bytes("ef"));
    await publisher.stop();
    expect(batches).toEqual(["abcd", "ef"]);
  });

  it.each(["threshold", "timer", "abort"] as const)(
    "reports a synchronous override failure once on automatic %s",
    async (trigger) => {
      vi.useFakeTimers();
      try {
        const failure = new Error("publisher override failed");
        const onError = vi.fn();
        const controller = new AbortController();
        const publisher = new BatchPublisher(async () => {}, {
          maxBatchBytes: trigger === "threshold" ? 1 : 8,
          flushIntervalMs: 5,
          onError,
          signal: controller.signal,
        });
        const method = trigger === "abort" ? "stop" : "flush";
        const override = vi.spyOn(publisher, method).mockImplementation(() => {
          throw failure;
        });
        const attempts = trigger === "abort" ? 1 : 2;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          if (trigger === "abort") {
            controller.abort();
          } else {
            publisher.write(bytes("a"));
            if (trigger === "timer") {
              await vi.advanceTimersByTimeAsync(5);
            }
          }
        }
        await Promise.resolve();
        expect(override).toHaveBeenCalledTimes(attempts);
        expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
        override.mockRestore();
        await publisher.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["threshold", "timer"] as const)(
    "flushes through a transparent proxy at the %s",
    async (trigger) => {
      vi.useFakeTimers();
      try {
        const sink = vi.fn(async (_batch: Uint8Array) => {});
        const publisher = new Proxy(
          new BatchPublisher(sink, {
            maxBatchBytes: trigger === "threshold" ? 1 : 8,
            flushIntervalMs: 5,
          }),
          {},
        );
        publisher.write(bytes("a"));
        await vi.advanceTimersByTimeAsync(5);
        expect(sink).toHaveBeenCalledExactlyOnceWith(bytes("a"));
        await publisher.stop();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("keeps automatic flush and stop independent of unrelated subclass methods", async () => {
    const controller = new AbortController();
    const unrelated = vi.fn();
    class Publisher extends BatchPublisher {
      runAutomatic() {
        unrelated();
      }
    }
    const sink = vi.fn(async (_batch: Uint8Array) => {});
    const publisher = new Publisher(sink, { maxBatchBytes: 1, signal: controller.signal });
    publisher.write(bytes("a"));
    controller.abort();
    publisher.write(bytes("b"));
    await publisher.stop();
    expect(unrelated).not.toHaveBeenCalled();
    expect(sink).toHaveBeenCalledExactlyOnceWith(bytes("a"));
  });

  it("observes a returned native promise without reading its catch property", async () => {
    const publisher = new BatchPublisher(async () => {}, { maxBatchBytes: 1 });
    const completed = Promise.resolve();
    const readCatch = vi.fn(() => {
      throw new Error("unexpected catch lookup");
    });
    void Object.defineProperty(completed, "catch", { get: readCatch });
    vi.spyOn(publisher, "flush").mockReturnValueOnce(completed);
    publisher.write(bytes("a"));
    await publisher.stop();
    expect(readCatch).not.toHaveBeenCalled();
  });

  it("schedules the next write after a timer flush override rejects", async () => {
    vi.useFakeTimers();
    try {
      const failure = new Error("flush failed");
      const onError = vi.fn();
      const sink = vi.fn(async (_batch: Uint8Array) => {});
      const publisher = new BatchPublisher(sink, { flushIntervalMs: 5, onError });
      vi.spyOn(publisher, "flush").mockRejectedValueOnce(failure);
      publisher.write(bytes("a"));
      await vi.advanceTimersByTimeAsync(5);
      expect(onError).toHaveBeenCalledWith(failure);
      publisher.write(bytes("b"));
      await vi.advanceTimersByTimeAsync(5);
      expect(sink).toHaveBeenCalledExactlyOnceWith(bytes("ab"));
      await publisher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("subscribes to the same signal it checked during construction", async () => {
    const first = new AbortController();
    const second = new AbortController();
    const sink = vi.fn(async () => {});
    let reads = 0;
    const publisher = new BatchPublisher(sink, {
      get signal() {
        reads += 1;
        return reads === 1 ? first.signal : second.signal;
      },
    });

    first.abort();
    publisher.write(bytes("after abort"));
    await publisher.stop();

    expect(sink).not.toHaveBeenCalled();
    expect(reads).toBe(1);
  });

  it("ignores writes when constructed with an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const batches: Uint8Array[] = [];
    const publisher = new BatchPublisher(
      async (batch) => {
        batches.push(batch);
      },
      { signal: controller.signal },
    );
    publisher.write(bytes("ignored"));
    await publisher.stop();
    expect(batches).toEqual([]);
  });

  it("honors abort during publisher listener installation", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = vi.spyOn(signal, "removeEventListener");
    vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
      controller.abort();
      add(...args);
    });
    const sink = vi.fn(async () => {});
    const publisher = new BatchPublisher(sink, { signal });
    publisher.write(bytes("after abort"));
    await publisher.stop();

    expect(sink).not.toHaveBeenCalled();
    expect(remove).toHaveBeenCalledOnce();
  });

  it("keeps cancellation observed while rechecking the signal", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    vi.spyOn(signal, "aborted", "get")
      .mockReturnValueOnce(false)
      .mockImplementationOnce(() => {
        controller.abort();
        return false;
      });
    const sink = vi.fn(async () => {});
    const publisher = new BatchPublisher(sink, { signal });
    publisher.write(bytes("after abort"));
    await publisher.stop();

    expect(sink).not.toHaveBeenCalled();
  });

  it("removes a partially installed abort listener and retains the setup error", () => {
    const { signal } = new AbortController();
    const add = signal.addEventListener.bind(signal);
    const setupError = new Error("registration failed");
    const install = vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
      add(...args);
      throw setupError;
    });
    const remove = signal.removeEventListener.bind(signal);
    const cleanup = vi.spyOn(signal, "removeEventListener").mockImplementation((...args) => {
      remove(...args);
      throw new Error("removal failed");
    });

    expect(() => new BatchPublisher(async () => {}, { signal })).toThrow(setupError);
    expect(cleanup).toHaveBeenCalledWith("abort", install.mock.calls[0]?.[1]);
  });

  it("flushes accepted bytes and rejects later writes when abort removal fails", async () => {
    const { signal } = new AbortController();
    const failure = new Error("removal failed");
    const batches: string[] = [];
    const publisher = new BatchPublisher(
      async (batch) => {
        batches.push(text([batch]));
      },
      { signal },
    );
    const remove = vi.spyOn(signal, "removeEventListener").mockImplementationOnce(() => {
      publisher.write(bytes("during removal"));
      throw failure;
    });

    publisher.write(bytes("accepted"));
    await expect(publisher.stop()).rejects.toBe(failure);
    expect(batches).toEqual(["accepted"]);
    publisher.write(bytes("after stop"));
    await publisher.stop();
    expect(batches).toEqual(["accepted"]);
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("waits for the accepted batch when abort removal reenters stop", async () => {
    const { signal } = new AbortController();
    let startSink!: () => void;
    let finishSink!: () => void;
    const started = new Promise<void>((resolve) => {
      startSink = resolve;
    });
    const finish = new Promise<void>((resolve) => {
      finishSink = resolve;
    });
    const publisher = new BatchPublisher(
      async () => {
        startSink();
        await finish;
      },
      { signal },
    );
    let nested: Promise<void> | undefined;
    let settled = false;
    const remove = signal.removeEventListener.bind(signal);
    const removal = vi.spyOn(signal, "removeEventListener").mockImplementationOnce((...args) => {
      remove(...args);
      nested = publisher.stop().then(() => {
        settled = true;
      });
    });

    publisher.write(bytes("accepted"));
    const stopping = publisher.stop();
    try {
      await started;
      await Promise.resolve();
      expect(nested).toBeDefined();
      expect(settled).toBe(false);
      expect(removal).toHaveBeenCalledOnce();
    } finally {
      finishSink();
      await Promise.all([stopping, nested]);
    }
  });

  it("shares the first stop's flush when an override defers forwarding", async () => {
    let resume!: () => void;
    const barrier = new Promise<void>((resolve) => {
      resume = resolve;
    });
    class DeferredPublisher extends BatchPublisher {
      override async flush() {
        await barrier;
        await super.flush();
      }
    }
    const { signal } = new AbortController();
    const sink = vi.fn(async () => {});
    const publisher = new DeferredPublisher(sink, { signal });
    let nested: Promise<void> | undefined;
    let settled = false;
    const remove = signal.removeEventListener.bind(signal);
    vi.spyOn(signal, "removeEventListener").mockImplementationOnce((...args) => {
      remove(...args);
      nested = publisher.stop().then(() => {
        settled = true;
      });
    });

    publisher.write(bytes("accepted"));
    const stopping = publisher.stop();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(nested).toBeDefined();
      expect(settled).toBe(false);
      expect(sink).not.toHaveBeenCalled();
    } finally {
      resume();
      await Promise.all([nested, stopping]);
    }
    expect(sink).toHaveBeenCalledOnce();
  });

  it("stops buffering after the sink fails", async () => {
    const errors: unknown[] = [];
    let rejectSink!: (error: unknown) => void;
    const publisher = new BatchPublisher(
      () =>
        new Promise<void>((_, reject) => {
          rejectSink = reject;
        }),
      {
        maxBatchBytes: 8,
        flushIntervalMs: 10_000,
        onError: (error) => {
          errors.push(error);
        },
      },
    );

    publisher.write(bytes("12345678"));
    await vi.waitFor(() => expect(typeof rejectSink).toBe("function"));
    publisher.write(bytes("hold"));
    const sinkError = new Error("sink closed");
    rejectSink(sinkError);
    await vi.waitFor(() => expect(errors).toEqual([sinkError]));

    for (let index = 0; index < 100; index += 1) {
      publisher.write(bytes("xxxxxxxx"));
    }
    await Promise.resolve();

    const state = publisher as unknown as { bytes: number; chunks: Uint8Array[] };
    expect(state.chunks).toEqual([]);
    expect(state.bytes).toBe(0);
    expect(errors).toEqual([sinkError]);
    await expect(publisher.flush()).rejects.toBe(sinkError);
  });

  it.each([undefined, null, false, 0, "", new Error("sink failed")])(
    "preserves a sink rejection of %s",
    async (reason) => {
      const onError = vi.fn();
      const sink = vi.fn(async () => {
        throw reason;
      });
      const publisher = new BatchPublisher(sink, { maxBatchBytes: 1, onError });
      publisher.write(bytes("x"));
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(reason));
      publisher.write(bytes("ignored"));
      await expect(publisher.flush()).rejects.toBe(reason);
      await expect(publisher.stop()).rejects.toBe(reason);
      expect(sink).toHaveBeenCalledOnce();
      expect(onError).toHaveBeenCalledOnce();
    },
  );

  it("detaches the abort listener when the sink fails", async () => {
    const abort = new AbortController();
    const removed = vi.spyOn(abort.signal, "removeEventListener");
    const failure = new Error("sink failed");
    const batch = new BatchPublisher(
      async () => {
        throw failure;
      },
      { signal: abort.signal },
    );

    batch.write(Uint8Array.of(42));
    await expect(batch.flush()).rejects.toBe(failure);
    expect(removed).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("keeps the sink failure and clears buffered writes when abort removal throws", async () => {
    vi.useFakeTimers();
    try {
      const { signal } = new AbortController();
      const failure = new Error("sink failed");
      const remove = vi.spyOn(signal, "removeEventListener").mockImplementationOnce(() => {
        throw new Error("removal failed");
      });
      let rejectSink!: (error: Error) => void;
      const accepted = new Promise<void>((_, reject) => {
        rejectSink = reject;
      });
      const sink = vi.fn(() => accepted);
      const publisher = new BatchPublisher(sink, { signal });

      publisher.write(bytes("first"));
      const flushed = publisher.flush();
      publisher.write(bytes("discard"));
      rejectSink(failure);

      await expect(flushed).rejects.toBe(failure);
      expect(vi.getTimerCount()).toBe(0);
      await expect(publisher.stop()).rejects.toBe(failure);
      expect(sink).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports one sink failure when a second batch is queued behind it", async () => {
    const errors: unknown[] = [];
    let rejectSink!: (error: unknown) => void;
    const publisher = new BatchPublisher(
      () =>
        new Promise<void>((_, reject) => {
          rejectSink = reject;
        }),
      {
        maxBatchBytes: 4,
        flushIntervalMs: 10_000,
        onError: (error) => {
          errors.push(error);
        },
      },
    );

    publisher.write(bytes("abcd"));
    await vi.waitFor(() => expect(typeof rejectSink).toBe("function"));
    publisher.write(bytes("efgh"));
    const sinkError = new Error("sink closed");
    rejectSink(sinkError);
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    await Promise.resolve();
    expect(errors).toEqual([sinkError]);
  });
});
