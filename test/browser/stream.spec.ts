import { expect, test } from "@playwright/test";

test("keeps a batch buffered when its interval exceeds a native timeout", async ({ page }) => {
  await page.goto("/xterm");
  const result = await page.evaluate(async () => {
    const moduleUrl = "/dist/stream.js";
    const { BatchPublisher } = (await import(moduleUrl)) as typeof import("../../src/stream.js");
    const batches: number[][] = [];
    const publisher = new BatchPublisher(
      async (chunk) => {
        batches.push(Array.from(chunk));
      },
      { flushIntervalMs: 2_147_483_648 },
    );
    publisher.write(Uint8Array.of(7));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const beforeStop = batches.length;
    await publisher.stop();
    return { beforeStop, batches };
  });
  expect(result).toEqual({ beforeStop: 0, batches: [[7]] });
});

test("preserves a write failure through abort-listener cleanup in Window and Worker", async ({
  page,
}) => {
  await page.goto("/xterm");
  const outcomes = await page.evaluate(async () => {
    const entry = new URL("/dist/stream.js", location.href).href;
    const code = `
      import { attachTerminalStream } from ${JSON.stringify(entry)};
      export async function observe() {
        const signal = new AbortController().signal;
        const remove = signal.removeEventListener.bind(signal);
        let removals = 0, returns = 0;
        signal.removeEventListener = (...args) => {
          remove(...args);
          removals++;
          throw new Error("listener removal failed");
        };
        async function* source() {
          try { yield Uint8Array.of(1); } finally { returns++; }
        }
        const failure = new Error("write failed");
        try { await attachTerminalStream({ write() { throw failure; } }, source(), signal); }
        catch (error) { return [error === failure, removals, returns]; }
        throw new Error("expected write failure");
      }
    `;
    const module = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const workerModule = URL.createObjectURL(
      new Blob(
        [`import { observe } from ${JSON.stringify(module)}; postMessage(await observe());`],
        {
          type: "text/javascript",
        },
      ),
    );
    const worker = new Worker(workerModule, { type: "module" });
    try {
      const remote = new Promise<unknown>((resolve, reject) => {
        worker.addEventListener("message", (event) => resolve(event.data), { once: true });
        worker.addEventListener("error", (event) => reject(new Error(event.message)), {
          once: true,
        });
      });
      return await Promise.all([import(module).then(({ observe }) => observe()), remote]);
    } finally {
      worker.terminate();
      URL.revokeObjectURL(workerModule);
      URL.revokeObjectURL(module);
    }
  });
  expect(outcomes).toEqual([
    [true, 1, 1],
    [true, 1, 1],
  ]);
});
