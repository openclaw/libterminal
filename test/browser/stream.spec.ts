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
