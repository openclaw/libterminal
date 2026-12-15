import { expect, test } from "@playwright/test";

test("decodes a session ID while retaining its resizable frame payload", async ({ page }) => {
  await page.goto("/xterm");
  const result = await page.evaluate(async () => {
    const moduleUrl = "/dist/protocol.js";
    const protocol = (await import(moduleUrl)) as typeof import("../../src/protocol.js");
    const sessionId = "\uFEFF終端";
    const wire = protocol.encodeTerminalFrame({
      type: protocol.TerminalMessageType.Output,
      sessionId,
      payload: Uint8Array.of(65, 66),
    });
    const Resizable: new (n: number, options: { maxByteLength: number }) => ArrayBuffer =
      ArrayBuffer;
    const buffer = new Resizable(wire.length + 3, { maxByteLength: wire.length + 8 });
    const bytes = new Uint8Array(buffer, 3);
    bytes.set(wire);
    const frame = protocol.decodeTerminalFrame(new DataView(buffer, 3));
    const fallible = protocol.tryDecodeTerminalFrame(bytes);
    frame.payload[0] = 99;
    return [frame.sessionId, fallible?.sessionId, frame.payload.buffer === buffer, bytes.at(-2)];
  });
  expect(result).toEqual(["\uFEFF終端", "\uFEFF終端", true, 99]);
});

test("decodes a JSON payload from a resizable byte window", async ({ page }) => {
  await page.goto("/xterm");
  const result = await page.evaluate(async () => {
    const moduleUrl = "/dist/protocol.js";
    const { decodeJsonPayload, encodeJsonPayload } = (await import(
      moduleUrl
    )) as typeof import("../../src/protocol.js");
    const wire = encodeJsonPayload({ message: "終端" });
    const Resizable: new (n: number, options: { maxByteLength: number }) => ArrayBuffer =
      ArrayBuffer;
    const buffer = new Resizable(wire.length + 4, { maxByteLength: wire.length + 12 });
    const bytes = new Uint8Array(buffer, 2, wire.length);
    bytes.set(wire);
    return decodeJsonPayload(bytes);
  });
  expect(result).toEqual({ message: "終端" });
});

test("streams split UTF-8 characters from resizable byte windows", async ({ page }) => {
  await page.goto("/xterm");
  const text = await page.evaluate(async () => {
    const moduleUrl = "/dist/testing.js";
    const { terminalText } = (await import(moduleUrl)) as typeof import("../../src/testing.js");
    const Resizable: new (n: number, options: { maxByteLength: number }) => ArrayBuffer =
      ArrayBuffer;
    const buffer = new Resizable(8, { maxByteLength: 16 });
    const bytes = new Uint8Array(buffer, 2, 4);
    bytes.set(new TextEncoder().encode("🦊"));
    return terminalText([bytes.subarray(0, 2), bytes.subarray(2)]);
  });
  expect(text).toBe("🦊");
});
