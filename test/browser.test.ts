import { EventEmitter, getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  TerminalHubClient,
  attachTerminalStream,
  createGhosttyTerminal,
  type GhosttyRuntime,
  type TerminalHubWebSocket,
} from "../src/browser.js";
import { TerminalMessageType, decodeTerminalFrame, encodeTerminalFrame } from "../src/protocol.js";

describe("createGhosttyTerminal", () => {
  it("uses the startup size option it observed", async () => {
    const resize = vi.fn();
    class Terminal extends TestGhosttyTerminal {
      resize = resize;
    }
    let reads = 0;
    const controller = await createGhosttyTerminal({
      parent: {} as HTMLElement,
      autoFit: false,
      runtime: testRuntime(Terminal),
      get size() {
        return ++reads === 1 ? { columns: 100, rows: 25 } : undefined;
      },
    });
    expect(resize).toHaveBeenCalledWith(100, 25);
    expect(reads).toBe(1);
    controller.dispose();
  });

  it("stops a resize when reading dimensions disposes the controller", async () => {
    const resize = vi.fn();
    class Terminal extends TestGhosttyTerminal {
      resize = resize;
    }
    const controller = await createGhosttyTerminal({
      parent: {} as HTMLElement,
      autoFit: false,
      runtime: testRuntime(Terminal),
    });
    expect(() =>
      controller.resize({
        get columns() {
          controller.dispose();
          return 80;
        },
        rows: 24,
      }),
    ).toThrowError(expect.objectContaining({ code: "transport_closed" }));
    expect(resize).not.toHaveBeenCalled();
  });

  it("removes the listener from its original signal and releases handles after removal fails", async () => {
    const signal = new AbortController().signal;
    const replacement = new AbortController().signal;
    const failure = new Error("removal failed");
    const remove = vi.spyOn(signal, "removeEventListener").mockImplementation(() => {
      throw failure;
    });
    const wrongRemove = vi.spyOn(replacement, "removeEventListener");
    const release = vi.fn();
    class Terminal extends TestGhosttyTerminal {
      dispose = release;
    }
    const options = {
      parent: {} as HTMLElement,
      runtime: testRuntime(Terminal),
      signal,
    };
    const controller = await createGhosttyTerminal(options);
    options.signal = replacement;
    expect(() => controller.dispose()).toThrow(failure);
    controller.dispose();
    expect(remove).toHaveBeenCalledOnce();
    expect(wrongRemove).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["terminal", "controller"] as const)(
    "preserves a frozen addon and hands disposal to its %s owner",
    async (owner) => {
      const constructed = new WeakSet<object>();
      const released = vi.fn();
      let installed: { dispose(): void } | undefined;
      class FitAddon extends TestGhosttyFitAddon {
        constructor() {
          super();
          constructed.add(this);
          Object.defineProperty(this, "dispose", { value: released });
          Object.freeze(this);
        }
      }
      class Terminal extends TestGhosttyTerminal {
        loadAddon(addon?: { dispose(): void }) {
          if (!addon || !constructed.has(addon)) {
            throw new Error("unexpected addon identity");
          }
          installed = addon;
        }
        dispose() {
          if (owner === "terminal") {
            installed?.dispose();
          }
        }
      }
      const controller = await createGhosttyTerminal({
        parent: {} as HTMLElement,
        autoFit: false,
        fitAddonOwner: owner,
        runtime: testRuntime(Terminal, FitAddon),
      });
      controller.dispose();
      controller.dispose();
      expect(released).toHaveBeenCalledOnce();
    },
  );

  it.each(["controller", "terminal"] as const)(
    "leaves the mutable %s owner's disposer intact",
    async (owner) => {
      const released = vi.fn();
      const constructed = new WeakSet<TestGhosttyFitAddon>();
      let captured: (() => void) | undefined;
      class FitAddon extends TestGhosttyFitAddon {
        dispose = released;
        constructor() {
          super();
          constructed.add(this);
        }
      }
      class Terminal extends TestGhosttyTerminal {
        loadAddon(fit?: FitAddon) {
          expect(fit && constructed.has(fit)).toBe(true);
          expect(fit?.dispose).toBe(released);
          captured = fit?.dispose;
        }
        dispose() {
          if (owner === "terminal") {
            captured?.();
          }
        }
      }
      const controller = await createGhosttyTerminal({
        parent: {} as HTMLElement,
        fitAddonOwner: owner,
        runtime: testRuntime(Terminal, FitAddon),
      });
      controller.dispose();
      controller.dispose();
      expect(released).toHaveBeenCalledOnce();
    },
  );

  it("retains cleanup when loading an explicitly terminal-owned addon fails", async () => {
    const failure = new Error("load failed");
    const released = vi.fn();
    class FitAddon extends TestGhosttyFitAddon {
      dispose = released;
    }
    class Terminal extends TestGhosttyTerminal {
      loadAddon(addon?: FitAddon) {
        expect(addon).toBeInstanceOf(FitAddon);
        throw failure;
      }
    }
    await expect(
      createGhosttyTerminal({
        parent: {} as HTMLElement,
        fitAddonOwner: "terminal",
        runtime: testRuntime(Terminal, FitAddon),
      }),
    ).rejects.toMatchObject({ cause: failure });
    expect(released).toHaveBeenCalledOnce();
  });

  it.each([undefined, "terminal"] as const)(
    "releases the addon once with Ghostty ownership %s",
    async (fitAddonOwner) => {
      const ghostty = await import("ghostty-web");
      const failure = new Error("open failed");
      const released: string[] = [];
      class Terminal extends ghostty.Terminal {
        open() {
          throw failure;
        }
        dispose() {
          super.dispose();
          released.push("terminal");
        }
      }
      class FitAddon extends ghostty.FitAddon {
        dispose() {
          released.push("addon");
          if (released.length > 1) {
            throw new Error("addon disposed twice");
          }
          super.dispose();
        }
      }
      await expect(
        createGhosttyTerminal({
          parent: {} as HTMLElement,
          fitAddonOwner,
          runtime: { ghostty: {} as never, Terminal, FitAddon },
        }),
      ).rejects.toMatchObject({ cause: failure });
      expect(released).toEqual(["addon", "terminal"]);
    },
  );

  it.each(["loadAddon", "open"])("releases both renderer handles if %s throws", async (phase) => {
    const failure = new Error(phase);
    const released: string[] = [];
    class Terminal extends TestGhosttyTerminal {
      loadAddon() {
        if (phase === "loadAddon") {
          throw failure;
        }
      }
      open() {
        if (phase === "open") {
          throw failure;
        }
      }
      dispose() {
        released.push("terminal");
      }
    }
    class FitAddon extends TestGhosttyFitAddon {
      dispose() {
        released.push("addon");
        throw new Error("cleanup failed");
      }
    }
    const created = createGhosttyTerminal({
      parent: {} as HTMLElement,
      runtime: testRuntime(Terminal, FitAddon),
    });
    await expect(created).rejects.toMatchObject({ cause: failure });
    expect(released).toEqual(["addon", "terminal"]);
  });

  it.each(["dispose", "startup"])(
    "releases every renderer handle after a %s failure",
    async (when) => {
      const failure = new Error("input disposal failed");
      const startup = new Error("fit failed");
      const calls: string[] = [];
      class Terminal extends TestGhosttyTerminal {
        onData() {
          return {
            dispose() {
              calls.push("input");
              throw failure;
            },
          };
        }
        onResize() {
          return {
            dispose() {
              calls.push("resize");
            },
          };
        }
        dispose() {
          calls.push("terminal");
        }
      }
      class FitAddon extends TestGhosttyFitAddon {
        fit() {
          if (when === "startup") {
            throw startup;
          }
        }
        dispose() {
          calls.push("fit");
        }
      }
      const created = createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(Terminal, FitAddon),
      });
      if (when === "startup") {
        await expect(created).rejects.toMatchObject({ cause: startup });
      } else {
        const controller = await created;
        expect(() => controller.dispose()).toThrow(failure);
        controller.dispose();
      }
      expect(calls).toEqual(["input", "resize", "fit", "terminal"]);
    },
  );

  it.each(["resize", "fit", "ready"])("rejects cancellation during %s startup", async (phase) => {
    const abort = new AbortController();
    const reason = new Error("cancelled during startup");
    const dispose = vi.fn();
    const statuses: string[] = [];
    class Terminal extends TestGhosttyTerminal {
      resize(): void {
        abort.abort(reason);
      }
      dispose = dispose;
    }
    class FitAddon extends TestGhosttyFitAddon {
      fit(): void {
        if (phase === "fit") {
          abort.abort(reason);
        }
      }
    }
    await expect(
      createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(Terminal, FitAddon),
        size: phase === "resize" ? { columns: 40, rows: 10 } : undefined,
        signal: abort.signal,
        onStatus: ({ state }) => {
          statuses.push(state);
          if (phase === "ready" && state === "ready") {
            abort.abort(reason);
          }
        },
      }),
    ).rejects.toBe(reason);
    expect(dispose).toHaveBeenCalledOnce();
    expect(statuses).toEqual(phase === "ready" ? ["loading", "ready"] : ["loading"]);
  });

  it.each(["data", "resize"])(
    "ignores an already-dispatched %s callback after disposal",
    async (event) => {
      const emitter = new EventEmitter();
      const abort = new AbortController();
      emitter.once(event, () => abort.abort());
      class Terminal extends TestGhosttyTerminal {
        onData(handler: (data: string) => void) {
          emitter.on("data", handler);
          return {
            dispose: () => {
              emitter.off("data", handler);
            },
          };
        }
        onResize(handler: (size: { cols: number; rows: number }) => void) {
          emitter.on("resize", handler);
          return {
            dispose: () => {
              emitter.off("resize", handler);
            },
          };
        }
      }
      const onData = vi.fn();
      const onResize = vi.fn();
      await createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(Terminal),
        signal: abort.signal,
        onData,
        onResize,
        readOnly: false,
        autoFit: false,
      });
      emitter.emit(event, event === "data" ? "late" : { cols: 80, rows: 24 });
      expect(onData).not.toHaveBeenCalled();
      expect(onResize).not.toHaveBeenCalled();
    },
  );

  it.each(["read data callback", "read resize callback", "read columns", "stale event"])(
    "stops renderer delivery during %s",
    async (step) => {
      let data!: (value: string) => void;
      let resize!: (size: { cols: number; rows: number }) => void;
      const delivered = vi.fn();
      const abort = new AbortController();
      class Terminal extends TestGhosttyTerminal {
        onData(cb: typeof data) {
          data = cb;
          return { dispose() {} };
        }
        onResize(cb: typeof resize) {
          resize = cb;
          return { dispose() {} };
        }
      }
      await createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(Terminal),
        readOnly: false,
        autoFit: false,
        signal: abort.signal,
        get onData() {
          abort.abort();
          return delivered;
        },
        get onResize() {
          abort.abort();
          return delivered;
        },
      });
      if (step === "read data callback") {
        data("late");
      } else {
        if (step === "stale event") {
          abort.abort();
        }
        resize({
          get cols() {
            if (abort.signal.aborted) {
              throw new Error("stale columns");
            }
            if (step === "read columns") {
              abort.abort();
            }
            return 80;
          },
          get rows() {
            if (abort.signal.aborted) {
              throw new Error("stale rows");
            }
            return 24;
          },
        });
      }
      expect(delivered).not.toHaveBeenCalled();
    },
  );

  it.each(["resolve", "reject"])(
    "settles cancellation before a Ghostty load can %s",
    async (outcome) => {
      const abort = new AbortController();
      const reason = new Error("cancelled by caller");
      const statuses: string[] = [];
      let finish!: () => void;
      const loaded = new Promise((resolve, reject) => {
        finish = () =>
          outcome === "resolve" ? resolve({}) : reject(new Error("late load failure"));
      });
      const construct = vi.fn();
      const module = { Ghostty: { load: () => loaded }, Terminal: construct } as never;
      const created = createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtimeOptions: { module },
        signal: abort.signal,
        onStatus: ({ state }) => statuses.push(state),
      }).catch((error: unknown) => error);
      abort.abort(reason);
      const first = await Promise.race([created, setImmediate("still loading")]);
      finish();
      expect(await created).toBe(reason);
      expect(first).toBe(reason);
      expect(statuses).toEqual(["loading"]);
      expect(construct).not.toHaveBeenCalled();
      expect(getEventListeners(abort.signal, "abort")).toHaveLength(0);
    },
  );

  it("ignores a dispatched abort event when the caller signal is still active", async () => {
    const abort = new AbortController();
    let finish!: (value: unknown) => void;
    const module = {
      Ghostty: {
        load: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      },
      Terminal: TestGhosttyTerminal,
      FitAddon: TestGhosttyFitAddon,
    } as never;
    const created = createGhosttyTerminal({
      parent: {} as HTMLElement,
      runtimeOptions: { module },
      signal: abort.signal,
      autoFit: false,
    });
    abort.signal.dispatchEvent(new Event("abort"));
    finish({});
    (await created).dispose();
    expect(abort.signal.aborted).toBe(false);
  });

  it.each(["forwarded", "without any"])(
    "observes startup cancellation with a %s signal",
    async (kind) => {
      const native = new AbortController();
      const signal = new Proxy(native.signal, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const descriptor = Object.getOwnPropertyDescriptor(AbortSignal, "any");
      try {
        if (kind === "without any") {
          Object.defineProperty(AbortSignal, "any", { configurable: true, value: undefined });
        }
        let finish!: () => void;
        const loaded = new Promise((resolve) => {
          finish = () => resolve({});
        });
        const module = { Ghostty: { load: () => loaded } } as never;
        const reason = new Error("forwarded cancellation");
        const pending = createGhosttyTerminal({
          parent: {} as HTMLElement,
          runtimeOptions: { module },
          signal: kind === "forwarded" ? signal : native.signal,
        }).catch((error: unknown) => error);
        native.signal.dispatchEvent(new Event("abort"));
        native.abort(reason);
        const first = await Promise.race([pending, setImmediate("still loading")]);
        finish();
        expect(first).toBe(reason);
        expect(await pending).toBe(reason);
        expect(getEventListeners(native.signal, "abort")).toHaveLength(0);
      } finally {
        if (kind === "without any" && descriptor) {
          Object.defineProperty(AbortSignal, "any", descriptor);
        }
      }
    },
  );

  it("preserves a NaN cancellation reason while loading", async () => {
    const abort = new AbortController();
    const onStatus = vi.fn();
    const module = { Ghostty: { load: () => new Promise(() => {}) } } as never;
    const created = createGhosttyTerminal({
      parent: {} as HTMLElement,
      runtimeOptions: { module },
      signal: abort.signal,
      onStatus,
    });
    abort.abort(NaN);
    await expect(created).rejects.toBe(NaN);
    expect(onStatus.mock.calls).toEqual([[{ state: "loading" }]]);
  });

  it("preserves an explicit null abort reason during startup", async () => {
    const abort = new AbortController();
    const dispose = vi.fn();
    class Terminal extends TestGhosttyTerminal {
      dispose = dispose;
    }
    await expect(
      createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(Terminal),
        signal: abort.signal,
        onStatus: ({ state }) => {
          if (state === "ready") {
            abort.abort(null);
          }
        },
      }),
    ).rejects.toBeNull();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(["before", "after"] as const)(
    "releases the controller attachment listeners when registration throws %s installation",
    async (phase) => {
      const terminal = await createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(),
      });
      const caller = new AbortController().signal;
      const target: EventTarget = caller;
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      const failure = new Error("registration failed");
      target.addEventListener = (...args) => {
        if (phase === "after") {
          add(...args);
        }
        throw failure;
      };
      target.removeEventListener = (...args) => {
        remove(...args);
        throw new Error("removal failed");
      };
      const adds = vi.spyOn(AbortSignal.prototype, "addEventListener");
      try {
        await expect(terminal.attach(chunks(), caller)).rejects.toBe(failure);
        const [internal] = adds.mock.contexts as AbortSignal[];
        expect(internal).toBeInstanceOf(AbortSignal);
        expect(getEventListeners(internal, "abort")).toHaveLength(0);
        expect(getEventListeners(caller, "abort")).toHaveLength(0);
      } finally {
        adds.mockRestore();
        terminal.dispose();
      }
    },
  );

  it.each(["caller", "disposal"] as const)(
    "observes %s cancellation during attachment listener setup",
    async (source) => {
      const write = vi.fn();
      class Terminal extends TestGhosttyTerminal {
        write = write;
      }
      const terminal = await createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(Terminal),
      });
      const caller = new AbortController();
      if (source === "caller") {
        const target: EventTarget = caller.signal;
        const add = target.addEventListener.bind(target);
        target.addEventListener = (...args) => {
          caller.abort();
          add(...args);
        };
      } else {
        Object.defineProperty(caller.signal, "aborted", {
          get() {
            terminal.dispose();
            return false;
          },
        });
      }
      try {
        await terminal.attach(chunks("x"), caller.signal);
        expect(write).not.toHaveBeenCalled();
        expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
      } finally {
        terminal.dispose();
      }
    },
  );

  it("reads the winning attachment abort reason once during the registration recheck", async () => {
    const terminal = await createGhosttyTerminal({
      parent: {} as HTMLElement,
      runtime: testRuntime(),
    });
    const caller = new AbortController();
    let checks = 0;
    let reasons = 0;
    Object.defineProperties(caller.signal, {
      aborted: {
        get() {
          if (++checks === 1) {
            return false;
          }
          caller.abort();
          return true;
        },
      },
      reason: {
        get() {
          if (++reasons > 1) {
            throw new Error("abort reason already forwarded");
          }
          return "stopped";
        },
      },
    });
    try {
      await terminal.attach(chunks("x"), caller.signal);
      expect(reasons).toBe(1);
      expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    } finally {
      terminal.dispose();
    }
  });

  it.each(["read", "abort"] as const)(
    "preserves the controller attachment %s outcome when detaching the caller fails",
    async (outcome) => {
      const terminal = await createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(),
      });
      const caller = new AbortController();
      const signal = caller.signal;
      const remove = signal.removeEventListener.bind(signal);
      const cleanup = vi.spyOn(signal, "removeEventListener").mockImplementation((...args) => {
        remove(...args);
        throw new Error("caller listener removal failed");
      });
      const failure = new Error("source read failed");
      const source = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (outcome === "read") {
              throw failure;
            }
            return new Promise<never>(() => {});
          },
        }),
      };
      try {
        const attached = terminal.attach(source, signal);
        if (outcome === "abort") {
          caller.abort();
          await expect(attached).resolves.toBeUndefined();
        } else {
          await expect(attached).rejects.toBe(failure);
        }
        expect(cleanup).toHaveBeenCalledOnce();
        expect(getEventListeners(signal, "abort")).toHaveLength(0);
      } finally {
        terminal.dispose();
      }
    },
  );

  it.each(["ended status", "listener removal"] as const)(
    "reports a removal error after EOF when the caller aborts during %s",
    async (phase) => {
      const caller = new AbortController();
      const terminal = await createGhosttyTerminal({
        parent: {} as HTMLElement,
        runtime: testRuntime(),
        onStatus: ({ state }) => {
          if (state === "ended" && phase === "ended status") {
            caller.abort();
          }
        },
      });
      const signal = caller.signal;
      const remove = signal.removeEventListener.bind(signal);
      const failure = new Error("cleanup after EOF failed");
      vi.spyOn(signal, "removeEventListener").mockImplementation((...args) => {
        if (phase === "listener removal") {
          caller.abort();
        }
        remove(...args);
        throw failure;
      });
      try {
        await expect(terminal.attach(chunks(), signal)).rejects.toBe(failure);
        expect(signal.aborted).toBe(true);
        expect(getEventListeners(signal, "abort")).toHaveLength(0);
      } finally {
        terminal.dispose();
      }
    },
  );

  it("attempts both attachment listener removals and keeps the first error", async () => {
    const terminal = await createGhosttyTerminal({
      parent: {} as HTMLElement,
      runtime: testRuntime(),
    });
    const caller = new AbortController().signal;
    const adds = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const failure = new Error("first removal");
    try {
      const pending = terminal.attach(chunks(), caller);
      const [internal] = adds.mock.contexts as AbortSignal[];
      for (const target of [internal, caller] as EventTarget[]) {
        const remove = target.removeEventListener.bind(target);
        target.removeEventListener = (...args) => {
          remove(...args);
          throw target === internal ? failure : new Error("second removal");
        };
      }
      await expect(pending).rejects.toBe(failure);
      expect(getEventListeners(internal, "abort")).toHaveLength(0);
      expect(getEventListeners(caller, "abort")).toHaveLength(0);
    } finally {
      adds.mockRestore();
      terminal.dispose();
    }
  });

  it("removes the caller abort listener when the terminal is disposed", async () => {
    const listeners = new Set<() => void>();
    const signal = {
      aborted: false,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    } as unknown as AbortSignal;
    const controller = await createGhosttyTerminal({
      parent: {} as HTMLElement,
      signal,
      runtime: testRuntime(),
    });

    expect(listeners.size).toBe(1);
    controller.dispose();
    expect(listeners.size).toBe(0);
  });
});

