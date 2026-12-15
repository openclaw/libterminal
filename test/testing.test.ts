import { describe, expect, it } from "vitest";
import {
  collectTerminalOutput,
  createFakeTerminalDuplex,
  ManualClock,
  LIBTERMINAL_EXPORTS,
  terminalBytes,
  terminalText,
} from "../src/testing.js";

describe("testing helpers", () => {
  it("strips only an initial UTF-8 BOM at every chunk boundary", () => {
    const bom = [0xef, 0xbb, 0xbf];
    const cases: [number[], string][] = [
      [bom, ""],
      [[...bom, ...bom], "\uFEFF"],
      [[0xe7, ...bom], "\uFFFD\uFEFF"],
      [[0xe7, 0x41, ...bom], "\uFFFDA\uFEFF"],
      [[0xf0, 0x9f, ...bom, 0x41], "\uFFFD\uFEFFA"],
    ];
    for (const [values, expected] of cases) {
      const bytes = Uint8Array.from(values);
      for (let i = 0; i <= bytes.length; i++) {
        for (let j = i; j <= bytes.length; j++) {
          expect(
            terminalText([bytes.subarray(0, i), bytes.subarray(i, j), bytes.subarray(j)]),
          ).toBe(expected);
        }
      }
    }
  });

  it("keeps the published entrypoint list stable across consumers", () => {
    const entry = LIBTERMINAL_EXPORTS[0];
    try {
      expect(Reflect.set(LIBTERMINAL_EXPORTS, 0, "replacement")).toBe(false);
      expect(LIBTERMINAL_EXPORTS[0]).toBe("@openclaw/libterminal");
    } finally {
      Reflect.set(LIBTERMINAL_EXPORTS, 0, entry);
    }
  });

  it("records owned copies of Buffer writes", async () => {
    const terminal = createFakeTerminalDuplex();
    const source = Buffer.from("_input_").subarray(1, 6);
    await terminal.write?.(source);
    source.fill(120);
    expect(terminalText(terminal.writes)).toBe("input");
    await terminal.close();
  });

  it("preserves a waiting reader when output capture fails", async () => {
    const terminal = createFakeTerminalDuplex();
    const iterator = terminal.output[Symbol.asyncIterator]();
    let delivered: IteratorResult<Uint8Array> | undefined;
    void iterator.next().then((result) => {
      delivered = result;
    });
    const chunk = Uint8Array.of(1);
    structuredClone(chunk.buffer, { transfer: [chunk.buffer] });
    expect(() => terminal.emitOutput(chunk)).toThrow(TypeError);
    terminal.emitOutput(Uint8Array.of(7));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(delivered).toEqual({ done: false, value: Uint8Array.of(7) });
    await terminal.close();
  });

  it.each([false, true])("copies Buffer output with a waiting reader: %s", async (waiting) => {
    const terminal = createFakeTerminalDuplex();
    const iterator = terminal.output[Symbol.asyncIterator]();
    const pending = waiting ? iterator.next() : undefined;
    const source = Buffer.from("_output_").subarray(1, 7);
    terminal.emitOutput(source);
    source.fill(120);
    expect(terminalText([(await (pending ?? iterator.next())).value])).toBe("output");
    await terminal.close();
  });

  it("leaves the source untouched for a zero output limit", async () => {
    const terminal = createFakeTerminalDuplex();
    terminal.emitOutput(terminalBytes("first"));
    terminal.endOutput();
    expect(await collectTerminalOutput(terminal.output, 0)).toEqual([]);
    expect(terminalText(await collectTerminalOutput(terminal.output))).toBe("first");
  });

  it("decodes each yielded chunk before the producer reuses its storage", () => {
    const byte = new Uint8Array(1);
    function* stream() {
      for (const value of terminalBytes("\uFEFFa€b")) {
        byte[0] = value;
        yield byte;
      }
    }
    expect(terminalText(stream())).toBe("a€b");
  });

  it("collects a stable snapshot when a source reuses a Buffer", async () => {
    const buffer = Buffer.from("one");
    async function* source() {
      yield buffer;
      buffer.write("two");
      yield buffer;
    }
    expect(terminalText(await collectTerminalOutput(source()))).toBe("onetwo");
  });

  it("drives a fake terminal duplex", async () => {
    const terminal = createFakeTerminalDuplex();
    terminal.emitOutput(terminalBytes("hello"));
    terminal.endOutput();
    expect(terminalText(await collectTerminalOutput(terminal.output))).toBe("hello");
    await terminal.write?.(terminalBytes("input"));
    await terminal.resize?.({ columns: 80, rows: 24 });
    await terminal.close("done");
    expect(terminalText(terminal.writes)).toBe("input");
    expect(terminal.sizes).toEqual([{ columns: 80, rows: 24 }]);
    expect(terminal.closeReasons).toEqual(["done"]);
  });

  it("rejects invalid timer deadlines before changing clock state", () => {
    const clock = new ManualClock();
    const events: number[] = [];
    const record = () => events.push(clock.now());
    for (const delay of [NaN, Infinity, -Infinity]) {
      expect(() => clock.setTimeout(record, delay)).toThrow(RangeError);
    }
    clock.setTimeout(record, -1);
    clock.advanceBy(Number.MAX_VALUE);
    expect(events).toEqual([0]);
    expect(() => clock.setTimeout(record, Number.MAX_VALUE)).toThrow(RangeError);
    expect(() => clock.advanceBy(Number.MAX_VALUE)).toThrow(RangeError);
    expect(() => clock.setTimeout(record, 1)).toThrow(RangeError);
    expect(() => clock.advanceBy(1)).toThrow(RangeError);
    expect(clock.now()).toBe(Number.MAX_VALUE);
  });

  it("keeps time monotonic when a callback advances the clock", () => {
    const clock = new ManualClock();
    const observed: number[] = [];
    clock.setTimeout(() => {
      observed.push(clock.now());
      clock.advanceBy(20);
    }, 5);
    clock.setTimeout(() => observed.push(clock.now()), 15);
    clock.advanceBy(10);
    expect(observed).toEqual([5, 15]);
    expect(clock.now()).toBe(25);
  });

  it("runs manual-clock tasks deterministically", () => {
    const clock = new ManualClock();
    const events: string[] = [];
    clock.setTimeout(() => events.push("later"), 20);
    const cancelled = clock.setTimeout(() => events.push("never"), 5);
    clock.clearTimeout(cancelled);
    clock.setTimeout(() => events.push("first"), 10);
    clock.advanceBy(15);
    expect(events).toEqual(["first"]);
    expect(clock.now()).toBe(15);
    clock.advanceBy(5);
    expect(events).toEqual(["first", "later"]);
  });
});
import { Buffer } from "node:buffer";
