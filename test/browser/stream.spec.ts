import { expect, test, type Page } from "@playwright/test";

test("isolates stream entry instances and forwards the canonical browser attachment", async ({
  page,
}) => {
  await page.goto("/xterm");
  const identities = await page.evaluate(async () => {
    const entry = "/dist/stream.js";
    const browserEntry = "/dist/browser.js";
    const canonical: typeof import("../../src/stream.js") = await import(entry);
    const other: typeof canonical = await import(entry + "?instance=other");
    const browser: typeof import("../../src/browser.js") = await import(browserEntry);
    return {
      separateFanout: !(new canonical.TerminalFanout() instanceof other.TerminalFanout),
      separateReplay: canonical.BoundedReplayBuffer !== other.BoundedReplayBuffer,
      separatePublisher: canonical.BatchPublisher !== other.BatchPublisher,
      separateAttachment: canonical.attachTerminalStream !== other.attachTerminalStream,
      browserAttachment: canonical.attachTerminalStream === browser.attachTerminalStream,
    };
  });
  expect(identities).toEqual({
    separateFanout: true,
    separateReplay: true,
    separatePublisher: true,
    separateAttachment: true,
    browserAttachment: true,
  });
});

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

test("replays independent whole chunks in Window and Worker", async ({ page }) => {
  const probe = `
      export async function observe() {
        const fanout = new stream.TerminalFanout({ subscriberBufferBytes: 4 });
        fanout.publish(Uint8Array.of(1, 2));
        fanout.publish(Uint8Array.of(3));
        fanout.publish(Uint8Array.of(4, 5));
        const first = fanout.subscribe("one");
        const second = fanout.subscribe("two");
        fanout.close();
        for await (const chunk of first) chunk.fill(0);
        const result = [];
        for await (const chunk of second) result.push([...chunk]);
        return result;
      }
    `;
  const outcomes = await observeInBoth(page, probe);
  for (const result of outcomes) {
    expect(result).toEqual([[3], [4, 5]]);
  }
});

test("preserves a write failure through abort-listener cleanup in Window and Worker", async ({
  page,
}) => {
  const probe = `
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
        try { await stream.attachTerminalStream({ write() { throw failure; } }, source(), signal); }
        catch (error) { return [error === failure, removals, returns]; }
        throw new Error("expected write failure");
      }
    `;
  const outcomes = await observeInBoth(page, probe);
  expect(outcomes).toEqual([
    [true, 1, 1],
    [true, 1, 1],
  ]);
});

async function observeInBoth(page: Page, source: string) {
  await page.goto("/xterm");
  return page.evaluate(async (script) => {
    const entry = new URL("/dist/stream.js", location.href).href;
    const code = `import * as stream from ${JSON.stringify(entry)};\n${script}`;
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
  }, source);
}