describe("attachTerminalStream", () => {
  it.each(["pending", "rejected", "throwing catch getter"] as const)(
    "releases the iterator and abort listener on setup failure with a %s return",
    async (cleanup) => {
      const signal = new AbortController().signal;
      const target: EventTarget = signal;
      const add = target.addEventListener.bind(target);
      const remove = target.removeEventListener.bind(target);
      const cause = new Error("listener installation failed");
      target.addEventListener = (...args) => {
        add(...args);
        throw cause;
      };
      target.removeEventListener = (...args) => {
        remove(...args);
        throw new Error("listener removal failed");
      };
      const next = vi.fn(async () => ({ done: true as const, value: undefined }));
      const readCatch = vi.fn(() => {
        throw new Error("unexpected promise method access");
      });
      const returned = vi.fn(() => {
        if (cleanup === "pending") {
          return new Promise<never>(() => {});
        }
        const result = Promise.reject(new Error("return failed"));
        if (cleanup === "throwing catch getter") {
          Reflect.defineProperty(result, "catch", { get: readCatch });
        }
        return result;
      });
      await expect(
        attachTerminalStream(
          { write: vi.fn() },
          { [Symbol.asyncIterator]: () => ({ next, return: returned }) },
          signal,
        ),
      ).rejects.toBe(cause);
      expect(returned).toHaveBeenCalledOnce();
      expect(readCatch).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    },
  );

  it.each(["read", "write", "abort", "end"] as const)(
    "settles a %s outcome when removing the abort listener throws",
    async (outcome) => {
      const abort = new AbortController();
      const signal = abort.signal;
      const remove = signal.removeEventListener.bind(signal);
      const failure = new Error("stream failed");
      const removal = new Error("listener removal failed");
      const cleanup = vi.spyOn(signal, "removeEventListener").mockImplementation((...args) => {
        remove(...args);
        throw removal;
      });
      if (outcome === "abort") {
        abort.abort();
      }
      const source = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            if (outcome === "read") {
              throw failure;
            }
            return { done: outcome === "end", value: new Uint8Array([1]) };
          },
        }),
      };
      const attached = attachTerminalStream(
        {
          write() {
            throw failure;
          },
        },
        source,
        signal,
      );
      if (outcome === "abort") {
        await expect(attached).resolves.toBeUndefined();
      } else {
        await expect(attached).rejects.toBe(outcome === "end" ? removal : failure);
      }
      expect(cleanup).toHaveBeenCalledOnce();
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    },
  );

  it("keeps the browser export identical to the renderer-neutral stream export", async () => {
    const stream = await import("../src/stream.js");
    expect(attachTerminalStream).toBe(stream.attachTerminalStream);
  });
  it.each([
    ["read", "sync"],
    ["read", "async"],
    ["write", "sync"],
    ["write", "async"],
  ])("preserves a %s failure when %s iterator cleanup fails", async (operation, cleanup) => {
    const failure = new Error(`${operation} failed`);
    const cleanupFailure = new Error("cleanup failed");
    const returned = vi.fn(() => {
      if (cleanup === "sync") {
        throw cleanupFailure;
      }
      return Promise.reject(cleanupFailure);
    });
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          if (operation === "read") {
            throw failure;
          }
          return { done: false as const, value: new Uint8Array([1]) };
        },
        return: returned,
      }),
    };
    await expect(
      attachTerminalStream(
        {
          write: () => {
            throw failure;
          },
        },
        source,
      ),
    ).rejects.toBe(failure);
    expect(returned).toHaveBeenCalledOnce();
  });

  it.each([
    ["before attachment", "sync"],
    ["before attachment", "async"],
    ["while reading", "sync"],
    ["while reading", "async"],
  ])("suppresses %s abort cleanup errors from a %s return", async (when, cleanup) => {
    const controller = new AbortController();
    const returned = vi.fn(() => {
      const failure = new Error("cleanup failed");
      if (cleanup === "sync") {
        throw failure;
      }
      return Promise.reject(failure);
    });
    if (when === "before attachment") {
      controller.abort();
    }
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
        return: returned,
      }),
    };
    const attached = attachTerminalStream({ write: vi.fn() }, source, controller.signal);
    controller.abort();
    await expect(attached).resolves.toBeUndefined();
    expect(returned).toHaveBeenCalledOnce();
  });

  it("stops waiting for cleanup on abort while retaining the original failure", async () => {
    const controller = new AbortController();
    const failure = new Error("write failed");
    let rejectCleanup!: (reason: unknown) => void;
    const cleanup = new Promise<IteratorResult<Uint8Array>>((_, reject) => {
      rejectCleanup = reject;
    });
    const returned = vi.fn(() => cleanup);
    const rejected = vi.fn();
    const attached = attachTerminalStream(
      {
        write: () => {
          throw failure;
        },
      },
      {
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
          return: returned,
        }),
      },
      controller.signal,
    ).catch(rejected);
    try {
      await vi.waitFor(() => expect(returned).toHaveBeenCalledOnce());
      controller.abort();
      await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(failure));
    } finally {
      rejectCleanup(new Error("late cleanup failure"));
      await attached;
    }
  });

  it.each(["before attachment", "while a read resolves"])(
    "does not write buffered output aborted %s",
    async (when) => {
      const controller = new AbortController();
      const queued = [new Uint8Array([1]), new Uint8Array([2])];
      const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
      const source = {
        [Symbol.asyncIterator]: () => ({
          next: async () =>
            queued.length
              ? { done: false as const, value: queued.shift()! }
              : { done: true as const, value: undefined },
          return: returned,
        }),
      };
      const write = vi.fn();
      if (when === "before attachment") {
        controller.abort();
      }
      const attached = attachTerminalStream({ write }, source, controller.signal);
      controller.abort();
      await attached;
      expect(write).not.toHaveBeenCalled();
      expect(returned).toHaveBeenCalledOnce();
    },
  );

  it("does not read another chunk after a write callback aborts", async () => {
    const controller = new AbortController();
    const queued = [new Uint8Array([1]), new Uint8Array([2])];
    const next = vi.fn(async () =>
      queued.length
        ? { done: false as const, value: queued.shift()! }
        : { done: true as const, value: undefined },
    );
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    const write = vi.fn(() => controller.abort());
    await attachTerminalStream(
      { write },
      { [Symbol.asyncIterator]: () => ({ next, return: returned }) },
      controller.signal,
    );
    expect(write).toHaveBeenCalledOnce();
    expect(next).toHaveBeenCalledOnce();
    expect(returned).toHaveBeenCalledOnce();
  });

  it.each(["done", "error"])("observes an already-settled %s read that aborts", async (outcome) => {
    const controller = new AbortController();
    const error = new Error("read failed");
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          controller.abort();
          return outcome === "error"
            ? Promise.reject(error)
            : Promise.resolve({ done: true as const, value: undefined });
        },
        return: returned,
      }),
    };
    const attached = attachTerminalStream({ write: vi.fn() }, source, controller.signal);
    if (outcome === "error") {
      await expect(attached).rejects.toBe(error);
      expect(returned).toHaveBeenCalledOnce();
    } else {
      await attached;
      expect(returned).not.toHaveBeenCalled();
    }
  });

  it("keeps its abort listener ahead of listeners installed by the source", async () => {
    const controller = new AbortController();
    let resolveRead!: (value: IteratorResult<Uint8Array>) => void;
    let pulls = 0;
    const next = () => {
      if (++pulls === 1) {
        controller.signal.addEventListener("abort", (event) => event.stopImmediatePropagation());
        return Promise.resolve({ done: false as const, value: Uint8Array.of(1) });
      }
      return new Promise<IteratorResult<Uint8Array>>((resolve) => {
        resolveRead = resolve;
      });
    };
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    const attached = attachTerminalStream(
      { write: vi.fn() },
      { [Symbol.asyncIterator]: () => ({ next, return: returned }) },
      controller.signal,
    );
    try {
      await vi.waitFor(() => expect(pulls).toBe(2));
      controller.abort();
      await vi.waitFor(() => expect(returned).toHaveBeenCalledOnce());
    } finally {
      resolveRead({ done: true, value: undefined });
      await attached;
    }
  });

  it("writes terminal byte chunks in order", async () => {
    const writes: string[] = [];
    await attachTerminalStream(
      { write: (chunk) => writes.push(new TextDecoder().decode(chunk)) },
      chunks("one", "two"),
    );
    expect(writes).toEqual(["one", "two"]);
  });

  it("stops waiting when aborted", async () => {
    const controller = new AbortController();
    const attached = attachTerminalStream({ write: () => undefined }, never(), controller.signal);
    controller.abort();
    await expect(attached).resolves.toBeUndefined();
  });

  it("closes the source iterator when terminal writes fail", async () => {
    let returned = false;
    const source = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => {
          returned = true;
          return { done: true as const, value: undefined };
        },
      }),
    };
    await expect(
      attachTerminalStream(
        {
          write: () => {
            throw new Error("terminal disposed");
          },
        },
        source,
      ),
    ).rejects.toThrow("terminal disposed");
    expect(returned).toBe(true);
  });
});

