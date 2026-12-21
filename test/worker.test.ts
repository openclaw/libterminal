import { Buffer } from "node:buffer";
import { runInNewContext } from "node:vm";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { FakeWebSocket } from "../src/testing.js";
import {
  bridgeWebSockets,
  decodeOutputAcknowledgement,
  normalizeWebSocketMessageData,
  sendOutputAcknowledgement,
} from "../src/worker.js";

function redactTestToken(reason: string): string {
  return reason.replace(/token=[^ ]+/g, "token=[redacted]");
}

function closeOnLastListener(socket: FakeWebSocket) {
  const remove = socket.removeEventListener.bind(socket);
  let remaining = 3;
  socket.removeEventListener = (type, listener) => {
    remove(type, listener);
    if (--remaining === 0 && socket.readyState === 1) {
      socket.close(1000, "last listener released");
    }
  };
  return () => remaining;
}

describe("bridgeWebSockets", () => {
  it.each(["left", "right"])(
    "reports an unreadable %s message and closes the bridge",
    async (side) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const onError = vi.fn();
      const bridge = bridgeWebSockets(left, right, { onError });
      const buffer = new ArrayBuffer(1);
      structuredClone(buffer, { transfer: [buffer] });
      (side === "left" ? left : right).receive(buffer);
      await bridge.completed;
      expect(onError).toHaveBeenCalledOnce();
      expect(left.closed?.code).toBe(1011);
      expect(right.closed?.code).toBe(1011);
    },
  );

  it.each([0, 1, 2, 3, 4, 5])(
    "rolls back a failed listener registration at slot %i",
    async (slot) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const failure = new Error("listener setup failed");
      let added = 0;
      let removed = 0;
      for (const socket of [left, right]) {
        const add = socket.addEventListener.bind(socket);
        const remove = socket.removeEventListener.bind(socket);
        socket.addEventListener = (type, listener) => {
          add(type, listener);
          if (added++ === slot) {
            throw failure;
          }
        };
        socket.removeEventListener = (type, listener) => {
          remove(type, listener);
          removed++;
        };
      }
      expect(() => bridgeWebSockets(left, right)).toThrow(failure);
      expect(removed).toBe(added);
      left.receive("retired");
      right.emitError();
      await Promise.resolve();
      expect(right.sent).toEqual([]);
      expect(left.closed).toBeUndefined();
    },
  );

  it("ignores a capture failure after the sender retires its bridge", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const onError = vi.fn();
    const registrations = vi.spyOn(left, "addEventListener");
    const bridge = bridgeWebSockets(left, right, { onError });
    const handler = registrations.mock.calls.find(([type]) => type === "message")![1] as (event: {
      data: unknown;
    }) => void;
    handler({
      get data(): unknown {
        bridge.close(1000, "retired");
        throw new Error("retired capture");
      },
    });
    await bridge.completed;
    expect(onError).not.toHaveBeenCalled();
    expect(right.closed?.reason).toBe("retired");
  });

  it("completes teardown when a listener remover throws", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const failure = new Error("removal failed");
    const onError = vi.fn();
    const bridge = bridgeWebSockets(left, right, { onError });
    const remove = left.removeEventListener.bind(left);
    let attempts = 0;
    left.removeEventListener = (type, listener) => {
      attempts++;
      if (type === "message") {
        throw failure;
      }
      remove(type, listener);
    };
    bridge.close();
    await bridge.completed;
    expect(attempts).toBe(3);
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(left.closed?.code).toBe(1000);
    expect(right.closed?.code).toBe(1000);
    left.receive("ignored");
    await Promise.resolve();
    expect(right.sent).toEqual([]);
  });

  it("captures binary messages created in another realm", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right);
    const foreign = runInNewContext("Uint8Array.of(4, 2).buffer") as ArrayBuffer;
    left.receive(foreign);
    new Uint8Array(foreign).fill(0);
    try {
      await vi.waitFor(() => expect(right.sent).toHaveLength(1));
      expect(right.sent[0]).toEqual(Uint8Array.of(4, 2).buffer);
    } finally {
      bridge.close();
      await bridge.completed;
    }
  });

  it("accepts native WebSocket types", () => {
    expectTypeOf<WebSocket>().toExtend<Parameters<typeof bridgeWebSockets>[0]>();
    expectTypeOf<WebSocket>().toExtend<Parameters<typeof bridgeWebSockets>[1]>();
  });

  it.each([
    ["left", "Buffer"],
    ["left", "ArrayBuffer"],
    ["left", "DataView"],
    ["right", "Buffer"],
    ["right", "ArrayBuffer"],
    ["right", "DataView"],
  ])("captures %s %s bytes before queued delivery", async (direction, kind) => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right, { controlCheckIntervalMs: 0 });
    const source = direction === "left" ? left : right;
    const target = direction === "left" ? right : left;
    let release!: (value: ArrayBuffer) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const pending = new Promise<ArrayBuffer>((resolve) => {
      release = resolve;
    });
    source.receive({
      arrayBuffer: () => {
        markStarted();
        return pending;
      },
    });
    await started;
    const bytes = new TextEncoder().encode("_safe_");
    const data =
      kind === "Buffer"
        ? Buffer.from(bytes.buffer, 1, 4)
        : kind === "DataView"
          ? new DataView(bytes.buffer, 1, 4)
          : bytes.slice(1, 5).buffer;
    if (ArrayBuffer.isView(data)) {
      Object.defineProperty(data, "byteLength", { value: 0 });
    }
    source.receive(data);
    bytes.fill(120);
    if (data instanceof ArrayBuffer) {
      new Uint8Array(data).fill(120);
    }
    release(new ArrayBuffer(0));
    try {
      await vi.waitFor(() => expect(target.sent).toHaveLength(2));
      expect(new TextDecoder().decode(target.sent[1] as ArrayBuffer)).toBe("safe");
    } finally {
      bridge.close();
      await bridge.completed;
    }
  });

  it.each(["left", "right"])("retires the bridge before forwarding a %s close", async (side) => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const [source, peer] = side === "left" ? [left, right] : [right, left];
    const bridge = bridgeWebSockets(left, right);
    const close = peer.close.bind(peer);
    const reasons: Array<string | undefined> = [];
    peer.close = (code, reason) => {
      reasons.push(reason);
      if (reasons.length === 1) {
        source.emitClose(1000, "late");
      }
      close(code, reason);
    };

    source.emitClose(1001, "first");
    await bridge.completed;
    expect(reasons).toEqual(["first"]);
    expect(peer.closed).toEqual({ code: 1001, reason: "first" });
  });

  it.each(["left", "right"])(
    "forwards the %s close before releasing peer listeners",
    async (side) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const [source, peer] = side === "left" ? [left, right] : [right, left];
      const bridge = bridgeWebSockets(left, right);
      const remaining = closeOnLastListener(peer);

      source.emitClose(1008, "control revoked");
      await bridge.completed;
      expect(remaining()).toBe(0);
      expect(peer.closed).toEqual({ code: 1008, reason: "control revoked" });
    },
  );

  it.each(["caller", "error"])(
    "preserves a %s close before releasing either socket",
    async (source) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const bridge = bridgeWebSockets(left, right);
      const leftRemaining = closeOnLastListener(left);
      const rightRemaining = closeOnLastListener(right);

      const expected =
        source === "caller"
          ? { code: 1001, reason: "leaving" }
          : { code: 1011, reason: "terminal bridge error" };
      if (source === "caller") {
        bridge.close(expected.code, expected.reason);
      } else {
        left.emitError();
      }
      await bridge.completed;
      expect([left.closed, right.closed]).toEqual([expected, expected]);
      expect([leftRemaining(), rightRemaining()]).toEqual([0, 0]);
    },
  );

  it.each(["caller", "error"])(
    "still closes the right socket after a %s close inspection fails",
    async (source) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const bridge = bridgeWebSockets(left, right);
      const remaining = closeOnLastListener(right);
      const failure = new Error("left readiness unavailable");
      Object.defineProperty(left, "readyState", {
        get() {
          throw failure;
        },
      });

      expect(() => {
        if (source === "caller") {
          bridge.close(1001, "leaving");
        } else {
          left.emitError();
        }
      }).toThrow(failure);
      await bridge.completed;
      expect(right.closed).toEqual(
        source === "caller"
          ? { code: 1001, reason: "leaving" }
          : { code: 1011, reason: "terminal bridge error" },
      );
      expect(remaining()).toBe(0);
    },
  );

  it("preserves the first readiness error if both sockets throw on close", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right);
    const inspected: string[] = [];
    for (const [socket, side] of [
      [left, "left"],
      [right, "right"],
    ] as const) {
      Object.defineProperty(socket, "readyState", {
        get() {
          inspected.push(side);
          throw side;
        },
      });
    }
    let observed: unknown;
    try {
      bridge.close();
    } catch (error) {
      observed = error;
    }
    expect(observed).toBe("left");
    expect(inspected).toEqual(["left", "right"]);
    await bridge.completed;
  });

  it("settles completion when reading peer readiness during a close throws", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right);
    const failure = new Error("readiness unavailable");
    Object.defineProperty(right, "readyState", {
      get() {
        throw failure;
      },
    });
    expect(() => left.emitClose()).toThrow(failure);
    await bridge.completed;
  });

  it("closes the open peer when the other socket is already closed", async () => {
    const left = new FakeWebSocket();
    left.readyState = 3;
    const right = new FakeWebSocket();
    let checks = 0;
    const bridge = bridgeWebSockets(left, right, {
      canSendLeft: async () => {
        checks += 1;
        return true;
      },
      controlCheckIntervalMs: 10,
    });
    await bridge.completed;
    expect(right.closed).toEqual({ code: 1000, reason: "peer closed" });
    expect(left.closed).toBeUndefined();
    expect(checks).toBe(0);
  });

  it.each(["left", "right"])(
    "closes the open peer before releasing an already-closed %s bridge",
    async (side) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const [closed, open] = side === "left" ? [left, right] : [right, left];
      closed.readyState = 3;
      const remaining = closeOnLastListener(open);
      const bridge = bridgeWebSockets(left, right);

      await bridge.completed;
      expect(open.closed).toEqual({ code: 1000, reason: "peer closed" });
      expect(closed.closed).toBeUndefined();
      expect(remaining()).toBe(0);
    },
  );

  it.each(["left", "right"])(
    "closes the healthy peer when the %s startup recheck throws",
    (side) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const [closed, open] = side === "left" ? [left, right] : [right, left];
      const remaining = closeOnLastListener(open);
      const failure = new Error("closed socket lost its host");
      let reads = 0;
      Object.defineProperty(closed, "readyState", {
        get() {
          if (reads++ === 0) {
            return 3;
          }
          throw failure;
        },
      });
      let observed: unknown;
      try {
        bridgeWebSockets(left, right);
      } catch (error) {
        observed = error;
      }
      expect(observed).toBe(failure);
      expect(open.closed).toEqual({ code: 1000, reason: "peer closed" });
      expect(remaining()).toBe(0);
    },
  );

  it("inspects both startup sockets and preserves the first thrown value", () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const reads: string[] = [];
    for (const [socket, side] of [
      [left, "left"],
      [right, "right"],
    ] as const) {
      Object.defineProperty(socket, "readyState", {
        get() {
          reads.push(side);
          if (reads.length === 1) {
            return 3;
          }
          throw side === "left" ? undefined : "right failure";
        },
      });
    }
    let observed: unknown = "no failure";
    try {
      bridgeWebSockets(left, right);
    } catch (error) {
      observed = error;
    }
    expect(observed).toBeUndefined();
    expect(reads).toEqual(["left", "left", "right"]);
  });

  it("waits for a closing socket so its close metadata reaches the peer", async () => {
    const left = new FakeWebSocket();
    left.readyState = 2;
    const right = new FakeWebSocket();
    let checks = 0;
    const bridge = bridgeWebSockets(left, right, {
      canSendLeft: async () => {
        checks += 1;
        return true;
      },
      controlCheckIntervalMs: 10,
    });
    let completed = false;
    void bridge.completed.then(() => {
      completed = true;
    });

    await Promise.resolve();
    expect(completed).toBe(false);
    expect(checks).toBe(0);

    left.emitClose(1011, "upstream failure");
    await bridge.completed;
    expect(right.closed).toEqual({ code: 1011, reason: "upstream failure" });
  });

  it.each(["left", "right"])("discards %s payloads normalized after close", async (direction) => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right, { controlCheckIntervalMs: 0 });
    let markStarted!: () => void;
    let resolvePayload!: (value: ArrayBuffer) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const payload = new Promise<ArrayBuffer>((resolve) => {
      resolvePayload = resolve;
    });
    const source = direction === "left" ? left : right;
    const target = direction === "left" ? right : left;
    source.receive({
      arrayBuffer: () => {
        markStarted();
        return payload;
      },
    });
    await started;
    bridge.close();
    resolvePayload(new Uint8Array([42]).buffer);
    await bridge.completed;
    expect(target.sent).toEqual([]);
    expect(bridge.rightOutputAcknowledgementBytes).toBe(0);
  });

  it("allows the verifier to await a nested control check", async () => {
    const left = new FakeWebSocket();
    let nested: Promise<boolean> | undefined;
    let startNested = false;
    const canSendLeft = vi.fn(async (): Promise<boolean> => {
      if (startNested) {
        startNested = false;
        nested = bridge.revalidateControl();
        return await nested;
      }
      return true;
    });
    const bridge = bridgeWebSockets(left, new FakeWebSocket(), {
      canSendLeft,
      controlCheckIntervalMs: 0,
    });
    try {
      await bridge.revalidateControl();
      canSendLeft.mockClear();
      startNested = true;
      const first = bridge.revalidateControl();
      expect(nested).toBeDefined();
      await expect(Promise.all([first, nested])).resolves.toEqual([true, true]);
      expect(canSendLeft).toHaveBeenCalledTimes(2);
      await expect(bridge.revalidateControl()).resolves.toBe(true);
      expect(canSendLeft).toHaveBeenCalledTimes(3);
    } finally {
      bridge.close();
      await bridge.completed;
    }
  });

  it("settles pending checks and queued input when closed during verification", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const onError = vi.fn();
    let rejectCheck!: (cause: Error) => void;
    const pending = new Promise<boolean>((_, reject) => {
      rejectCheck = reject;
    });
    const bridge = bridgeWebSockets(left, right, {
      onError,
      canSendLeft: () => pending,
      controlCheckIntervalMs: 0,
    });
    const joined = bridge.revalidateControl();
    left.receive("pending");
    await Promise.resolve();
    bridge.close();
    await bridge.completed;
    await expect(joined).resolves.toBe(false);
    rejectCheck(new Error("retired verifier"));
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalled();
    expect(right.sent).toEqual([]);
  });

  it("stays stopped after a pending control check even when socket close fails", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    for (const socket of [left, right]) {
      vi.spyOn(socket, "close").mockImplementation(() => {
        throw new Error("close failed");
      });
    }
    let allow!: (value: boolean) => void;
    const control = new Promise<boolean>((resolve) => {
      allow = resolve;
    });
    const bridge = bridgeWebSockets(left, right, {
      canSendLeft: () => control,
      controlCheckIntervalMs: 0,
    });
    const checked = bridge.revalidateControl();
    left.receive("input");
    await Promise.resolve();
    bridge.close();
    allow(true);

    await bridge.completed;
    await expect(checked).resolves.toBe(false);
    expect(right.sent).toEqual([]);
  });

  it("does not start a control timer after setup has already failed", async () => {
    vi.useFakeTimers();
    try {
      const bridge = bridgeWebSockets(new FakeWebSocket(), new FakeWebSocket(), {
        canSendLeft: async () => true,
        reconcileSubscription: () => {
          throw new Error("setup failed");
        },
      });
      await bridge.completed;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards duplex messages in order", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right, { controlCheckIntervalMs: 0 });
    left.receive("one");
    left.receive("two");
    right.receive("three");
    await vi.waitFor(() => {
      expect(right.sent).toEqual(["one", "two"]);
      expect(left.sent).toEqual(["three"]);
    });
    bridge.close();
    await bridge.completed;
  });

  it("waits for queued message normalization before completing", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right, { controlCheckIntervalMs: 0 });
    let resolvePayload: (value: ArrayBuffer) => void = noop;
    let markStarted: () => void = noop;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const payload = new Promise<ArrayBuffer>((resolve) => {
      resolvePayload = resolve;
    });
    let completed = false;
    void bridge.completed.then(() => {
      completed = true;
    });

    right.receive({
      arrayBuffer: () => {
        markStarted();
        return payload;
      },
    });
    await started;
    bridge.close();
    await Promise.resolve();
    expect(completed).toBe(false);

    resolvePayload(Uint8Array.from([1, 2, 3]).buffer);
    await bridge.completed;
    expect(completed).toBe(true);
  });

  it("fails closed when terminal control is revoked", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right, {
      canSendLeft: async () => false,
      controlCheckIntervalMs: 0,
    });
    await expect(bridge.revalidateControl()).resolves.toBe(false);
    expect(left.closed).toEqual({ code: 1008, reason: "terminal control revoked" });
    expect(right.closed).toEqual({ code: 1008, reason: "terminal control revoked" });
  });

  it("fails closed when control reconciliation throws", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const errors: unknown[] = [];
    const bridge = bridgeWebSockets(left, right, {
      canSendLeft: async () => true,
      reconcileSubscription: () => {
        throw new Error("lookup failed");
      },
      controlCheckIntervalMs: 0,
      onError: (error) => errors.push(error),
    });
    await expect(bridge.revalidateControl()).resolves.toBe(false);
    expect(errors).toHaveLength(1);
    expect(left.closed).toEqual({ code: 1011, reason: "terminal bridge error" });
    expect(right.closed).toEqual({ code: 1011, reason: "terminal bridge error" });
  });

  it.each([false, true])(
    "accounts for transferred output with immediate acknowledgements %s",
    async (immediate) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      left.send = (value) => {
        if (typeof value === "string") {
          throw new Error("expected binary output");
        }
        left.sent.push(structuredClone(value, { transfer: [value] }));
      };
      const bridge = bridgeWebSockets(left, right, {
        acknowledgeRightOutputImmediately: immediate,
        forwardRightOutputAcknowledgements: !immediate,
      });
      try {
        const buffer = Uint8Array.of(1, 2, 3).buffer;
        right.receive({ arrayBuffer: async () => buffer });
        await vi.waitFor(() => expect(left.sent).toEqual([Uint8Array.of(1, 2, 3).buffer]));
        expect(buffer.byteLength).toBe(0);
        if (!immediate) {
          expect(bridge.rightOutputAcknowledgementBytes).toBe(3);
          left.receive('{"type":"ack","bytes":3}');
        }
        await vi.waitFor(() => expect(right.sent).toEqual(['{"type":"ack","bytes":3}']));
        expect(bridge.rightOutputAcknowledgementBytes).toBe(0);
      } finally {
        bridge.close();
        await bridge.completed;
      }
    },
  );

  it.each([false, true])(
    "withholds credit when a transfer throws with immediate acknowledgements %s",
    async (immediate) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const failure = new Error("send failed");
      const onError = vi.fn();
      left.send = (value) => {
        if (typeof value === "string") {
          throw new Error("expected binary output");
        }
        structuredClone(value, { transfer: [value] });
        throw failure;
      };
      const bridge = bridgeWebSockets(left, right, {
        acknowledgeRightOutputImmediately: immediate,
        forwardRightOutputAcknowledgements: !immediate,
        onError,
      });
      const buffer = Uint8Array.of(1, 2, 3).buffer;
      right.receive({ arrayBuffer: async () => buffer });
      await bridge.completed;
      expect(buffer.byteLength).toBe(0);
      expect(bridge.rightOutputAcknowledgementBytes).toBe(0);
      expect(right.sent).toEqual([]);
      expect(onError.mock.calls).toHaveLength(1);
      expect(onError.mock.calls[0]?.[0]).toBe(failure);
      expect(left.closed?.code).toBe(1011);
      expect(right.closed?.code).toBe(1011);
    },
  );

  it("tracks and forwards right-output acknowledgements", async () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const bridge = bridgeWebSockets(left, right, {
      controlCheckIntervalMs: 0,
      forwardRightOutputAcknowledgements: true,
    });
    right.receive("hello");
    await vi.waitFor(() => expect(bridge.rightOutputAcknowledgementBytes).toBe(5));
    left.receive('{"type":"ack","bytes":5}');
    await vi.waitFor(() => expect(right.sent).toEqual(['{"type":"ack","bytes":5}']));
    expect(bridge.rightOutputAcknowledgementBytes).toBe(0);
  });

  it.each([false, true])(
    "accounts for large output with immediate acknowledgements %s",
    async (immediate) => {
      const left = new FakeWebSocket();
      const right = new FakeWebSocket();
      const byteLength = 1024 * 1024 + 1;
      const bridge = bridgeWebSockets(left, right, {
        controlCheckIntervalMs: 0,
        acknowledgeRightOutputImmediately: immediate,
        forwardRightOutputAcknowledgements: !immediate,
      });
      try {
        right.receive(new ArrayBuffer(byteLength));
        await vi.waitFor(() => expect(left.sent).toHaveLength(1));
        if (!immediate) {
          const acknowledgements = new FakeWebSocket();
          sendOutputAcknowledgement(acknowledgements, byteLength);
          for (const acknowledgement of acknowledgements.sent) {
            left.receive(acknowledgement);
          }
        }
        await vi.waitFor(() => expect(right.sent).toHaveLength(2));
        expect(right.sent.map((message) => decodeOutputAcknowledgement(message))).toEqual([
          1024 * 1024,
          1,
        ]);
        expect(bridge.rightOutputAcknowledgementBytes).toBe(0);
      } finally {
        bridge.close();
        await bridge.completed;
      }
    },
  );

  it("sanitizes abnormal peer close metadata", () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    bridgeWebSockets(left, right, { controlCheckIntervalMs: 0 });
    left.emitClose(1006, "é".repeat(100));
    expect(right.closed?.code).toBe(1000);
    expect(new TextEncoder().encode(right.closed?.reason).byteLength).toBeLessThanOrEqual(123);
  });

  it("applies product close-reason sanitization to peer and explicit closes", () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    bridgeWebSockets(left, right, {
      controlCheckIntervalMs: 0,
      sanitizeCloseReason: redactTestToken,
    });
    left.emitClose(1000, "upstream token=secret");
    expect(right.closed).toEqual({ code: 1000, reason: "upstream token=[redacted]" });

    const nextLeft = new FakeWebSocket();
    const nextRight = new FakeWebSocket();
    const bridge = bridgeWebSockets(nextLeft, nextRight, {
      controlCheckIntervalMs: 0,
      sanitizeCloseReason: redactTestToken,
    });
    bridge.close(1000, "operator token=secret");
    expect(nextLeft.closed).toEqual({ code: 1000, reason: "operator token=[redacted]" });
    expect(nextRight.closed).toEqual({ code: 1000, reason: "operator token=[redacted]" });
  });

  it("fails safely when product close-reason sanitization throws", () => {
    const left = new FakeWebSocket();
    const right = new FakeWebSocket();
    const errors: unknown[] = [];
    const bridge = bridgeWebSockets(left, right, {
      controlCheckIntervalMs: 0,
      sanitizeCloseReason: () => {
        throw new Error("sanitizer failed");
      },
      onError: (error) => errors.push(error),
    });
    bridge.close(1000, "token=secret");
    expect(left.closed).toEqual({ code: 1000, reason: "" });
    expect(right.closed).toEqual({ code: 1000, reason: "" });
    expect(errors).toHaveLength(1);
  });
});

