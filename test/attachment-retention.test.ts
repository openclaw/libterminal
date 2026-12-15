import { PassThrough } from "node:stream";
import { promiseHooks } from "node:v8";
import { expect, it } from "vitest";
import { attachLocalStdio } from "../src/node.js";
import { attachTerminalStream } from "../src/stream.js";

it.each(["renderer", "stdio"])(
  "bounds pending promise reactions during a %s attachment",
  async (kind) => {
    const chunks = 64;
    const source = (async function* () {
      for (let i = 0; i < chunks; i++) {
        yield Uint8Array.of(i);
      }
    })();
    const signal = new AbortController().signal;
    const pending = new WeakMap<Promise<unknown>, number>();
    let maxReactions = 0;
    const stop = promiseHooks.createHook({
      init(promise, parent) {
        pending.set(promise, 0);
        if (parent && pending.has(parent)) {
          const count = pending.get(parent)! + 1;
          pending.set(parent, count);
          maxReactions = Math.max(maxReactions, count);
        }
      },
      settled(promise) {
        pending.delete(promise);
      },
    });
    try {
      if (kind === "renderer") {
        await attachTerminalStream({ write() {} }, source, signal);
      } else {
        await attachLocalStdio(
          { output: source, close: async () => {} },
          {
            signal,
            stdin: new PassThrough() as unknown as NodeJS.ReadStream,
            stdout: new PassThrough() as unknown as NodeJS.WriteStream,
          },
        );
      }
    } finally {
      stop();
    }
    // Racing every chunk against a single pending interrupt retains one reaction per chunk.
    expect(maxReactions).toBeLessThan(chunks);
  },
);