describe("TerminalHubClient", () => {
  it("preserves the URL callback receiver when call is shadowed", () => {
    const socketFactory = vi.fn(() => new TestTerminalHubSocket());
    const options = {
      url: Object.assign(
        function (this: { target: string }) {
          return this.target;
        },
        { call: undefined },
      ),
      target: "ws://example.test",
      socketFactory,
    };
    const client = new TerminalHubClient(options);
    client.connect();
    client.close();
    expect(socketFactory).toHaveBeenCalledWith(options.target);
  });

  it.each(["", "  ", undefined])("reports invalid hub URLs without connecting (%j)", (value) => {
    for (const url of [value as string, () => value as string]) {
      const onError = vi.fn();
      const socketFactory = vi.fn(() => new TestTerminalHubSocket());
      const client = new TerminalHubClient({ url, socketFactory, onError });
      client.connect();
      client.close();
      expect(socketFactory).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringMatching(/url/i) }),
      );
    }
  });

  it.each(["factory lookup", "URL resolution", "factory call"] as const)(
    "closes the acquired socket when cancelled during %s",
    (phase) => {
      const socket = new TestTerminalHubSocket();
      const onClose = vi.fn();
      const cancel = (current: typeof phase) => {
        if (phase === current) {
          client.close(1000, "cancelled");
        }
      };
      const client = new TerminalHubClient({
        get socketFactory() {
          cancel("factory lookup");
          return () => {
            cancel("factory call");
            return socket;
          };
        },
        url() {
          cancel("URL resolution");
          return "ws://example.test";
        },
        onClose,
      });
      client.connect();
      expect(socket.readyState).toBe(3);
      expect(socket.listenerCount).toBe(0);
      expect(onClose).toHaveBeenCalledExactlyOnceWith({ code: 1000, reason: "cancelled" });
    },
  );

  it("keeps older deferred connects from reopening notifications after a caller close", async () => {
    vi.useFakeTimers();
    try {
      const socket = new TestTerminalHubSocket();
      const replacement = new TestTerminalHubSocket();
      const onOpen = vi.fn();
      const factory = vi
        .fn(() => replacement)
        .mockImplementationOnce(() => {
          for (let i = 0; i < 129; i++) {
            client.connect();
          }
          return socket;
        });
      const client = new TerminalHubClient({
        url: "ws://example.test",
        socketFactory: factory,
        onOpen,
      });
      client.connect();
      client.close();
      // The first deferred slice runs before this event; the close is farther back in the queue.
      setTimeout(() => socket.open(), 0);
      await vi.runAllTimersAsync();
      expect(socket.sent).toHaveLength(0);
      expect(onOpen).not.toHaveBeenCalled();
      expect(socket.listenerCount).toBe(0);
      client.connect();
      replacement.open();
      expect(onOpen).toHaveBeenCalledOnce();
      expect(replacement.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a recovery timer run between repeated synchronous acquisition failures", async () => {
    vi.useFakeTimers();
    try {
      const socket = new TestTerminalHubSocket();
      let ready = false;
      let failures = 0;
      const factory = vi.fn(() => {
        if (!ready) {
          throw new Error("temporarily unavailable");
        }
        return socket;
      });
      const client = new TerminalHubClient({
        url: "ws://example.test",
        socketFactory: factory,
        onError() {
          // Bound the regression even if a synchronous drain never yields.
          if (++failures < 256) {
            client.connect();
          }
        },
      });
      setTimeout(() => {
        ready = true;
      }, 0);
      client.connect();
      expect(failures).toBeGreaterThan(0);
      expect(failures).toBeLessThan(256);
      await vi.runAllTimersAsync();
      expect(factory).toHaveBeenCalledTimes(failures + 1);
      socket.open();
      expect(client.isOpen).toBe(true);
      expect(socket.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies a close from onClose after an already queued reconnect", () => {
    const first = new TestTerminalHubSocket();
    const next = new TestTerminalHubSocket();
    const factory = vi
      .fn(() => next)
      .mockImplementationOnce(() => {
        client.close();
        client.connect();
        return first;
      });
    const onClose = vi.fn().mockImplementationOnce(() => client.close());
    const client = new TerminalHubClient({
      url: "ws://example.test",
      socketFactory: factory,
      onClose,
    });
    client.connect();
    expect([first.readyState, next.readyState]).toEqual([3, 3]);
    expect([first.listenerCount, next.listenerCount]).toEqual([0, 0]);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("runs a connect from a replacement factory after an already queued close", () => {
    const first = new TestTerminalHubSocket();
    const second = new TestTerminalHubSocket();
    const third = new TestTerminalHubSocket();
    const factory = vi
      .fn(() => third)
      .mockImplementationOnce(() => {
        client.close();
        client.connect();
        client.close();
        return first;
      })
      .mockImplementationOnce(() => {
        client.connect();
        return second;
      });
    const client = new TerminalHubClient({ url: "ws://example.test", socketFactory: factory });
    client.connect();
    expect([first.readyState, second.readyState, third.readyState]).toEqual([3, 3, 0]);
    expect(factory).toHaveBeenCalledTimes(3);
    third.open();
    expect(client.isOpen).toBe(true);
    expect(third.sent).toHaveLength(1);
  });

  it("delivers the acquisition error before running a queued connection attempt", () => {
    const socket = new TestTerminalHubSocket();
    const failure = new Error("socket unavailable");
    const events: string[] = [];
    const factory = vi
      .fn(() => {
        events.push("retry");
        return socket;
      })
      .mockImplementationOnce(() => {
        client.connect();
        throw failure;
      });
    const client = new TerminalHubClient({
      url: "ws://example.test",
      socketFactory: factory,
      onError(error) {
        expect(error).toBe(failure);
        events.push("error");
      },
    });
    client.connect();
    expect(events).toEqual(["error", "retry"]);
    expect(socket.listenerCount).toBe(4);
  });

  it("runs a close then reconnect in order after socket acquisition", () => {
    const first = new TestTerminalHubSocket();
    const second = new TestTerminalHubSocket();
    const factory = vi
      .fn(() => second)
      .mockImplementationOnce(() => {
        client.close();
        client.connect();
        return first;
      });
    const client = new TerminalHubClient({ url: "ws://example.test", socketFactory: factory });
    client.connect();
    expect(factory).toHaveBeenCalledTimes(2);
    expect(first.readyState).toBe(3);
    expect(first.listenerCount).toBe(0);
    second.open();
    expect(client.isOpen).toBe(true);
    expect(second.sent).toHaveLength(1);
  });

  it("preserves the first setup error while draining reentrant connection requests", () => {
    const first = new TestTerminalHubSocket();
    const second = new TestTerminalHubSocket();
    const healthy = new TestTerminalHubSocket();
    const sockets = [first, second, healthy];
    const onError = vi.fn();
    const client = new TerminalHubClient({
      url: "ws://example.test",
      socketFactory: () => sockets.shift()!,
      onError,
    });
    const initial = new Error("first registration");
    const nested = new Error("nested registration");
    first.addEventListener = () => {
      client.connect();
      client.connect();
      throw initial;
    };
    second.addEventListener = () => {
      throw nested;
    };
    expect(() => client.connect()).toThrow(initial);
    expect(onError).toHaveBeenCalledExactlyOnceWith(nested);
    expect(healthy.listenerCount).toBe(4);
    healthy.open();
    expect(client.isOpen).toBe(true);
  });

  it.each(["reconnect", "close failure"] as const)(
    "finishes hub setup before honoring a reentrant %s",
    (mode) => {
      const socket = new TestTerminalHubSocket();
      const next = new TestTerminalHubSocket();
      const factory = vi.fn().mockReturnValueOnce(socket).mockReturnValueOnce(next);
      const client = new TerminalHubClient({ url: "ws://example.test", socketFactory: factory });
      const add = socket.addEventListener.bind(socket);
      if (mode === "close failure") {
        socket.close = () => {
          throw new Error("host refused close");
        };
      }
      socket.addEventListener = (type, listener) => {
        if (type === "close") {
          client.close();
          if (mode === "reconnect") {
            client.connect();
          }
        }
        add(type, listener);
      };
      client.connect();
      const current = mode === "reconnect" ? next : socket;
      expect(factory).toHaveBeenCalledTimes(mode === "reconnect" ? 2 : 1);
      current.open();
      expect(client.isOpen).toBe(true);
      expect(current.listenerCount).toBe(4);
    },
  );

  it.each(["close", "message", "old remover"] as const)(
    "delivers a caller close during replacement %s registration",
    (slot) => {
      const old = new TestTerminalHubSocket();
      const socket = new TestTerminalHubSocket();
      const sockets = [old, socket];
      const onClose = vi.fn();
      const client = new TerminalHubClient({
        url: "ws://example.test",
        socketFactory: () => sockets.shift()!,
        onClose,
      });
      client.connect();
      old.readyState = 2;
      if (slot === "old remover") {
        const remove = old.removeEventListener.bind(old);
        old.removeEventListener = (type, listener) => {
          remove(type, listener);
          client.close(1000, "during setup");
        };
      } else {
        const add = socket.addEventListener.bind(socket);
        socket.addEventListener = (type, listener) => {
          if (type === slot) {
            client.close(1000, "during setup");
          }
          add(type, listener);
        };
      }
      client.connect();
      expect(onClose).toHaveBeenCalledExactlyOnceWith({ code: 1000, reason: "during setup" });
      expect(socket.listenerCount).toBe(0);
      expect(client.isOpen).toBe(false);
    },
  );

  it.each(["open", "message", "error", "close"] as const)(
    "retires a socket when registering its %s listener fails",
    (slot) => {
      const original = new TestTerminalHubSocket();
      const replacement = new TestTerminalHubSocket();
      const failure = new Error("registration failed");
      const add = original.addEventListener.bind(original);
      original.addEventListener = (type, listener) => {
        add(type, listener);
        if (type === slot) {
          throw failure;
        }
      };
      const onOpen = vi.fn();
      const factory = vi.fn().mockReturnValueOnce(original).mockReturnValueOnce(replacement);
      const client = new TerminalHubClient({
        url: "ws://example.test",
        socketFactory: factory,
        onOpen,
      });
      expect(() => client.connect()).toThrow(failure);
      expect(original.listenerCount).toBe(0);
      original.open();
      expect(client.isOpen).toBe(false);
      expect(original.sent).toEqual([]);
      expect(onOpen).not.toHaveBeenCalled();
      client.connect();
      replacement.open();
      expect(onOpen).toHaveBeenCalledOnce();
      expect(replacement.sent).toHaveLength(1);
      client.close();
    },
  );
  it.each(["close", "open", "error"])(
    "ignores a retired %s callback already queued by the socket",
    (event) => {
      const emitter = new EventEmitter();
      const socket = {
        readyState: 1,
        addEventListener: emitter.on.bind(emitter),
        removeEventListener: emitter.off.bind(emitter),
        send: vi.fn(),
        close: vi.fn(),
      };
      const onOpen = vi.fn();
      const onError = vi.fn();
      const onClose = vi.fn();
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        socketFactory: () => socket,
        onOpen,
        onClose,
        onError,
      });
      emitter.once(event, () => {
        socket.readyState = 3;
        client.connect();
        socket.readyState = 1;
        emitter.emit("open");
      });
      client.connect();
      emitter.emit(event, {});
      expect(client.isOpen).toBe(true);
      expect(socket.send).toHaveBeenCalledOnce();
      expect(onOpen).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(emitter.listenerCount("message")).toBe(1);
    },
  );

  it.each(["peer close", "replacement"])("releases socket listeners on %s", (action) => {
    const first = new TestTerminalHubSocket();
    const second = new TestTerminalHubSocket();
    const sockets = [first, second];
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => sockets.shift()!,
    });
    client.connect();
    expect(first.listenerCount).toBe(4);
    if (action === "peer close") {
      first.emitClose();
    } else {
      first.readyState = 2;
    }
    client.connect();
    expect(first.listenerCount).toBe(0);
    expect(second.listenerCount).toBe(4);
    first.emitClose();
    expect(second.listenerCount).toBe(4);
    client.close();
    expect(second.listenerCount).toBe(0);
  });

  it("drops a frame when looking up its handler replaces the connection", async () => {
    const socket = new TestTerminalHubSocket();
    const replacement = new TestTerminalHubSocket();
    const sockets = [socket, replacement];
    const onFrame = vi.fn();
    const options = {
      url: "wss://terminal.example",
      socketFactory: () => sockets.shift()!,
      get onFrame() {
        if (socket.readyState === 1) {
          client.close();
          client.connect();
          replacement.open();
        }
        return onFrame;
      },
    };
    const client = new TerminalHubClient(options);
    client.connect();
    socket.open();
    const type = TerminalMessageType.Output;
    socket.receive(encodeTerminalFrame({ type, sessionId: "old" }));
    await setImmediate();
    replacement.receive(encodeTerminalFrame({ type, sessionId: "new" }));
    await setImmediate();
    expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: "new" }));
    expect(onFrame.mock.contexts[0]).toBe(options);
    client.close();
  });

  it("drops an asynchronous frame converted after caller close", async () => {
    const socket = new TestTerminalHubSocket();
    vi.spyOn(socket, "close").mockImplementation(() => {
      socket.readyState = 2;
    });
    const onFrame = vi.fn();
    const client = new TerminalHubClient({
      url: "ws://terminal.test",
      socketFactory: () => socket,
      onFrame,
    });
    client.connect();
    socket.open();
    let finish!: (value: ArrayBuffer) => void;
    const pending = new Promise<ArrayBuffer>((resolve) => {
      finish = resolve;
    });
    socket.receive({ arrayBuffer: () => pending });
    await setImmediate();
    client.close();
    finish(ownedArrayBuffer(encodeTerminalFrame({ type: TerminalMessageType.Output })));
    await setImmediate();
    expect(onFrame).not.toHaveBeenCalled();
    socket.emitClose();
  });

  it.each(["Buffer", "ArrayBuffer", "foreign ArrayBuffer", "DataView"])(
    "captures %s bytes before queuing frame delivery",
    async (kind) => {
      const socket = new TestTerminalHubSocket();
      const frames: string[] = [];
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        socketFactory: () => socket,
        onFrame: (frame) => frames.push(new TextDecoder().decode(frame.payload)),
      });
      client.connect();
      socket.open();
      const source = Buffer.from(
        encodeTerminalFrame({
          type: TerminalMessageType.Output,
          payload: new TextEncoder().encode("safe"),
        }),
      );
      const buffer =
        kind === "foreign ArrayBuffer"
          ? (runInNewContext("Uint8Array.from(source).buffer", { source }) as ArrayBuffer)
          : ownedArrayBuffer(source);
      const data = kind === "Buffer" ? source : kind === "DataView" ? new DataView(buffer) : buffer;
      if (ArrayBuffer.isView(data)) {
        Object.defineProperty(data, "byteLength", { value: 0 });
      }
      socket.receive(data);
      source.fill(0);
      new Uint8Array(buffer).fill(0);

      await vi.waitFor(() => expect(frames).toEqual(["safe"]));
      client.close();
    },
  );

  it.each(["Buffer", "ArrayBuffer", "arrayBuffer method"])(
    "owns normalized %s frames from injected transports",
    async (kind) => {
      const socket = new TestTerminalHubSocket();
      const frames: Uint8Array[] = [];
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        socketFactory: () => socket,
        onFrame: (frame) => frames.push(frame.payload),
      });
      client.connect();
      socket.open();
      const buffer = ownedArrayBuffer(
        encodeTerminalFrame({
          type: TerminalMessageType.Output,
          payload: new TextEncoder().encode("safe"),
        }),
      );
      const source = kind === "Buffer" ? Buffer.from(buffer) : new Uint8Array(buffer);
      const blobLike = {
        get arrayBuffer() {
          Reflect.deleteProperty(this, "arrayBuffer");
          return function (this: unknown) {
            expect(this).toBe(blobLike);
            return Promise.resolve(buffer);
          };
        },
      };
      socket.receive(kind === "Buffer" ? source : kind === "ArrayBuffer" ? buffer : blobLike);
      await vi.waitFor(() => expect(frames).toHaveLength(1));
      source.fill(120);
      expect(new TextDecoder().decode(frames[0])).toBe("safe");
      client.close();
    },
  );

  it("handles conversion failures while an earlier frame is still queued", async () => {
    const socket = new TestTerminalHubSocket();
    const events: unknown[] = [];
    let resolveFirst!: (bytes: ArrayBuffer) => void;
    const first = new Promise<ArrayBuffer>((resolve) => {
      resolveFirst = resolve;
    });
    const failure = new Error("conversion failed");
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => socket,
      onFrame: () => events.push("frame"),
      onError: (error) => events.push(error),
    });
    client.connect();
    socket.open();
    socket.receive({ arrayBuffer: () => first });
    socket.receive({
      arrayBuffer: async () => {
        throw failure;
      },
    });
    await setImmediate();
    expect(events).toEqual([]);
    resolveFirst(ownedArrayBuffer(encodeTerminalFrame({ type: TerminalMessageType.Output })));
    await vi.waitFor(() => expect(events).toEqual(["frame", failure]));
    client.close();
  });

  it.each(["close", "replace", "send failure", "error closes"] as const)(
    "only announces the current connection after a hello %s",
    (mode) => {
      const socket = new TestTerminalHubSocket();
      const replacement = new TestTerminalHubSocket();
      const sockets = [socket, replacement];
      const events: string[] = [];
      const failure = new Error("hello failed");
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        socketFactory: () => sockets.shift()!,
        onOpen: () => events.push("open"),
        onClose: () => events.push("close"),
        onError: (error) => {
          events.push(error === failure ? "send error" : "unexpected error");
          if (mode === "error closes") {
            client.close();
          }
        },
      });
      socket.send = () => {
        if (mode === "send failure" || mode === "error closes") {
          throw failure;
        }
        socket.emitClose();
        if (mode === "replace") {
          client.connect();
        }
      };
      client.connect();
      socket.open();
      if (mode === "send failure") {
        expect(events).toEqual(["send error", "open"]);
      } else if (mode === "error closes") {
        expect(events).toEqual(["send error", "close"]);
      } else {
        expect(events).toEqual(["close"]);
        if (mode === "replace") {
          replacement.open();
          expect(events).toEqual(["close", "open"]);
        }
      }
    },
  );

  it.each(["callback getter", "ready getter", "closing"] as const)(
    "skips an open notification retired by the %s",
    (mode) => {
      const socket = new TestTerminalHubSocket();
      const replacement = new TestTerminalHubSocket();
      const sockets = [socket, replacement];
      const receivers: unknown[] = [];
      let pending = false;
      let reads = 0;
      const options = {
        url: "wss://terminal.example",
        socketFactory: () => sockets.shift()!,
        get onOpen() {
          reads++;
          if (pending && mode === "callback getter") {
            replace();
          }
          return function (this: unknown) {
            receivers.push(this);
          };
        },
      };
      const client = new TerminalHubClient(options);
      function replace() {
        pending = false;
        socket.emitClose();
        client.connect();
      }
      if (mode === "ready getter") {
        let state = socket.readyState;
        Object.defineProperty(socket, "readyState", {
          get() {
            const observed = state;
            if (pending) {
              replace();
            }
            return observed;
          },
          set(value: number) {
            state = value;
          },
        });
      }
      socket.send = () => {
        pending = true;
        if (mode === "closing") {
          socket.readyState = 2;
        }
      };
      client.connect();
      socket.open();
      expect(receivers).toEqual([]);
      if (mode === "closing") {
        replace();
      }
      replacement.open();
      expect(receivers).toHaveLength(1);
      expect(receivers[0]).toBe(options);
      expect(reads).toBeLessThanOrEqual(2);
    },
  );

  it("sends the protocol hello and delivers decoded frames in order", async () => {
    const socket = new TestTerminalHubSocket();
    const frames: Array<{ sessionId: string; payload: string }> = [];
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => socket,
      onFrame: (frame) => {
        frames.push({
          sessionId: frame.sessionId,
          payload: new TextDecoder().decode(frame.payload),
        });
      },
    });

    client.connect();
    socket.open();
    expect(decodeTerminalFrame(socket.sent[0] as Uint8Array)).toMatchObject({
      type: TerminalMessageType.Hello,
      sessionId: "",
    });

    socket.receive(
      new Blob([
        ownedArrayBuffer(
          encodeTerminalFrame({
            type: TerminalMessageType.Output,
            sessionId: "IS-1",
            payload: new TextEncoder().encode("first"),
          }),
        ),
      ]),
    );
    socket.receive(
      encodeTerminalFrame({
        type: TerminalMessageType.Output,
        sessionId: "IS-2",
        payload: new TextEncoder().encode("second"),
      }),
    );

    await vi.waitFor(() => expect(frames).toHaveLength(2));
    expect(frames).toEqual([
      { sessionId: "IS-1", payload: "first" },
      { sessionId: "IS-2", payload: "second" },
    ]);
  });

  it("uses caller-supplied frame limits when sending", () => {
    const socket = new TestTerminalHubSocket();
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      frameLimits: { maxFrameBytes: 2 * 1024 * 1024 },
      socketFactory: () => socket,
    });

    client.connect();
    socket.open();
    expect(
      client.send({
        type: TerminalMessageType.Output,
        sessionId: "IS-1",
        payload: new Uint8Array(1024 * 1024),
      }),
    ).toBe(true);
  });

  it.each(["predicate", "delay"])("skips a reconnect timer after close in the %s", (phase) => {
    vi.useFakeTimers();
    const socket = new TestTerminalHubSocket();
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => socket,
      shouldReconnect() {
        if (phase === "predicate") {
          client.close();
        }
        return true;
      },
      get reconnectDelayMs() {
        if (phase === "delay") {
          client.close();
        }
        return 10;
      },
    });
    try {
      client.connect();
      socket.open();
      socket.emitClose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it("reconnects only while the application still needs the transport", async () => {
    vi.useFakeTimers();
    const sockets: TestTerminalHubSocket[] = [];
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      reconnectDelayMs: 10,
      shouldReconnect: () => true,
      socketFactory: () => {
        const socket = new TestTerminalHubSocket();
        sockets.push(socket);
        return socket;
      },
    });

    try {
      client.connect();
      sockets[0].open();
      sockets[0].emitClose();
      await vi.advanceTimersByTimeAsync(9);
      expect(sockets).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);

      sockets[1].open();
      sockets[1].emitClose();
      expect(vi.getTimerCount()).toBe(1);
      client.close();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets).toHaveLength(2);
    } finally {
      client.close();
      vi.useRealTimers();
    }
  });

  it.each(["unused", "throws", "closes"])(
    "rechecks reconnect eligibility when the delayed predicate %s",
    async (mode) => {
      vi.useFakeTimers();
      const sockets: TestTerminalHubSocket[] = [];
      const error = new Error("reconnect predicate failed");
      const onError = vi.fn();
      let delayed = false;
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        reconnectDelayMs: 10,
        shouldReconnect: () => {
          if (!delayed) {
            return true;
          }
          if (mode === "throws") {
            throw error;
          }
          if (mode === "closes") {
            client.close();
            return true;
          }
          return false;
        },
        onError,
        socketFactory: () => {
          const socket = new TestTerminalHubSocket();
          sockets.push(socket);
          return socket;
        },
      });
      try {
        client.connect();
        sockets[0].open();
        sockets[0].emitClose();
        expect(vi.getTimerCount()).toBe(1);
        delayed = true;

        await vi.advanceTimersByTimeAsync(10);

        expect(sockets).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
        if (mode === "throws") {
          expect(onError).toHaveBeenCalledWith(error);
        }
      } finally {
        client.close();
        vi.useRealTimers();
      }
    },
  );

  it.each(["frame", "error"])(
    "ignores delayed %s from a reused socket's previous connection",
    async (outcome) => {
      const socket = new TestTerminalHubSocket();
      const onFrame = vi.fn();
      const onError = vi.fn();
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        socketFactory: () => socket,
        onFrame,
        onError,
      });
      let finish!: () => void;
      const slow = new Promise<ArrayBuffer>((resolve, reject) => {
        finish = () =>
          outcome === "frame"
            ? resolve(ownedArrayBuffer(encodeTerminalFrame({ type: TerminalMessageType.Output })))
            : reject(new Error("retired"));
      });
      client.connect();
      socket.open();
      socket.receive({ arrayBuffer: () => slow });
      await setImmediate();
      socket.emitClose();
      client.connect();
      socket.open();
      finish();
      await setImmediate();
      expect(onFrame).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      client.close();
    },
  );

  it("does not let a stalled prior socket block frames after reconnecting", async () => {
    const sockets: TestTerminalHubSocket[] = [];
    const frames: string[] = [];
    let resolveOldPayload: (value: ArrayBuffer) => void = noop;
    const oldPayload = new Promise<ArrayBuffer>((resolve) => {
      resolveOldPayload = resolve;
    });
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      reconnectDelayMs: 1,
      shouldReconnect: () => true,
      socketFactory: () => {
        const socket = new TestTerminalHubSocket();
        sockets.push(socket);
        return socket;
      },
      onFrame: (frame) => frames.push(new TextDecoder().decode(frame.payload)),
    });

    client.connect();
    sockets[0]?.open();
    sockets[0]?.receive({ arrayBuffer: () => oldPayload });
    await Promise.resolve();
    sockets[0]?.emitClose();
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    sockets[1]?.open();
    sockets[1]?.receive(
      encodeTerminalFrame({
        type: TerminalMessageType.Output,
        sessionId: "IS-2",
        payload: new TextEncoder().encode("new"),
      }),
    );

    await vi.waitFor(() => expect(frames).toEqual(["new"]));
    resolveOldPayload(
      ownedArrayBuffer(
        encodeTerminalFrame({
          type: TerminalMessageType.Output,
          sessionId: "IS-1",
          payload: new TextEncoder().encode("old"),
        }),
      ),
    );
    await setImmediate();
    expect(frames).toEqual(["new"]);
    client.close();
  });

  it.each([1001, 1011, 4001])("preserves code %i when an injected transport accepts it", (code) => {
    const socket = new TestTerminalHubSocket();
    const close = vi.spyOn(socket, "close");
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => socket,
    });
    client.connect();
    socket.open();

    client.close(code, "done");

    expect(close.mock.calls).toEqual([[code, "done"]]);
    expect(socket.readyState).toBe(3);
  });

  it.each([1011.5, 4001.5])(
    "normalizes fractional close code %f before calling the transport",
    (code) => {
      const socket = new TestTerminalHubSocket();
      const close = vi.spyOn(socket, "close");
      const client = new TerminalHubClient({
        url: "wss://terminal.example",
        socketFactory: () => socket,
      });
      client.connect();
      socket.open();

      client.close(code, "done");

      expect(close.mock.calls).toEqual([[1000, "done"]]);
      expect(socket.readyState).toBe(3);
    },
  );

  it("retries without arguments when both coded close attempts fail", () => {
    const socket = new TestTerminalHubSocket();
    const close = vi
      .spyOn(socket, "close")
      .mockImplementationOnce(() => {
        throw new Error("first attempt");
      })
      .mockImplementationOnce(() => {
        throw new Error("second attempt");
      });
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => socket,
    });
    client.connect();
    socket.open();

    client.close();

    expect(close.mock.calls).toEqual([
      [1000, "terminal hub closed"],
      [1000, "terminal hub closed"],
      [],
    ]);
    expect(socket.readyState).toBe(3);
  });

  it("reports a failed teardown and retains the socket for retry", () => {
    const socket = new TestTerminalHubSocket();
    const failure = new Error("close unavailable");
    const errors: unknown[] = [];
    const close = vi.spyOn(socket, "close").mockImplementation(() => {
      throw failure;
    });
    const client = new TerminalHubClient({
      url: "wss://terminal.example",
      socketFactory: () => socket,
      onError: (error) => errors.push(error),
    });
    client.connect();
    socket.open();

    client.close();

    expect(close).toHaveBeenCalledTimes(3);
    expect(errors).toEqual([failure]);
    expect(client.isOpen).toBe(true);
    close.mockRestore();
    client.close();
    expect(socket.readyState).toBe(3);
    expect(client.isOpen).toBe(false);
  });
});