describe("Worker message helpers", () => {
  it.each([1024 * 1024, 1024 * 1024 + 1, 2 * 1024 * 1024 + 17])(
    "emits decodable acknowledgements for %i bytes",
    (bytes) => {
      const socket = new FakeWebSocket();
      sendOutputAcknowledgement(socket, bytes);
      const counts = socket.sent.map((message) => decodeOutputAcknowledgement(message));
      expect(counts.every((count) => count !== null)).toBe(true);
      expect(counts.reduce<number>((total, count) => total + count!, 0)).toBe(bytes);
      expect(counts).toHaveLength(Math.ceil(bytes / (1024 * 1024)));
    },
  );

  it("rejects an out-of-bounds view and accepts an empty in-bounds view", async () => {
    const ResizableBuffer: new (size: number, opts: { maxByteLength: number }) => ArrayBuffer =
      ArrayBuffer;
    const backing = new ResizableBuffer(8, { maxByteLength: 16 });
    const invalid = new Uint8Array(backing, 4, 4);
    const empty = new Uint8Array(backing, 0, 0);
    if (!("resize" in backing) || typeof backing.resize !== "function") {
      throw new Error("expected a resizable buffer");
    }
    backing.resize(2);
    await expect(normalizeWebSocketMessageData(invalid)).rejects.toThrow(TypeError);
    const result = await normalizeWebSocketMessageData(empty);
    expect(result).toBeInstanceOf(ArrayBuffer);
    expect((result as ArrayBuffer).byteLength).toBe(0);
  });

  it("calls a blob-like method obtained from a one-shot accessor", async () => {
    const buffer = Uint8Array.of(42).buffer;
    const data = {
      get arrayBuffer() {
        Reflect.deleteProperty(this, "arrayBuffer");
        return function (this: unknown) {
          expect(this).toBe(data);
          return Promise.resolve(buffer);
        };
      },
    };
    await expect(normalizeWebSocketMessageData(data)).resolves.toBe(buffer);
  });

  it("normalizes views without leaking unrelated backing-buffer bytes", async () => {
    const backing = Uint8Array.from([1, 2, 3, 4]);
    const normalized = await normalizeWebSocketMessageData(backing.subarray(1, 3));
    expect([...new Uint8Array(normalized as ArrayBuffer)]).toEqual([2, 3]);
  });

  it.each(["DataView", "Uint16Array"])(
    "uses the internal byte window of a foreign %s",
    async (name) => {
      const view = runInNewContext(
        `new ${name}(Uint8Array.of(90, 91, 1, 2, 92, 93).buffer, 2, ${name === "DataView" ? 2 : 1})`,
      ) as ArrayBufferView;
      Object.defineProperties(view, { byteLength: { value: 6 }, byteOffset: { value: 0 } });
      const normalized = await normalizeWebSocketMessageData(view);
      expect([...new Uint8Array(normalized as ArrayBuffer)]).toEqual([1, 2]);
    },
  );

  it("strictly parses bounded acknowledgement messages", () => {
    expect(decodeOutputAcknowledgement('{"type":"ack","bytes":42}')).toBe(42);
    for (const bytes of [0, -1, 1.5, 1_048_577, "42", true, null]) {
      expect(decodeOutputAcknowledgement(JSON.stringify({ type: "ack", bytes }))).toBeNull();
    }
    expect(decodeOutputAcknowledgement("not json")).toBeNull();
  });
});

function noop(): void {}
