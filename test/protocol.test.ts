import { describe, expect, it, vi } from "vitest";
import protocol from "../protocol/terminal-v2.json";
import { LibterminalError } from "../src/index.js";
import {
  decodeAckPayload,
  decodeJsonPayload,
  decodeResizePayload,
  decodeSubscribePayload,
  decodeTerminalFrame,
  encodeAckPayload,
  encodeJsonPayload,
  encodeResizePayload,
  encodeSubscribePayload,
  encodeTerminalFrame,
  TerminalMessageType,
  tryDecodeTerminalFrame,
  TerminalSubscribeFlags,
} from "../src/protocol.js";
import { terminalText } from "../src/testing.js";

const { vectors } = protocol;

describe("terminal protocol v2", () => {
  it("keeps wire tags and subscription flag values stable across consumers", () => {
    try {
      Reflect.set(TerminalMessageType, "Hello", TerminalMessageType.Stop);
      Reflect.set(TerminalSubscribeFlags, "Output", TerminalSubscribeFlags.Events);
      const wire = encodeTerminalFrame({ type: TerminalMessageType.Hello });
      expect(wire[3]).toBe(1);
      expect(TerminalSubscribeFlags.Output).toBe(1);
    } finally {
      Reflect.set(TerminalMessageType, "Hello", 1);
      Reflect.set(TerminalSubscribeFlags, "Output", 1);
    }
  });

  it("rejects oversized session IDs before allocating their UTF-8 encoding", () => {
    const sessionId = "界".repeat(4097);
    const encode = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      expect(() => encodeTerminalFrame({ type: TerminalMessageType.Ping, sessionId })).toThrow(
        "session id exceeds 4096 bytes",
      );
      expect(encode).not.toHaveBeenCalledWith(sessionId);
    } finally {
      encode.mockRestore();
    }
  });

  it("encodes the frame tag and dimensions that were validated", () => {
    let tagReads = 0;
    const frame = encodeTerminalFrame({
      get type() {
        return ++tagReads === 1 ? TerminalMessageType.Ping : TerminalMessageType.Pong;
      },
    });
    expect(decodeTerminalFrame(frame).type).toBe(TerminalMessageType.Ping);
    const size = { columns: 80, rows: 24 };
    const subscribe = encodeSubscribePayload({
      get columns() {
        return size.columns;
      },
      rows: 24,
      get flags() {
        size.columns = 0;
        return 1;
      },
    });
    expect(decodeSubscribePayload(subscribe).columns).toBe(80);
    let reads = 0;
    const resize = encodeResizePayload({
      get columns() {
        return ++reads === 1 ? 80 : 0;
      },
      rows: 24,
    });
    expect(decodeResizePayload(resize)).toEqual({ columns: 80, rows: 24 });
  });

  it("rejects a noninteger column before reading rows", () => {
    const rows = vi.fn(() => {
      throw new RangeError("rows unavailable");
    });
    expect(() =>
      encodeResizePayload({
        columns: NaN,
        get rows(): number {
          return rows();
        },
      }),
    ).toThrowError(expect.objectContaining({ code: "invalid_terminal_size" }));
    expect(rows).not.toHaveBeenCalled();
  });

  it("keeps Node Buffer payload subviews and checks the byte length of control views", () => {
    const input = Buffer.from(
      encodeTerminalFrame({ type: TerminalMessageType.Output, payload: Uint8Array.of(65, 66) }),
    );
    const { payload } = decodeTerminalFrame(input);
    expect(Buffer.isBuffer(payload)).toBe(true);
    payload.slice(1)[0] = 67;
    expect(input.at(-1)).toBe(67);
    const ack = Uint8Array.of(7, 0, 0, 0);
    expect(decodeAckPayload(new DataView(ack.buffer))).toBe(7);
    expect(decodeAckPayload(new Uint16Array(ack.buffer))).toBe(7);
    expect(() => decodeAckPayload(new Uint16Array(4))).toThrowError(
      expect.objectContaining({ code: "invalid_frame" }),
    );
  });

  it.each([ArrayBuffer, SharedArrayBuffer])(
    "preserves Buffer payloads on expandable memory",
    (Ctor) => {
      const Expandable: new (n: number, options: { maxByteLength: number }) => ArrayBufferLike =
        Ctor;
      const frame = encodeTerminalFrame({
        type: TerminalMessageType.Output,
        payload: Uint8Array.of(65, 66),
      });
      const backing = new Expandable(frame.length, { maxByteLength: frame.length + 8 });
      const buffer = Buffer.from(backing, 0, frame.length);
      buffer.set(frame);
      const payload = decodeTerminalFrame(buffer).payload;
      expect(Buffer.isBuffer(payload)).toBe(true);
      if ("grow" in backing && typeof backing.grow === "function") {
        backing.grow(frame.length + 8);
      } else if ("resize" in backing && typeof backing.resize === "function") {
        backing.resize(frame.length + 8);
      }
      expect([...payload]).toEqual([65, 66]);
      payload.slice(1)[0] = 67;
      expect(buffer.at(-1)).toBe(67);
    },
  );

  it("keeps a Buffer factory from widening the payload window", () => {
    const frame = encodeTerminalFrame({
      type: TerminalMessageType.Output,
      payload: Uint8Array.of(65, 66),
    });
    const source = Buffer.from(new ArrayBuffer(64), 3, frame.length);
    source.set(frame);
    const replacement = Object.assign(() => undefined, {
      isBuffer: () => true,
      from: (buffer: ArrayBuffer) => new Uint8Array(buffer),
    });
    vi.stubGlobal("Buffer", replacement);
    try {
      expect([...decodeTerminalFrame(source).payload]).toEqual([65, 66]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps Buffer behavior when the backing object's public length is shadowed", () => {
    const frame = encodeTerminalFrame({
      type: TerminalMessageType.Output,
      payload: Uint8Array.of(65, 66),
    });
    const input = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
    Object.defineProperty(frame.buffer, "byteLength", { value: 0 });
    const payload = decodeTerminalFrame(input).payload;
    expect(Buffer.isBuffer(payload)).toBe(true);
    expect([...payload]).toEqual([65, 66]);
  });

  it("decodes without running a producer's species hook", () => {
    class ProducerView extends Uint8Array {}
    const frame = encodeTerminalFrame({
      type: TerminalMessageType.Output,
      payload: Uint8Array.of(65, 66),
    });
    const source = new ProducerView(frame);
    const detach = vi.fn(() => {
      structuredClone(source.buffer, { transfer: [source.buffer] });
      throw new RangeError("species unavailable");
    });
    Object.defineProperty(source, "constructor", { get: detach });
    const result = decodeTerminalFrame(source);
    expect([...result.payload]).toEqual([65, 66]);
    expect(detach).not.toHaveBeenCalled();
  });

  it("reports unreadable DataViews through the protocol error code", () => {
    const data = new DataView(new ArrayBuffer(20));
    structuredClone(data.buffer, { transfer: [data.buffer] });
    for (const decode of [
      decodeTerminalFrame,
      decodeAckPayload,
      decodeResizePayload,
      decodeSubscribePayload,
    ]) {
      expect(() => decode(data)).toThrowError(expect.objectContaining({ code: "invalid_frame" }));
    }
  });

  it.each(["shrink", "transfer"])(
    "reads an invalidated text window as empty after %s",
    (action) => {
      const Resizable: new (n: number, options: { maxByteLength: number }) => ArrayBuffer =
        ArrayBuffer;
      const buffer = new Resizable(8, { maxByteLength: 12 });
      const bytes = new Uint8Array(buffer, 2, 4);
      if (action === "transfer") {
        structuredClone(buffer, { transfer: [buffer] });
      } else {
        if (!("resize" in buffer) || typeof buffer.resize !== "function") {
          throw new Error("expected a resizable buffer");
        }
        buffer.resize(3);
      }
      const symbol = new TextEncoder().encode("終");
      expect(terminalText([symbol.subarray(0, 1), bytes, symbol.subarray(1)])).toBe("終");
      expect(() => decodeJsonPayload(bytes)).toThrowError(
        expect.objectContaining({ code: "invalid_frame", cause: expect.any(SyntaxError) }),
      );
    },
  );

  it("checks the byte window of a wider frame view", () => {
    const frame = encodeTerminalFrame({ type: TerminalMessageType.Ping });
    const padded = new Uint8Array(frame.length * 2);
    padded.set(frame);
    expect(tryDecodeTerminalFrame(new Uint16Array(padded.buffer))).toBeNull();
  });

  it("keeps a decoded payload fixed across shrink and regrowth", () => {
    const wire = encodeTerminalFrame({
      type: TerminalMessageType.Output,
      payload: Uint8Array.of(65, 66),
    });
    const Resizable: new (n: number, options: { maxByteLength: number }) => ArrayBuffer =
      ArrayBuffer;
    const backing = new Resizable(wire.length, { maxByteLength: wire.length + 4 });
    const bytes = new Uint8Array(backing);
    bytes.set(wire);
    const { payload } = decodeTerminalFrame(bytes);
    if (!("resize" in backing) || typeof backing.resize !== "function") {
      throw new Error("expected a resizable buffer");
    }
    backing.resize(wire.length - 1);
    expect(payload.byteLength).toBe(0);
    payload[0] = 99;
    backing.resize(wire.length);
    expect([...payload]).toEqual([65, 0]);
  });

  it("keeps the wire payload fixed if a subclass creates length-tracking views", () => {
    const Growable: new (n: number, options: { maxByteLength: number }) => SharedArrayBuffer =
      SharedArrayBuffer;
    const frame = encodeTerminalFrame({
      type: TerminalMessageType.Output,
      payload: Uint8Array.of(1, 2),
    });
    const shared = new Growable(frame.length, { maxByteLength: frame.length + 4 });
    class TrackingView extends Uint8Array<SharedArrayBuffer> {
      constructor(buffer: SharedArrayBuffer, offset = 0) {
        super(buffer, offset);
      }
    }
    const source = new TrackingView(shared);
    source.set(frame);
    const decoded = decodeTerminalFrame(source);
    if (!("grow" in shared) || typeof shared.grow !== "function") {
      throw new Error("expected shared growth");
    }
    shared.grow(frame.length + 4);
    expect([...decoded.payload]).toEqual([1, 2]);
  });

  it("decodes a Buffer even if its optional species is unreadable", () => {
    const source = Buffer.from(
      encodeTerminalFrame({ type: TerminalMessageType.Output, payload: Uint8Array.of(42) }),
    );
    Object.defineProperty(source, "constructor", {
      get() {
        throw new RangeError("unavailable");
      },
    });
    expect([...decodeTerminalFrame(source).payload]).toEqual([42]);
  });

  it("decodes the actual view and preserves payload aliasing", () => {
    const frame = encodeTerminalFrame({
      type: TerminalMessageType.Output,
      sessionId: "ab",
      payload: Uint8Array.of(42),
    });
    const block = new Uint8Array(frame.length + 8);
    block.set(frame, 4);
    const input = block.subarray(4, 4 + frame.length);
    Object.defineProperties(input, {
      byteOffset: { value: 0 },
      buffer: { value: new ArrayBuffer(0) },
      subarray: { value: () => Uint8Array.of(99) },
    });
    const decoded = decodeTerminalFrame(input);
    expect(decoded.sessionId).toBe("ab");
    expect(decoded.payload).toEqual(Uint8Array.of(42));
    decoded.payload[0] = 21;
    expect(input.at(-1)).toBe(21);
  });

  it("rejects trailing bytes even when an instance reports the expected size", () => {
    const frame = encodeTerminalFrame({ type: TerminalMessageType.Ping });
    const trailing = new Uint8Array(frame.length + 1);
    trailing.set(frame);
    Object.defineProperty(trailing, "byteLength", { value: frame.length });
    expect(tryDecodeTerminalFrame(trailing)).toBeNull();
    for (const [size, decode] of [
      [4, decodeAckPayload],
      [8, decodeResizePayload],
      [20, decodeSubscribePayload],
    ] as const) {
      const data = new Uint8Array(size + 1);
      Object.defineProperty(data, "byteLength", { value: size });
      expect(() => decode(data)).toThrowError(expect.objectContaining({ code: "invalid_frame" }));
    }
  });

  it("writes the actual payload extent even when a typed array shadows its length", () => {
    const payload = Uint8Array.of(42, 43);
    Object.defineProperties(payload, { length: { value: 1 }, byteLength: { value: 1 } });
    const frame = encodeTerminalFrame({ type: TerminalMessageType.Output, payload });
    expect([...decodeTerminalFrame(frame).payload]).toEqual([42, 43]);
  });

  it("copies the framed extent when a shared backing buffer grows before the copy", () => {
    const GrowableBuffer: new (
      bytes: number,
      options: { maxByteLength: number },
    ) => SharedArrayBuffer = SharedArrayBuffer;
    const shared = new GrowableBuffer(3, { maxByteLength: 8 });
    const payload = new Uint8Array(shared, 1);
    payload.set([42, 43]);
    const copy = vi.spyOn(Uint8Array.prototype, "set").mockImplementationOnce(function (
      this: Uint8Array,
      bytes,
      offset,
    ) {
      copy.mockRestore();
      if (!("grow" in shared) || typeof shared.grow !== "function") {
        throw new Error("expected growable shared memory");
      }
      shared.grow(8);
      this.set(bytes, offset);
    });
    try {
      const frame = encodeTerminalFrame({ type: TerminalMessageType.Output, payload });
      expect([...decodeTerminalFrame(frame).payload]).toEqual([42, 43]);
    } finally {
      copy.mockRestore();
    }
  });

  it("distinguishes a genuinely empty payload from an out-of-bounds resizable view", () => {
    const ResizableBuffer: new (bytes: number, options: { maxByteLength: number }) => ArrayBuffer =
      ArrayBuffer;
    const buffer = new ResizableBuffer(8, { maxByteLength: 16 });
    const invalid = new Uint8Array(buffer, 4, 4);
    const empty = new Uint8Array(buffer, 0, 0);
    if (!("resize" in buffer) || typeof buffer.resize !== "function") {
      throw new Error("expected a resizable buffer");
    }
    buffer.resize(2);
    const type = TerminalMessageType.Output;
    expect(() => encodeTerminalFrame({ type, payload: invalid })).toThrow(TypeError);
    expect(decodeTerminalFrame(encodeTerminalFrame({ type, payload: empty })).payload.length).toBe(
      0,
    );
  });

  it("matches the canonical output and ping frame vectors", () => {
    expect(
      hex(
        encodeTerminalFrame({
          type: TerminalMessageType.Output,
          sessionId: "IS-123",
          payload: Uint8Array.from([0, 1, 2, 255]),
        }),
      ),
    ).toBe(vectors.outputFrame);
    expect(hex(encodeTerminalFrame({ type: TerminalMessageType.Ping }))).toBe(vectors.pingFrame);
  });

  it("round-trips each wire type at its exact byte limits and rejects every truncated prefix", () => {
    for (const type of Object.values(TerminalMessageType)) {
      for (const sessionId of ["", "\0", "\uFEFF", "a界🦊"]) {
        const payload = Uint8Array.of(9, 0, 255, 7).subarray(1, 3);
        const idLength = new TextEncoder().encode(sessionId).length;
        const limits = {
          maxSessionIdBytes: idLength,
          maxFrameBytes: 12 + idLength + payload.length,
        };
        const params = { type, sessionId, payload };
        const encoded = encodeTerminalFrame(params, limits);
        expect(encoded.byteLength).toBe(limits.maxFrameBytes);
        expect(decodeTerminalFrame(encoded, limits)).toEqual(params);
        for (let length = 0; length < encoded.length; length++) {
          expect(tryDecodeTerminalFrame(encoded.subarray(0, length), limits)).toBeNull();
        }
        expect(tryDecodeTerminalFrame(encoded, { maxFrameBytes: encoded.length - 1 })).toBeNull();
      }
    }
  });

  it("matches the canonical control payload vectors", () => {
    expect(
      hex(
        encodeSubscribePayload({
          flags: 13,
          columns: 144,
          rows: 41,
        }),
      ),
    ).toBe(vectors.subscribe);
    expect(hex(encodeResizePayload({ columns: 132, rows: 43 }))).toBe(vectors.resize);
    expect(hex(encodeAckPayload(65_535))).toBe(vectors.ack);
  });

  it("round-trips frames and payloads", () => {
    const frame = decodeTerminalFrame(fromHex(vectors.outputFrame));
    expect(frame.type).toBe(TerminalMessageType.Output);
    expect(frame.sessionId).toBe("IS-123");
    expect([...frame.payload]).toEqual([0, 1, 2, 255]);
    expect(decodeSubscribePayload(fromHex(vectors.subscribe))).toEqual({
      flags: 13,
      snapshotMinIntervalMs: 0,
      snapshotMaxIntervalMs: 0,
      columns: 144,
      rows: 41,
    });
    expect(decodeResizePayload(fromHex(vectors.resize))).toEqual({ columns: 132, rows: 43 });
    expect(decodeAckPayload(fromHex(vectors.ack))).toBe(65_535);
  });

  it.each(["\uFEFFsession", "\uFEFF", "\uFEFF\uFEFFsession", "終端🙂"])(
    "preserves the exact session identity %j",
    (sessionId) => {
      const frame = encodeTerminalFrame({ type: TerminalMessageType.Input, sessionId });
      expect(decodeTerminalFrame(frame).sessionId).toBe(sessionId);
    },
  );

  it.each(["\ud800", "\udfff", "s\ud800x", "\ud800\ud800", "🦊\udc00"])(
    "rejects session IDs that UTF-8 cannot preserve",
    (sessionId) => {
      expect(() =>
        encodeTerminalFrame({ type: TerminalMessageType.Input, sessionId }),
      ).toThrowError(expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_frame" }));
    },
  );

  it("keeps JSON byte-order marker handling separate from session identities", () => {
    const payload = new TextEncoder().encode('\uFEFF{"ready":true}');
    expect(decodeJsonPayload(payload)).toEqual({ ready: true });
  });

  it("allows default subscribe dimensions without relaxing resize validation", () => {
    const defaults = encodeSubscribePayload({
      flags: 1,
      columns: 0,
      rows: 0,
    });
    expect(decodeSubscribePayload(defaults)).toEqual({
      flags: 1,
      snapshotMinIntervalMs: 0,
      snapshotMaxIntervalMs: 0,
      columns: 0,
      rows: 0,
    });
    expect(() => encodeSubscribePayload({ flags: 1, columns: 0, rows: 24 })).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_terminal_size" }),
    );
    const mixed = defaults.slice();
    new DataView(mixed.buffer).setUint32(16, 24, true);
    expect(() => decodeSubscribePayload(mixed)).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_terminal_size" }),
    );
    expect(() => encodeResizePayload({ columns: 0, rows: 0 })).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_terminal_size" }),
    );
  });

  it("rejects subscribe fields outside the unsigned 32-bit range", () => {
    for (const params of [
      { flags: -1 },
      { flags: 1.5 },
      { flags: Number.NaN },
      { flags: 0x1_0000_0000 },
      { flags: 1, snapshotMinIntervalMs: -1 },
      { flags: 1, snapshotMaxIntervalMs: 1.5 },
    ]) {
      expect(() =>
        encodeSubscribePayload({
          columns: 80,
          rows: 24,
          ...params,
        }),
      ).toThrowError(expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_frame" }));
    }
  });

  it("rejects unsupported versions and malformed lengths", () => {
    expect(() =>
      encodeTerminalFrame({
        type: 257 as unknown as TerminalMessageType,
        sessionId: "coerced-type",
      }),
    ).toThrowError(expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_frame" }));

    const unsupported = fromHex(vectors.pingFrame);
    unsupported[2] = 99;
    expect(() => decodeTerminalFrame(unsupported)).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "unsupported_protocol" }),
    );

    const malformed = fromHex(vectors.outputFrame);
    malformed[8] = 255;
    expect(() => decodeTerminalFrame(malformed)).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_frame" }),
    );
    expect(tryDecodeTerminalFrame(malformed)).toBeNull();
  });

  it("rejects JSON values that cannot produce a payload", () => {
    expect(() => encodeJsonPayload(undefined)).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_frame" }),
    );
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => encodeJsonPayload(circular)).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_frame" }),
    );
  });
});

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function fromHex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, "hex"));
}