async function* chunks(...values: string[]): AsyncIterable<Uint8Array> {
  for (const value of values) {
    yield new TextEncoder().encode(value);
  }
}

function never(): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
    }),
  };
}

type TestTerminalHubListeners = {
  open: () => void;
  message: (event: { data: unknown }) => void;
  close: (event: { code?: number; reason?: string }) => void;
  error: () => void;
};

class TestTerminalHubSocket implements TerminalHubWebSocket {
  readyState = 0;
  binaryType?: string;
  readonly sent: Array<string | ArrayBuffer | ArrayBufferView | Blob> = [];
  private readonly listeners: {
    [Type in keyof TestTerminalHubListeners]: Set<TestTerminalHubListeners[Type]>;
  } = { open: new Set(), message: new Set(), close: new Set(), error: new Set() };

  get listenerCount(): number {
    return Object.values(this.listeners).reduce((total, listeners) => total + listeners.size, 0);
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.emitClose(code, reason);
  }

  addEventListener<Type extends keyof TestTerminalHubListeners>(
    type: Type,
    listener: TestTerminalHubListeners[Type],
  ): void {
    this.listeners[type].add(listener);
  }

  removeEventListener<Type extends keyof TestTerminalHubListeners>(
    type: Type,
    listener: TestTerminalHubListeners[Type],
  ): void {
    this.listeners[type].delete(listener);
  }

  open(): void {
    this.readyState = 1;
    for (const listener of this.listeners.open) {
      listener();
    }
  }

  receive(data: unknown): void {
    for (const listener of this.listeners.message) {
      listener({ data });
    }
  }

  emitClose(code = 1000, reason = ""): void {
    this.readyState = 3;
    for (const listener of this.listeners.close) {
      listener({ code, reason });
    }
  }
}

class TestGhosttyTerminal {
  readonly options: { disableStdin?: boolean };

  constructor(options: { disableStdin?: boolean }) {
    this.options = options;
  }

  loadAddon(): void {}

  open(): void {}

  onData(_listener: (data: string) => void): { dispose(): void } {
    return { dispose: () => undefined };
  }

  onResize(_listener: (size: { cols: number; rows: number }) => void): { dispose(): void } {
    return { dispose: () => undefined };
  }

  resize(): void {}

  write(): void {}

  dispose(): void {}
}

class TestGhosttyFitAddon {
  fit(): void {}

  observeResize(): void {}

  dispose(): void {}
}

function testRuntime(
  Terminal = TestGhosttyTerminal,
  FitAddon = TestGhosttyFitAddon,
): GhosttyRuntime {
  return { ghostty: {}, Terminal, FitAddon } as unknown as GhosttyRuntime;
}

function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer;
}

function noop(): void {}
import { Buffer } from "node:buffer";
