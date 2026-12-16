import { EventEmitter, getEventListeners } from "node:events";
import fs from "node:fs/promises";
import { PassThrough, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  attachLocalStdio,
  GHOSTTY_ASSET_PATHS,
  readGhosttyAsset,
  spawnLocalPty,
  type DisposableLike,
  type PtyDriver,
} from "../src/node.js";
import { collectTerminalOutput, createFakeTerminalDuplex, terminalText } from "../src/testing.js";

describe("spawnLocalPty", () => {
  it("preserves an explicit null abort reason before spawning", async () => {
    const abort = new AbortController();
    abort.abort(null);
    const driver = new FakePtyDriver();
    await expect(
      spawnLocalPty({ command: "sh", cwd: "/workspace", driver, signal: abort.signal }),
    ).rejects.toBeNull();
    expect(driver.spawnCalls).toBe(0);
  });

  it("exchanges UTF-8 input and observes exit through the native PTY", async ({
    onTestFinished,
  }) => {
    let observed = "";
    const decoder = new TextDecoder();
    const session = await spawnLocalPty({
      command: process.execPath,
      args: [
        "-e",
        `
          process.stdin.setRawMode(true);
          process.stdin.setEncoding("utf8");
          let input = "";
          process.stdin.on("data", (chunk) => {
            input += chunk;
            if (input.endsWith("\\r")) {
              process.stdout.write("PTY_INPUT:" + input.trim() + "\\n", () => process.exit(0));
            }
          });
          process.stdout.write("PTY_READY:" + process.stdin.isTTY + ":" + process.stdout.isTTY + "\\n");
        `,
      ],
      cwd: process.cwd(),
      onOutput: (bytes) => {
        observed += decoder.decode(bytes, { stream: true });
      },
    });
    let exited = false;
    void session.exit.then(() => {
      exited = true;
    });
    onTestFinished(async () => {
      if (!exited) {
        session.kill();
      }
      await session.exit;
    });
    await vi.waitFor(() => expect(observed).toContain("PTY_READY:true:true"), { timeout: 5_000 });
    const input = new TextEncoder().encode("hello €\r");
    await session.write!(input.subarray(0, 7));
    await session.write!(input.subarray(7));
    await expect(session.exit).resolves.toMatchObject({ code: 0 });
    const output = terminalText(await collectTerminalOutput(session.output));
    expect(output).toContain("PTY_READY:true:true");
    expect(output).toContain("PTY_INPUT:hello €");
  }, 10_000);

  it("spawns and resizes with the dimensions read at validation", async () => {
    const driver = new FakePtyDriver();
    const size = { columns: 80, rows: 24 };
    let initial = 0;
    const session = await spawnLocalPty({
      command: "sh",
      cwd: "/workspace",
      size,
      get driver(): PtyDriver {
        size.columns = 0;
        return {
          spawn(_command, _args, options) {
            initial = options.columns;
            return driver.spawn();
          },
        };
      },
    });
    let reads = 0;
    await session.resize?.({
      get columns() {
        return ++reads === 1 ? 100 : 0;
      },
      rows: 25,
    });
    expect(initial).toBe(80);
    expect(driver.sizes).toEqual([{ columns: 100, rows: 25 }]);
    driver.emitExit(0, 0);
  });

  it("adapts an injected PTY driver into a terminal duplex", async () => {
    const fake = new FakePtyDriver();
    const outputs: string[] = [];
    const session = await spawnLocalPty({
      command: "codex",
      cwd: "/workspace",
      driver: fake,
      onOutput: (bytes) => outputs.push(new TextDecoder().decode(bytes)),
    });
    const iterator = session.output[Symbol.asyncIterator]();

    fake.emitData("ready");
    expect(new TextDecoder().decode((await iterator.next()).value)).toBe("ready");
    expect(outputs).toEqual(["ready"]);
    await session.write?.(new TextEncoder().encode("hello"));
    await session.resize?.({ columns: 100, rows: 30 });
    session.kill("SIGTERM");
    fake.emitExit(0, 15);

    await expect(session.exit).resolves.toEqual({ code: 0, signal: 15 });
    expect(fake.writes).toEqual(["hello"]);
    expect(fake.sizes).toEqual([{ columns: 100, rows: 30 }]);
    expect(fake.kills).toEqual(["SIGTERM"]);
    expect((await iterator.next()).done).toBe(true);
  });

  it("writes a non-leading BOM following a split malformed UTF-8 sequence", async () => {
    const driver = new FakePtyDriver();
    const session = await spawnLocalPty({ command: "sh", cwd: "/workspace", driver });
    await session.write?.(Uint8Array.of(0xe7));
    await session.write?.(Uint8Array.of(0xef, 0xbb, 0xbf));
    session.kill();
    driver.emitExit(0, 0);
    await session.exit;
    expect(driver.writes.join("")).toBe("\uFFFD\uFEFF");
  });

  it("observes an exit reported synchronously during registration", async () => {
    const dataDispose = vi.fn();
    const exitDispose = vi.fn();
    const terminal = new FakePtyDriver().spawn();
    const driver: PtyDriver = {
      spawn: () => ({
        ...terminal,
        onData: () => ({ dispose: dataDispose }),
        onExit: (listener) => {
          listener({ exitCode: 7 });
          return { dispose: exitDispose };
        },
      }),
    };
    const session = await spawnLocalPty({ command: "sh", cwd: "/workspace", driver });
    await expect(session.exit).resolves.toEqual({ code: 7, signal: null });
    expect(await collectTerminalOutput(session.output)).toEqual([]);
    expect(dataDispose).toHaveBeenCalledOnce();
    expect(exitDispose).toHaveBeenCalledOnce();
  });

  it("ignores data emitted after exit in the same turn", async () => {
    const driver = new FakePtyDriver();
    const onOutput = vi.fn();
    const session = await spawnLocalPty({ command: "sh", cwd: "/workspace", driver, onOutput });
    driver.emitExit(0, 0);
    driver.emitData("late");
    expect(onOutput).not.toHaveBeenCalled();
    expect(await collectTerminalOutput(session.output)).toEqual([]);
    await session.exit;
  });

  it("releases both PTY subscriptions if data disposal fails", async () => {
    const driver = new FakePtyDriver();
    const pty = driver.spawn();
    const failure = new Error("data disposal failed");
    const exitDispose = vi.fn();
    const session = await spawnLocalPty({
      command: "sh",
      cwd: "/workspace",
      driver: {
        spawn: () => ({
          ...pty,
          onData: () => ({
            dispose: () => {
              throw failure;
            },
          }),
          onExit: (listener) => {
            pty.onExit(listener);
            return { dispose: exitDispose };
          },
        }),
      },
    });
    driver.emitExit(0, 0);
    await expect(session.exit).rejects.toBe(failure);
    expect(exitDispose).toHaveBeenCalledOnce();
  });

  it("settles PTY exit and releases both subscriptions when abort removal fails", async () => {
    const driver = new FakePtyDriver();
    const pty = driver.spawn();
    const signal = new AbortController().signal;
    const failure = new Error("abort removal failed");
    const remove = vi.spyOn(signal, "removeEventListener").mockImplementation(() => {
      throw failure;
    });
    const dataDispose = vi.fn();
    const exitDispose = vi.fn();
    const session = await spawnLocalPty({
      command: "sh",
      cwd: "/workspace",
      signal,
      driver: {
        spawn: () => ({
          ...pty,
          onData: () => ({ dispose: dataDispose }),
          onExit: (listener) => {
            pty.onExit(listener);
            return { dispose: exitDispose };
          },
        }),
      },
    });
    driver.emitExit(7, 0);
    driver.emitExit(0, 0);
    await expect(session.exit).rejects.toBe(failure);
    expect(remove).toHaveBeenCalledOnce();
    expect(dataDispose).toHaveBeenCalledOnce();
    expect(exitDispose).toHaveBeenCalledOnce();
  });

  it.each(["before", "after"] as const)(
    "kills the PTY once when cancellation happens %s abort listener installation",
    async (phase) => {
      const driver = new FakePtyDriver();
      const controller = new AbortController();
      const { signal } = controller;
      const add = signal.addEventListener.bind(signal);
      vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
        if (phase === "before") {
          controller.abort();
        }
        add(...args);
        if (phase === "after") {
          controller.abort();
        }
      });

      const session = await spawnLocalPty({ command: "sh", cwd: "/workspace", driver, signal });
      try {
        expect(driver.kills).toEqual([undefined]);
        expect(getEventListeners(signal, "abort")).toHaveLength(0);
      } finally {
        driver.emitExit(0, 0);
        await session.exit;
      }
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    },
  );

  it("preserves a registration failure after cancellation already killed the PTY", async () => {
    const driver = new FakePtyDriver();
    const controller = new AbortController();
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const failure = new Error("registration failed");
    vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
      add(...args);
      controller.abort();
      throw failure;
    });

    await expect(spawnLocalPty({ command: "sh", cwd: "/workspace", driver, signal })).rejects.toBe(
      failure,
    );
    expect(driver.kills).toEqual([undefined]);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("retries PTY cleanup when the driver's cancellation kill throws", async () => {
    const driver = new FakePtyDriver();
    const controller = new AbortController();
    const failure = new Error("driver kill failed");
    const kill = vi.fn().mockImplementationOnce(() => {
      throw failure;
    });
    await expect(
      spawnLocalPty({
        command: "sh",
        cwd: "/workspace",
        signal: controller.signal,
        driver: {
          spawn: () => {
            controller.abort();
            return { ...driver.spawn(), kill };
          },
        },
      }),
    ).rejects.toBe(failure);
    expect(kill).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    "rolls back a failed listener kill when registration throws=%s",
    async (registrationThrows) => {
      const driver = new FakePtyDriver();
      const controller = new AbortController();
      const { signal } = controller;
      const add = signal.addEventListener.bind(signal);
      const cleanup = vi.fn();
      const killError = new Error("driver kill failed");
      const registrationError = new Error("listener setup failed");
      const kill = vi.fn().mockImplementationOnce(() => {
        throw killError;
      });
      vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
        add(...args);
        controller.abort();
        if (registrationThrows) {
          throw registrationError;
        }
      });

      await expect(
        spawnLocalPty({
          command: "sh",
          cwd: "/workspace",
          signal,
          driver: {
            spawn: () => ({
              ...driver.spawn(),
              kill,
              onData: () => ({ dispose: cleanup }),
              onExit: () => ({ dispose: cleanup }),
            }),
          },
        }),
      ).rejects.toBe(registrationThrows ? registrationError : killError);
      expect(kill).toHaveBeenCalledTimes(2);
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    },
  );

  it("releases an abort listener installed after a synchronous exit", async () => {
    const driver = new FakePtyDriver();
    const controller = new AbortController();
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
      driver.emitExit(7, 0);
      add(...args);
    });
    const session = await spawnLocalPty({ command: "sh", cwd: "/workspace", signal, driver });
    await expect(session.exit).resolves.toEqual({ code: 7, signal: 0 });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    controller.abort();
    expect(driver.kills).toEqual([]);
  });

  it("ignores retained callbacks after registration rolls back", async () => {
    const driver = new FakePtyDriver();
    const pty = driver.spawn();
    const controller = new AbortController();
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    const failure = new Error("abort registration failed");
    vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
      add(...args);
      throw failure;
    });
    vi.spyOn(signal, "removeEventListener").mockImplementation(() => {
      throw new Error("abort removal failed");
    });
    const onOutput = vi.fn();
    await expect(
      spawnLocalPty({
        command: "sh",
        cwd: "/workspace",
        signal,
        onOutput,
        driver: {
          spawn: () => ({
            ...pty,
            onData: (cb) => {
              pty.onData(cb);
              return { dispose() {} };
            },
          }),
        },
      }),
    ).rejects.toBe(failure);

    controller.abort();
    driver.emitData("late");
    expect(driver.kills).toEqual([undefined]);
    expect(onOutput).not.toHaveBeenCalled();
  });

  it("releases the child when exit registration fails", async () => {
    const fake = new FakePtyDriver();
    const dataDispose = vi.fn();
    const failure = new Error("exit registration failed");
    await expect(
      spawnLocalPty({
        command: "sh",
        cwd: "/workspace",
        driver: {
          spawn: () => ({
            ...fake.spawn(),
            onData: () => ({ dispose: dataDispose }),
            onExit: () => {
              throw failure;
            },
          }),
        },
      }),
    ).rejects.toBe(failure);
    expect(dataDispose).toHaveBeenCalledOnce();
    expect(fake.kills).toEqual([undefined]);
  });

  it("keeps empty PTY notifications out of the byte queue", async () => {
    const fake = new FakePtyDriver();
    let callbacks = 0;
    const session = await spawnLocalPty({
      command: "sh",
      cwd: "/workspace",
      driver: fake,
      outputBufferBytes: 1,
      onOutput: () => {
        callbacks++;
      },
    });
    for (let i = 0; i < 64; i++) {
      fake.emitData("");
    }
    fake.emitData("x");
    fake.emitExit(0, 0);
    expect(await collectTerminalOutput(session.output)).toEqual([Uint8Array.of(120)]);
    expect(callbacks).toBe(65);
  });

  it("rejects resize after exit, including an exit during dimension capture", async () => {
    const driver = new FakePtyDriver();
    const session = await spawnLocalPty({ command: "sh", cwd: "/workspace", driver });
    await expect(
      session.resize?.({
        get columns() {
          driver.emitExit(0, 0);
          return 80;
        },
        rows: 24,
      }),
    ).rejects.toMatchObject({ code: "transport_closed" });
    await session.exit;
    await expect(session.resize?.({ columns: 80, rows: 24 })).rejects.toMatchObject({
      code: "transport_closed",
    });
    expect(driver.sizes).toEqual([]);
  });

  it("bounds queued PTY output and preserves split UTF-8 input", async () => {
    const fake = new FakePtyDriver();
    const dropped: number[] = [];
    const session = await spawnLocalPty({
      command: "codex",
      cwd: "/workspace",
      driver: fake,
      outputBufferBytes: 4,
      onOutputDrop: (bytes) => dropped.push(bytes),
    });
    fake.emitData("1234");
    fake.emitData("56");
    const iterator = session.output[Symbol.asyncIterator]();
    expect(new TextDecoder().decode((await iterator.next()).value)).toBe("56");
    expect(dropped).toEqual([4]);

    const euro = new TextEncoder().encode("€");
    await session.write?.(euro.subarray(0, 2));
    await session.write?.(euro.subarray(2));
    expect(fake.writes).toEqual(["€"]);
  });

  it("rejects invalid output buffering before spawning a PTY", async () => {
    const fake = new FakePtyDriver();

    await expect(
      spawnLocalPty({
        command: "codex",
        cwd: "/workspace",
        driver: fake,
        outputBufferBytes: 0,
      }),
    ).rejects.toThrow("outputBufferBytes must be a positive safe integer");
    expect(fake.spawnCalls).toBe(0);
  });

  it("flushes partial UTF-8 input once before closing the PTY", async () => {
    const fake = new FakePtyDriver();
    const session = await spawnLocalPty({
      command: "codex",
      cwd: "/workspace",
      driver: fake,
    });
    const euro = new TextEncoder().encode("€");

    await session.write?.(euro.subarray(0, 2));
    await session.close();
    session.kill("SIGTERM");

    expect(fake.writes).toEqual(["�"]);
    expect(fake.kills).toEqual([undefined, "SIGTERM"]);
    await expect(session.write?.(euro.subarray(2))).rejects.toMatchObject({
      code: "transport_closed",
    });
  });
});

describe("attachLocalStdio", () => {
  it("releases the interruption waiter if external abort registration fails", async ({
    onTestFinished,
  }) => {
    const signal = new AbortController().signal;
    const interrupted = new AbortController().signal;
    const any = vi.spyOn(AbortSignal, "any").mockReturnValueOnce(interrupted);
    onTestFinished(() => any.mockRestore());
    const cause = new Error("abort registration failed");
    signal.addEventListener = () => {
      throw cause;
    };
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    await expect(
      attachLocalStdio(createFakeTerminalDuplex(), {
        signal,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
      }),
    ).rejects.toBe(cause);
    expect(any).toHaveBeenCalledOnce();
    expect(getEventListeners(interrupted, "abort")).toHaveLength(0);
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdout.listenerCount("resize")).toBe(0);
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "starts no stdout write after abort at microtask %i",
    async (delay) => {
      const controller = new AbortController();
      const stdout = new PassThrough();
      const writes: boolean[] = [];
      stdout.on("data", () => writes.push(controller.signal.aborted));
      const next = vi.fn(async () => {
        let tick = Promise.resolve();
        for (let i = 1; i < delay; i++) {
          tick = tick.then(() => {});
        }
        void tick.then(() => controller.abort());
        return { done: false as const, value: Uint8Array.of(1) };
      });
      await attachLocalStdio(
        { output: { [Symbol.asyncIterator]: () => ({ next }) }, close: async () => {} },
        {
          stdin: new PassThrough() as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          signal: controller.signal,
        },
      );
      expect(writes).not.toContain(true);
    },
  );

  it.each(["iterator return", "initial resize", "queued resize"])(
    "awaits %s cleanup after a non-abort failure",
    async (phase) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let startCleanup!: () => void;
      let finishCleanup!: () => void;
      const started = new Promise<void>((resolve) => {
        startCleanup = resolve;
      });
      const cleanup = new Promise<void>((resolve) => {
        finishCleanup = resolve;
      });
      let resizeCalls = 0;
      const attached = attachLocalStdio(
        {
          output: {
            [Symbol.asyncIterator]: () => ({
              next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
              return: async () => {
                if (phase === "iterator return") {
                  startCleanup();
                  await cleanup;
                }
                return { done: true, value: undefined };
              },
            }),
          },
          close: async () => {},
          resize: async () => {
            resizeCalls += 1;
            if (phase === "initial resize" || (phase === "queued resize" && resizeCalls > 1)) {
              startCleanup();
              await cleanup;
            }
          },
        },
        {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
        },
      );
      let settled = false;
      void attached.catch(() => {
        settled = true;
      });
      if (phase === "queued resize") {
        stdout.emit("resize");
      }
      if (phase !== "iterator return") {
        await started;
      }
      const error = new Error("stdin failed");
      stdin.emit("error", error);
      await started;
      try {
        await setImmediate();
        expect(settled).toBe(false);
      } finally {
        finishCleanup();
        stdin.destroy();
        stdout.destroy();
      }
      await expect(attached).rejects.toBe(error);
    },
  );

  it("handles a late stdout error after abort until the pending write settles", async () => {
    const controller = new AbortController();
    const stdin = new PassThrough();
    let markStarted!: () => void;
    let finish!: (error?: Error | null) => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const stdout = new Writable({
      write(_chunk, _encoding, callback) {
        finish = callback;
        markStarted();
      },
    });
    const attached = attachLocalStdio(
      { output: singleOutput(), close: async () => {} },
      {
        signal: controller.signal,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
      },
    );
    await started;
    controller.abort();
    await attached;
    expect(stdout.listenerCount("error")).toBe(1);
    finish(new Error("late EPIPE"));
    await setImmediate();
    expect(stdout.listenerCount("error")).toBe(0);
    stdin.destroy();
    stdout.destroy();
  });

  it("invokes captured stdio methods with their original receivers", async () => {
    const terminal = createFakeTerminalDuplex();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const receivers: unknown[] = [];
    terminal.resize = Object.assign(
      async function (this: unknown) {
        receivers.push(this);
        stdin.emit("data", Buffer.of(1));
        terminal.endOutput();
      },
      { bind: 0, call: 0 },
    );
    terminal.write = Object.assign(
      async function (this: unknown) {
        receivers.push(this);
      },
      { bind: 0, call: 0 },
    );
    const options = {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
      onResize: Object.assign(
        function (this: unknown) {
          receivers.push(this);
        },
        { bind: 0, call: 0 },
      ),
    };
    try {
      await attachLocalStdio(terminal, options);
      expect(receivers).toHaveLength(3);
      expect(receivers[0]).toBe(terminal);
      expect(receivers[1]).toBe(terminal);
      expect(receivers[2]).toBe(options);
    } finally {
      stdin.destroy();
      stdout.destroy();
    }
  });

  it.each(["columns", "resize", "onResize"] as const)(
    "rechecks stdio interruption after reading %s",
    async (field) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const failure = new Error(field);
      const interrupt = () => stdin.emit("error", failure);
      const resize = vi.fn(async () => {});
      const notify = vi.fn();
      const terminal = createFakeTerminalDuplex();
      Object.defineProperty(stdout, "columns", {
        get() {
          if (field === "columns") {
            interrupt();
          }
          return 80;
        },
      });
      Object.defineProperty(terminal, "resize", {
        get() {
          if (field === "resize") {
            interrupt();
          }
          return resize;
        },
      });
      try {
        await expect(
          attachLocalStdio(terminal, {
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: stdout as unknown as NodeJS.WriteStream,
            get onResize() {
              if (field === "onResize") {
                interrupt();
              }
              return notify;
            },
          }),
        ).rejects.toBe(failure);
        expect(resize).toHaveBeenCalledTimes(field === "onResize" ? 1 : 0);
        expect(notify).not.toHaveBeenCalled();
      } finally {
        stdin.destroy();
        stdout.destroy();
      }
    },
  );

  it("suppresses queued input and resize notifications after a stream fails", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const terminal = createFakeTerminalDuplex();
    const failure = new Error("stdin failed during resize");
    const onResize = vi.fn();
    terminal.resize = async () => {
      stdin.emit("data", Buffer.from("pending"));
      stdin.emit("error", failure);
    };
    try {
      await expect(
        attachLocalStdio(terminal, {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
          onResize,
        }),
      ).rejects.toBe(failure);
      expect(terminal.writes).toEqual([]);
      expect(onResize).not.toHaveBeenCalled();
    } finally {
      stdin.destroy();
      stdout.destroy();
    }
  });

  it("honors abort while draining a resize after output has ended", async () => {
    const controller = new AbortController();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let completeOutput!: (result: IteratorResult<Uint8Array>) => void;
    let finishResize!: () => void;
    let markResize!: () => void;
    const resizing = new Promise<void>((resolve) => {
      markResize = resolve;
    });
    let calls = 0;
    const onResize = vi.fn();
    const attached = attachLocalStdio(
      {
        output: {
          [Symbol.asyncIterator]: () => ({
            next: () =>
              new Promise((resolve) => {
                completeOutput = resolve;
              }),
          }),
        },
        close: async () => {},
        resize: async () => {
          if (++calls > 1) {
            markResize();
            await new Promise<void>((resolve) => {
              finishResize = resolve;
            });
          }
        },
      },
      {
        signal: controller.signal,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: stdout as unknown as NodeJS.WriteStream,
        onResize,
      },
    );
    await vi.waitFor(() => expect(completeOutput).toBeTypeOf("function"));
    stdout.emit("resize");
    await resizing;
    completeOutput({ done: true, value: undefined });
    await vi.waitFor(() => expect(stdout.listenerCount("resize")).toBe(0));
    controller.abort();
    await attached;
    finishResize();
    await setImmediate();
    expect(onResize).toHaveBeenCalledOnce();
    stdin.destroy();
    stdout.destroy();
  });

  it("does not forward queued stdin after abort", async () => {
    const controller = new AbortController();
    const stdio = testStdio();
    let finishWrite!: () => void;
    let markWrite!: () => void;
    const writing = new Promise<void>((resolve) => {
      markWrite = resolve;
    });
    const write = vi.fn(async () => {
      markWrite();
      await new Promise<void>((resolve) => {
        finishWrite = resolve;
      });
    });
    const attached = attachLocalStdio(
      { output: neverOutput(), write, close: async () => {} },
      { signal: controller.signal, stdin: stdio.stdin, stdout: stdio.stdout },
    );
    stdio.input("first");
    stdio.input("second");
    await writing;
    controller.abort();
    await attached;
    finishWrite();
    await setImmediate();
    expect(write).toHaveBeenCalledOnce();
  });

  it.each(["output write", "initial resize", "queued resize"])(
    "restores stdio on abort during a pending %s",
    async (phase) => {
      const controller = new AbortController();
      const stdin = new PassThrough();
      let markStarted!: () => void;
      let finish!: () => void;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const stdout = new Writable({
        write(_chunk, _encoding, callback) {
          finish = callback;
          markStarted();
        },
      });
      let resizeCalls = 0;
      const close = vi.fn(async () => {});
      const attached = attachLocalStdio(
        {
          output: phase === "output write" ? singleOutput() : neverOutput(),
          close,
          resize: async () => {
            resizeCalls += 1;
            if (phase === "output write" || (phase === "queued resize" && resizeCalls === 1)) {
              return;
            }
            markStarted();
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
          },
        },
        {
          signal: controller.signal,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
        },
      );
      if (phase === "queued resize") {
        stdout.emit("resize");
      }
      await started;
      controller.abort();
      try {
        await attached;
        expect(close).toHaveBeenCalledWith("aborted");
        expect(stdin.listenerCount("data")).toBe(0);
        expect(stdout.listenerCount("resize")).toBe(0);
        expect(stdin.readableFlowing).toBe(false);
      } finally {
        finish();
        stdin.destroy();
        stdout.destroy();
      }
    },
  );

  it("honors a signal that is already aborted before touching stdio", async () => {
    const controller = new AbortController();
    controller.abort();
    const reasons: Array<string | undefined> = [];
    await attachLocalStdio(
      {
        output: {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
          }),
        },
        close: async (reason) => {
          reasons.push(reason);
        },
      },
      { signal: controller.signal },
    );
    expect(reasons).toEqual(["aborted"]);
  });

  describe.each(["lookup", "call"] as const)("when terminal.close throws during %s", (failure) => {
    it.each(["before attachment", "during setup", "during output"] as const)(
      "preserves the close contract when cancelled %s",
      async (phase) => {
        const controller = new AbortController();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const next = vi.fn(() => {
          controller.abort();
          return Promise.resolve({ done: true as const, value: undefined });
        });
        const cause = new Error("terminal close failed");
        const close = vi.fn((_reason?: string): Promise<void> => {
          throw cause;
        });
        let lookups = 0;
        const terminal = {
          output: { [Symbol.asyncIterator]: () => ({ next }) },
          get close() {
            lookups++;
            if (failure === "lookup") {
              throw cause;
            }
            return close;
          },
        };
        if (phase === "before attachment") {
          controller.abort();
        } else if (phase === "during setup") {
          Object.defineProperty(stdin, "isTTY", {
            get() {
              controller.abort();
              return false;
            },
          });
        }
        try {
          const attached = attachLocalStdio(terminal, {
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: stdout as unknown as NodeJS.WriteStream,
            signal: controller.signal,
          });
          if (phase === "before attachment") {
            await expect(attached).rejects.toBe(cause);
          } else {
            await expect(attached).resolves.toBeUndefined();
          }
          expect(next).toHaveBeenCalledTimes(phase === "during output" ? 1 : 0);
          expect(lookups).toBe(1);
          expect(close.mock.calls).toEqual(failure === "lookup" ? [] : [["aborted"]]);
          expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
        } finally {
          stdin.destroy();
          stdout.destroy();
        }
      },
    );
  });

  it("observes the active close rejection through the returned promise", async () => {
    const controller = new AbortController();
    const stdio = testStdio();
    const readCatch = vi.fn(() => {
      throw new Error("unexpected catch lookup");
    });
    const close = vi.fn(() => {
      const result = Promise.reject<void>(new Error("terminal close failed"));
      return Object.defineProperty(result, "catch", { get: readCatch });
    });
    const attached = attachLocalStdio(
      { output: neverOutput(), close },
      { signal: controller.signal, stdin: stdio.stdin, stdout: stdio.stdout },
    );
    controller.abort();
    expect(close).toHaveBeenCalledExactlyOnceWith("aborted");
    await attached;
    await setImmediate();
    expect(readCatch).not.toHaveBeenCalled();
  });

  it("stops waiting for idle output and cleans up on a later abort", async () => {
    const controller = new AbortController();
    const reasons: Array<string | undefined> = [];
    const removed: string[] = [];
    let paused = false;
    const stdin = {
      isTTY: false,
      readableFlowing: null,
      on: () => undefined,
      off: (event: string) => removed.push(`stdin:${event}`),
      pause: () => {
        paused = true;
      },
    } as unknown as NodeJS.ReadStream;
    const stdout = {
      columns: 80,
      rows: 24,
      on: () => undefined,
      off: (event: string) => removed.push(`stdout:${event}`),
      write: (_bytes: Uint8Array, callback: (error?: Error | null) => void) => {
        callback();
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    const attached = attachLocalStdio(
      {
        output: neverOutput(),
        close: async (reason) => {
          reasons.push(reason);
        },
      },
      { signal: controller.signal, stdin, stdout },
    );
    controller.abort();
    await attached;
    expect(reasons).toEqual(["aborted"]);
    expect(removed).toEqual(["stdin:data", "stdin:error", "stdout:resize", "stdout:error"]);
    expect(paused).toBe(true);
  });

  it("serializes stdin writes before forwarding the next input chunk", async () => {
    const controller = new AbortController();
    const stdio = testStdio();
    const writes: string[] = [];
    let resolveFirstWrite: () => void = noop;
    const firstWrite = new Promise<void>((resolve) => {
      resolveFirstWrite = resolve;
    });
    const attached = attachLocalStdio(
      {
        output: neverOutput(),
        close: async () => undefined,
        write: async (bytes) => {
          writes.push(new TextDecoder().decode(bytes));
          if (writes.length === 1) {
            await firstWrite;
          }
        },
      },
      { signal: controller.signal, stdin: stdio.stdin, stdout: stdio.stdout },
    );

    stdio.input("first");
    stdio.input("second");
    await vi.waitFor(() => expect(writes).toEqual(["first"]));
    resolveFirstWrite();
    await vi.waitFor(() => expect(writes).toEqual(["first", "second"]));

    controller.abort();
    await attached;
  });

  it("captures stdin bytes before a producer reuses its Buffer", async () => {
    const controller = new AbortController();
    const stdio = testStdio();
    const writes: string[] = [];
    const attached = attachLocalStdio(
      {
        output: neverOutput(),
        close: async () => undefined,
        write: async (bytes) => {
          await Promise.resolve();
          writes.push(new TextDecoder().decode(bytes));
        },
      },
      { signal: controller.signal, stdin: stdio.stdin, stdout: stdio.stdout },
    );
    try {
      const source = Buffer.from("first");
      stdio.input(source);
      source.write("later");
      stdio.input(source);
      source.fill(0);
      await vi.waitFor(() => expect(writes).toEqual(["first", "later"]));
    } finally {
      controller.abort();
      await attached;
    }
  });

  it.each(["output completion", "output failure"])(
    "discards queued stdin after %s without waiting for an active write",
    async (phase) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let completeOutput!: (result: IteratorResult<Uint8Array>) => void;
      let rejectOutput!: (error: Error) => void;
      const outputResult = new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
        completeOutput = resolve;
        rejectOutput = reject;
      });
      let finishWrite!: () => void;
      let startWrite!: () => void;
      const writing = new Promise<void>((resolve) => {
        startWrite = resolve;
      });
      const writes: string[] = [];
      const attached = attachLocalStdio(
        {
          output: { [Symbol.asyncIterator]: () => ({ next: () => outputResult }) },
          close: async () => {},
          write: async (bytes) => {
            writes.push(new TextDecoder().decode(bytes));
            startWrite();
            await new Promise<void>((resolve) => {
              finishWrite = resolve;
            });
          },
        },
        {
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
        },
      );
      stdin.write("pending");
      stdin.write("queued");
      await writing;
      try {
        if (phase === "output failure") {
          const error = new Error("output failed");
          rejectOutput(error);
          await expect(attached).rejects.toBe(error);
        } else {
          completeOutput({ done: true, value: undefined });
          await attached;
        }
        expect(stdin.listenerCount("data")).toBe(0);
        expect(stdin.listenerCount("error")).toBe(0);
        expect(stdout.listenerCount("resize")).toBe(0);
        expect(stdout.listenerCount("error")).toBe(0);
        expect(stdin.readableFlowing).toBe(false);
      } finally {
        finishWrite();
        await setImmediate();
        stdin.destroy();
        stdout.destroy();
      }
      expect(writes).toEqual(["pending"]);
    },
  );

  it("rejects and restores stdio when writing stdin fails", async () => {
    const stdio = testStdio();
    const attached = attachLocalStdio(
      {
        output: neverOutput(),
        close: async () => undefined,
        write: async () => {
          throw new Error("stdin write failed");
        },
      },
      { stdin: stdio.stdin, stdout: stdio.stdout },
    );

    stdio.input("broken");
    await expect(attached).rejects.toThrow("stdin write failed");
  });

  it("rejects when stdin emits an error", async () => {
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: false,
      readableFlowing: null,
      pause: () => undefined,
    }) as unknown as NodeJS.ReadStream;
    const stdout = {
      columns: 80,
      rows: 24,
      on: () => undefined,
      off: () => undefined,
      write: (_bytes: Uint8Array, callback: (error?: Error | null) => void) => {
        callback();
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    const attached = attachLocalStdio(
      { output: neverOutput(), close: async () => undefined },
      { stdin, stdout },
    );
    const error = Object.assign(new Error("stdin eio"), { code: "EIO" });
    stdin.emit("error", error);
    await expect(attached).rejects.toBe(error);
  });

  it.each(["lookup", "call"] as const)(
    "suppresses a synchronous return %s failure after cancellation",
    async (phase) => {
      const controller = new AbortController();
      const stdio = testStdio();
      const failure = new Error("return failed");
      const close = vi.fn(async () => undefined);
      const returned = vi.fn(() => {
        throw failure;
      });
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const iterator = {
        next: () => {
          started();
          return new Promise<IteratorResult<Uint8Array>>(() => undefined);
        },
        get return() {
          if (phase === "lookup") {
            throw failure;
          }
          return returned;
        },
      };
      const output = { [Symbol.asyncIterator]: () => iterator };
      const attached = attachLocalStdio({ output, close }, { ...stdio, signal: controller.signal });

      await reading;
      controller.abort();
      await expect(attached).resolves.toBeUndefined();
      expect(close).toHaveBeenCalledExactlyOnceWith("aborted");
      expect(returned).toHaveBeenCalledTimes(phase === "call" ? 1 : 0);
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    },
  );

  it("suppresses iterator cleanup failures after an abort", async () => {
    const controller = new AbortController();
    const readCatch = vi.fn(() => {
      throw new Error("unexpected promise method access");
    });
    const returned = vi.fn(() => {
      const result = Promise.reject(new Error("iterator cleanup failed"));
      Reflect.defineProperty(result, "catch", { get: readCatch });
      return result;
    });
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
        return: returned,
      }),
    };
    const stdio = testStdio();
    const attached = attachLocalStdio(
      { output, close: async () => undefined },
      { signal: controller.signal, stdin: stdio.stdin, stdout: stdio.stdout },
    );

    controller.abort();
    await expect(attached).resolves.toBeUndefined();
    await Promise.resolve();
    expect(returned).toHaveBeenCalledOnce();
    expect(readCatch).not.toHaveBeenCalled();
  });

  it("closes the output iterator when stdout fails", async () => {
    let returned = false;
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => {
          returned = true;
          return { done: true as const, value: undefined };
        },
      }),
    };
    const stdin = {
      isTTY: false,
      readableFlowing: null,
      on: () => undefined,
      off: () => undefined,
      pause: () => undefined,
    } as unknown as NodeJS.ReadStream;
    const stdout = {
      columns: 80,
      rows: 24,
      on: () => undefined,
      off: () => undefined,
      once: () => undefined,
      write: (_bytes: Uint8Array, callback: (error?: Error | null) => void) => {
        callback(new Error("EPIPE"));
        return false;
      },
    } as unknown as NodeJS.WriteStream;

    await expect(
      attachLocalStdio({ output, close: async () => undefined }, { stdin, stdout }),
    ).rejects.toThrow("EPIPE");
    expect(returned).toBe(true);
  });

  it("rejects when stdout emits EPIPE instead of crashing the host", async () => {
    let returned = false;
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => {
          returned = true;
          return { done: true as const, value: undefined };
        },
      }),
    };
    const stdin = {
      isTTY: false,
      readableFlowing: null,
      on: () => undefined,
      off: () => undefined,
      pause: () => undefined,
    } as unknown as NodeJS.ReadStream;
    const error = Object.assign(new Error("EPIPE"), { code: "EPIPE" });
    const stdoutEmitter = new EventEmitter();
    const stdout = Object.assign(stdoutEmitter, {
      columns: 80,
      rows: 24,
      write(_bytes: Uint8Array, callback: (error?: Error | null) => void) {
        queueMicrotask(() => {
          stdoutEmitter.emit("error", error);
          callback(error);
        });
        return false;
      },
    }) as unknown as NodeJS.WriteStream;

    await expect(
      attachLocalStdio({ output, close: async () => undefined }, { stdin, stdout }),
    ).rejects.toBe(error);
    expect(returned).toBe(true);
  });

  it("keeps the stdout error listener while a failed attach still has a write pending", async () => {
    let writeCallback: ((error?: Error | null) => void) | undefined;
    let markWritePending!: () => void;
    const writePending = new Promise<void>((resolve) => {
      markWritePending = resolve;
    });
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    };
    const stdinError = Object.assign(new Error("stdin eio"), { code: "EIO" });
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: false,
      readableFlowing: null,
      pause: () => undefined,
    }) as unknown as NodeJS.ReadStream;
    const epipe = Object.assign(new Error("EPIPE"), { code: "EPIPE" });
    const stdoutEmitter = new EventEmitter();
    const stdout = Object.assign(stdoutEmitter, {
      columns: 80,
      rows: 24,
      write(_bytes: Uint8Array, callback: (error?: Error | null) => void) {
        writeCallback = callback;
        markWritePending();
        return false;
      },
    }) as unknown as NodeJS.WriteStream;

    const attached = attachLocalStdio({ output, close: async () => undefined }, { stdin, stdout });
    await writePending;
    stdin.emit("error", stdinError);
    await expect(attached).rejects.toBe(stdinError);
    expect(stdout.listenerCount("error")).toBe(1);
    expect(() => stdout.emit("error", epipe)).not.toThrow();
    if (writeCallback === undefined) {
      throw new Error("stdout write was not called");
    }
    writeCallback(epipe);
    await Promise.resolve();
    await Promise.resolve();
    expect(stdout.listenerCount("error")).toBe(0);
  });

  it("keeps stdout error protection until delayed destruction closes the stream", async () => {
    let finishDestroy!: () => void;
    const lateError = new Error("delayed destroy failure");
    const stdout = Object.assign(
      new Writable({
        destroy(error, callback) {
          finishDestroy = () => callback(error);
        },
      }),
      { columns: 80, rows: 24 },
    ) as unknown as NodeJS.WriteStream;
    stdout.destroy(lateError);
    expect(stdout.destroyed).toBe(true);
    expect(stdout.closed).toBe(false);

    const output = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    };
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: false,
      readableFlowing: null,
      pause: () => undefined,
    }) as unknown as NodeJS.ReadStream;

    try {
      await expect(
        attachLocalStdio({ output, close: async () => undefined }, { stdin, stdout }),
      ).rejects.toMatchObject({ code: "ERR_STREAM_DESTROYED" });
      expect(stdout.listenerCount("error")).toBe(1);
    } finally {
      stdout.once("error", () => undefined);
      const closed = new Promise<void>((resolve) => stdout.once("close", resolve));
      finishDestroy();
      await closed;
    }
    expect(stdout.listenerCount("error")).toBe(0);
  });

  it("drops stdout listeners when a pending write fails on an already-closed stream", async () => {
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => ({ done: true as const, value: undefined }),
      }),
    };
    const stdin = Object.assign(new EventEmitter(), {
      isTTY: false,
      readableFlowing: null,
      pause: () => undefined,
    }) as unknown as NodeJS.ReadStream;
    const destroyed = Object.assign(new Error("write after destroy"), {
      code: "ERR_STREAM_DESTROYED",
    });
    const stdoutEmitter = new EventEmitter();
    const stdout = Object.assign(stdoutEmitter, {
      columns: 80,
      rows: 24,
      destroyed: true,
      closed: true,
      write(_bytes: Uint8Array, callback: (error?: Error | null) => void) {
        callback(destroyed);
        return false;
      },
    }) as unknown as NodeJS.WriteStream;

    await expect(
      attachLocalStdio({ output, close: async () => undefined }, { stdin, stdout }),
    ).rejects.toBe(destroyed);
    expect(stdout.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("close")).toBe(0);
  });

  it("rejects when stdout emits an error while waiting for output", async () => {
    const stdin = {
      isTTY: false,
      readableFlowing: null,
      on: () => undefined,
      off: () => undefined,
      pause: () => undefined,
    } as unknown as NodeJS.ReadStream;
    const stdout = Object.assign(new EventEmitter(), {
      columns: 80,
      rows: 24,
      write: (_bytes: Uint8Array, callback: (error?: Error | null) => void) => {
        callback();
        return true;
      },
    }) as unknown as NodeJS.WriteStream;
    const attached = attachLocalStdio(
      { output: neverOutput(), close: async () => undefined },
      { stdin, stdout },
    );
    const error = Object.assign(new Error("EPIPE"), { code: "EPIPE" });
    stdout.emit("error", error);
    await expect(attached).rejects.toBe(error);
  });

  it("restores stdio when closing a failed output iterator also fails", async () => {
    const rawModes: boolean[] = [];
    const removed: string[] = [];
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: false as const, value: new Uint8Array([1]) }),
        return: async () => {
          throw new Error("return failed");
        },
      }),
    };
    const stdin = {
      isTTY: true,
      isRaw: false,
      readableFlowing: true,
      setRawMode: (raw: boolean) => rawModes.push(raw),
      resume: () => undefined,
      on: () => undefined,
      off: (event: string) => removed.push(`stdin:${event}`),
      pause: () => {
        throw new Error("flowing stdin must stay flowing");
      },
    } as unknown as NodeJS.ReadStream;
    const stdout = {
      columns: 80,
      rows: 24,
      on: () => undefined,
      off: (event: string) => removed.push(`stdout:${event}`),
      once: () => undefined,
      write: (_bytes: Uint8Array, callback: (error?: Error | null) => void) => {
        callback(new Error("EPIPE"));
        return false;
      },
    } as unknown as NodeJS.WriteStream;

    await expect(
      attachLocalStdio({ output, close: async () => undefined }, { stdin, stdout }),
    ).rejects.toThrow("return failed");
    expect(rawModes).toEqual([true, false]);
    expect(removed).toEqual(["stdin:data", "stdin:error", "stdout:resize"]);
  });

  it.each([0, 1])("keeps shared stdin active when attachment %i finishes first", async (first) => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(raw: boolean) {
        this.isRaw = raw;
      },
    });
    stdin.pause();
    const terminals = [createFakeTerminalDuplex(), createFakeTerminalDuplex()] as const;
    const attachments = terminals.map((terminal) =>
      attachLocalStdio(terminal, {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: new PassThrough() as unknown as NodeJS.WriteStream,
      }),
    );
    stdin.write(Buffer.from([1]));
    await setImmediate();
    const [finished, survivor] = first === 0 ? ([0, 1] as const) : ([1, 0] as const);
    terminals[finished].endOutput();
    await attachments[finished];
    expect(stdin.isRaw).toBe(true);
    expect(stdin.readableFlowing).toBe(true);
    stdin.write(Buffer.from([2]));
    await setImmediate();
    expect(terminals[finished].writes).toEqual([Uint8Array.of(1)]);
    expect(terminals[survivor].writes).toEqual([Uint8Array.of(1), Uint8Array.of(2)]);
    terminals[survivor].endOutput();
    await attachments[survivor];
    expect(stdin.isRaw).toBe(false);
    expect(stdin.readableFlowing).toBe(false);
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdin.listenerCount("error")).toBe(0);
  });

  it.each(["raw", "raw throws", "pause"])(
    "preserves a new attachment started by %s cleanup",
    async (step) => {
      const first = createFakeTerminalDuplex();
      const next = createFakeTerminalDuplex();
      const rawError = new Error("raw");
      let onRestore: (() => void) | undefined;
      let attached: Promise<void> | undefined;
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        isRaw: false,
        setRawMode(raw: boolean) {
          const replacing = !raw && onRestore && step.startsWith("raw");
          if (replacing) {
            onRestore?.();
          }
          this.isRaw = raw;
          if (replacing && step === "raw throws") {
            throw rawError;
          }
        },
      });
      stdin.pause();
      const options = {
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: new PassThrough() as unknown as NodeJS.WriteStream,
      };
      const previous = attachLocalStdio(first, options);
      onRestore = () => {
        onRestore = undefined;
        attached = attachLocalStdio(next, options);
      };
      if (step === "pause") {
        stdin.once("pause", onRestore);
      }
      first.endOutput();
      if (step === "raw throws") {
        await expect(previous).rejects.toBe(rawError);
      } else {
        await previous;
      }
      expect(attached).toBeDefined();
      expect(stdin.isRaw).toBe(true);
      expect(stdin.readableFlowing).toBe(true);
      next.endOutput();
      await attached;
      expect(stdin.isRaw).toBe(false);
      expect(stdin.readableFlowing).toBe(false);
    },
  );

  it("captures the original mode once when a getter attaches another terminal", async () => {
    const stdin = new PassThrough();
    const first = createFakeTerminalDuplex();
    const nested = createFakeTerminalDuplex();
    const options = {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: new PassThrough() as unknown as NodeJS.WriteStream,
    };
    let raw = false;
    let attached: Promise<void> | undefined;
    let attachNested = true;
    Object.defineProperties(stdin, {
      isTTY: { value: true },
      isRaw: {
        get() {
          const before = raw;
          if (attachNested) {
            attachNested = false;
            attached = attachLocalStdio(nested, options);
          }
          return before;
        },
      },
      setRawMode: {
        value: (value: boolean) => {
          raw = value;
        },
      },
    });
    stdin.pause();
    const previous = attachLocalStdio(first, options);
    first.endOutput();
    await previous;
    expect(attached).toBeDefined();
    expect(raw).toBe(true);
    expect(stdin.readableFlowing).toBe(true);
    nested.endOutput();
    await attached;
    expect(raw).toBe(false);
    expect(stdin.readableFlowing).toBe(false);
  });

  it("removes abort listeners after reading the initial stream state fails", async () => {
    const signal = new AbortController().signal;
    const stdin = new PassThrough();
    const failure = new Error("unavailable flow state");
    Object.defineProperty(stdin, "readableFlowing", {
      get() {
        throw failure;
      },
    });
    await expect(
      attachLocalStdio(createFakeTerminalDuplex(), {
        signal,
        stdin: stdin as unknown as NodeJS.ReadStream,
        stdout: new PassThrough() as unknown as NodeJS.WriteStream,
      }),
    ).rejects.toBe(failure);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("preserves idle stdin after obtaining the terminal output iterator fails", async () => {
    const stdin = new PassThrough();
    const options = {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: new PassThrough() as unknown as NodeJS.WriteStream,
    };
    const failure = new Error("output unavailable");
    await expect(
      attachLocalStdio(
        {
          output: {
            [Symbol.asyncIterator]() {
              throw failure;
            },
          },
          close: async () => {},
        },
        options,
      ),
    ).rejects.toBe(failure);
    expect(stdin.readableFlowing).toBeNull();
    const terminal = createFakeTerminalDuplex();
    const attached = attachLocalStdio(terminal, options);
    stdin.write(Buffer.from([7]));
    await setImmediate();
    expect(terminal.writes).toEqual([Uint8Array.of(7)]);
    terminal.endOutput();
    await attached;
  });

  it("leaves an iterator alone when stdin capture fails", async () => {
    const stdin = new PassThrough();
    const error = new Error("unavailable flow state");
    Object.defineProperty(stdin, "readableFlowing", {
      get() {
        throw error;
      },
    });
    let unblock!: () => void;
    const returned = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        unblock = resolve;
      });
      return { done: true as const, value: undefined };
    });
    const signal = new AbortController().signal;
    let rejection: unknown;
    const attached = attachLocalStdio(
      {
        output: { [Symbol.asyncIterator]: () => ({ next: vi.fn(), return: returned }) },
        close: async () => {},
      },
      { stdin: stdin as unknown as NodeJS.ReadStream, signal },
    ).catch((reason: unknown) => {
      rejection = reason;
    });
    try {
      await setImmediate();
      expect(rejection).toBe(error);
      expect(returned).not.toHaveBeenCalled();
      expect(getEventListeners(signal, "abort")).toHaveLength(0);
    } finally {
      unblock?.();
      await attached;
    }
  });

  it("closes an aborted attachment before inspecting its deferred output", async () => {
    const controller = new AbortController();
    const stdin = new PassThrough();
    const close = vi.fn(async () => {});
    const nested = {
      get output(): AsyncIterable<Uint8Array> {
        throw new Error("disposed");
      },
      close,
    };
    const first = createFakeTerminalDuplex();
    const options = {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: new PassThrough() as unknown as NodeJS.WriteStream,
    };
    let attached: Promise<void> | undefined;
    Object.defineProperty(stdin, "isTTY", {
      get() {
        if (!attached) {
          attached = attachLocalStdio(nested, { ...options, signal: controller.signal });
          controller.abort();
        }
        return false;
      },
    });
    const older = attachLocalStdio(first, options);
    first.endOutput();
    await older;
    await attached;
    expect(close.mock.calls).toHaveLength(1);
  });

  it("closes exactly once when cancellation runs during listener registration", async () => {
    const controller = new AbortController();
    const signal = controller.signal;
    const add = signal.addEventListener.bind(signal);
    vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
      add(...args);
      if (getEventListeners(signal, "abort").length === 2) {
        controller.abort();
      }
    });
    const close = vi.fn(async () => {});
    await attachLocalStdio(
      { ...createFakeTerminalDuplex(), close },
      {
        stdin: new PassThrough() as unknown as NodeJS.ReadStream,
        stdout: new PassThrough() as unknown as NodeJS.WriteStream,
        signal,
      },
    );
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("releases shared stdin and other listeners after a removal hook throws", async () => {
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(value: boolean) {
        this.isRaw = value;
      },
    });
    stdin.pause();
    const stdout = new PassThrough();
    const options = {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: stdout as unknown as NodeJS.WriteStream,
    };
    const first = createFakeTerminalDuplex(),
      second = createFakeTerminalDuplex();
    const older = attachLocalStdio(first, options),
      newer = attachLocalStdio(second, options);
    const error = new Error("remove");
    stdin.once("removeListener", () => {
      throw error;
    });
    first.endOutput();
    await expect(older).rejects.toBe(error);
    expect(stdin.listenerCount("error")).toBe(1);
    expect(stdout.listenerCount("resize")).toBe(1);
    expect(stdin.isRaw).toBe(true);
    second.endOutput();
    await newer;
    expect(stdin.isRaw).toBe(false);
    expect(stdin.readableFlowing).toBe(false);
    expect(stdin.listenerCount("error")).toBe(0);
    expect(stdout.listenerCount("resize")).toBe(0);
  });

  it("keeps a replacement pipe flowing when pause starts its attachment", async () => {
    const stdin = new PassThrough();
    const options = {
      stdin: stdin as unknown as NodeJS.ReadStream,
      stdout: new PassThrough() as unknown as NodeJS.WriteStream,
    };
    const first = createFakeTerminalDuplex(),
      second = createFakeTerminalDuplex();
    const older = attachLocalStdio(first, options);
    let newer: Promise<void> | undefined;
    stdin.once("pause", () => {
      newer = attachLocalStdio(second, options);
    });
    first.endOutput();
    await older;
    expect(newer).toBeDefined();
    stdin.write(Buffer.from([7]));
    await setImmediate();
    expect(second.writes).toEqual([Uint8Array.of(7)]);
    second.endOutput();
    await newer;
    expect(stdin.readableFlowing).toBe(false);
  });

  it.each([false, true])(
    "pauses input after raw mode restoration fails (pause throws: %s)",
    async (pauseThrows) => {
      const rawError = new Error("could not restore raw mode");
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        isRaw: false,
        setRawMode(raw: boolean) {
          if (!raw) {
            throw rawError;
          }
          this.isRaw = raw;
        },
      });
      stdin.pause();
      const pause = vi.spyOn(stdin, "pause");
      if (pauseThrows) {
        pause.mockImplementation(() => {
          throw new Error("could not pause");
        });
      }
      await expect(
        attachLocalStdio(
          { output: (async function* () {})(), close: async () => {} },
          {
            stdin: stdin as unknown as NodeJS.ReadStream,
            stdout: new PassThrough() as unknown as NodeJS.WriteStream,
          },
        ),
      ).rejects.toBe(rawError);
      expect(pause).toHaveBeenCalledOnce();
      if (!pauseThrows) {
        expect(stdin.readableFlowing).toBe(false);
      }
    },
  );

  it.each(["raw mode", "resume", "listener"])("rolls back failed %s setup", async (step) => {
    const signal = new AbortController().signal;
    const failure = new Error("setup failed");
    const rawModes: boolean[] = [];
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      isRaw: false,
      setRawMode(raw: boolean) {
        this.isRaw = raw;
        rawModes.push(raw);
        if (step === "raw mode" && raw) {
          throw failure;
        }
      },
    });
    const stdout = new PassThrough();
    if (step === "resume") {
      vi.spyOn(stdin, "resume").mockImplementation(() => {
        throw failure;
      });
    } else if (step === "listener") {
      stdout.on("newListener", () => {
        throw failure;
      });
    }
    const returned = vi.fn(async () => ({ done: true as const, value: undefined }));
    await expect(
      attachLocalStdio(
        {
          output: { [Symbol.asyncIterator]: () => ({ next: vi.fn(), return: returned }) },
          close: async () => {},
        },
        {
          signal,
          stdin: stdin as unknown as NodeJS.ReadStream,
          stdout: stdout as unknown as NodeJS.WriteStream,
        },
      ),
    ).rejects.toBe(failure);
    expect(rawModes).toEqual([true, false]);
    expect(returned).toHaveBeenCalledOnce();
    expect(stdin.listenerCount("data")).toBe(0);
    expect(stdin.listenerCount("error")).toBe(0);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  it("restores stdio when the initial resize fails", async () => {
    const rawModes: boolean[] = [];
    const removed: string[] = [];
    let paused = false;
    const stdin = {
      isTTY: true,
      isRaw: false,
      readableFlowing: null,
      setRawMode: (raw: boolean) => rawModes.push(raw),
      resume: () => undefined,
      on: () => undefined,
      off: (event: string) => removed.push(`stdin:${event}`),
      pause: () => {
        paused = true;
      },
    } as unknown as NodeJS.ReadStream;
    const stdout = {
      columns: 80,
      rows: 24,
      on: () => undefined,
      off: (event: string) => removed.push(`stdout:${event}`),
    } as unknown as NodeJS.WriteStream;

    await expect(
      attachLocalStdio(
        { output: neverOutput(), close: async () => undefined },
        {
          stdin,
          stdout,
          onResize: () => {
            throw new Error("resize failed");
          },
        },
      ),
    ).rejects.toThrow("resize failed");
    expect(rawModes).toEqual([true, false]);
    expect(removed).toEqual(["stdin:data", "stdin:error", "stdout:resize", "stdout:error"]);
    expect(paused).toBe(true);
  });

  it("rejects and restores stdio when a later resize rejects", async () => {
    const removed: string[] = [];
    let resizeListener: () => void = noop;
    let resizeCalls = 0;
    let resolveInitialResize: () => void = noop;
    let rejectLaterResize: (error: Error) => void = noop;
    let completeOutput!: (result: IteratorResult<Uint8Array>) => void;
    const outputResult = new Promise<IteratorResult<Uint8Array>>((resolve) => {
      completeOutput = resolve;
    });
    const initialResize = new Promise<void>((resolve) => {
      resolveInitialResize = resolve;
    });
    const laterResize = new Promise<void>((_, reject) => {
      rejectLaterResize = reject;
    });
    const output = {
      [Symbol.asyncIterator]: () => ({
        next: () => outputResult,
      }),
    };
    const stdin = {
      isTTY: false,
      readableFlowing: true,
      on: () => undefined,
      off: (event: string) => removed.push(`stdin:${event}`),
      pause: () => undefined,
    } as unknown as NodeJS.ReadStream;
    const stdout = {
      columns: 80,
      rows: 24,
      on: (event: string, listener: () => void) => {
        if (event === "resize") {
          resizeListener = listener;
        }
      },
      off: (event: string) => removed.push(`stdout:${event}`),
    } as unknown as NodeJS.WriteStream;
    const attached = attachLocalStdio(
      {
        output,
        close: async () => undefined,
        resize: async () => {
          resizeCalls += 1;
          if (resizeCalls === 1) {
            resolveInitialResize();
            return;
          }
          return laterResize;
        },
      },
      { stdin, stdout },
    );

    await initialResize;
    resizeListener();
    completeOutput({ done: true, value: undefined });
    rejectLaterResize(new Error("resize rejected"));

    await expect(attached).rejects.toThrow("resize rejected");
    expect(removed).toEqual(["stdin:data", "stdin:error", "stdout:resize", "stdout:error"]);
  });
});

describe("readGhosttyAsset", () => {
  it("serves known files without depending on directory discovery", async () => {
    const failure = new Error("directory discovery unavailable");
    const readdir = vi.spyOn(fs, "readdir").mockRejectedValue(failure);
    try {
      await expect(readGhosttyAsset("/missing")).resolves.toBeNull();
      for (const pathname of [GHOSTTY_ASSET_PATHS.module, GHOSTTY_ASSET_PATHS.wasm]) {
        const asset = await readGhosttyAsset(pathname);
        expect(asset).not.toBeNull();
        expect(asset!.body.byteLength).toBeGreaterThan(0);
      }
      await expect(readGhosttyAsset(GHOSTTY_ASSET_PATHS.browserExternal)).rejects.toBe(failure);
    } finally {
      readdir.mockRestore();
    }
  });

  it("exports and resolves the bundled Ghostty asset manifest", async () => {
    expect(GHOSTTY_ASSET_PATHS).toEqual({
      module: "/vendor/ghostty-web.js",
      wasm: "/vendor/ghostty-vt.wasm",
      browserExternal: "/vendor/__vite-browser-external-2447137e.js",
    });
    await expect(readGhosttyAsset("/missing")).resolves.toBeNull();
    const wasm = await readGhosttyAsset(GHOSTTY_ASSET_PATHS.wasm);
    expect(wasm?.contentType).toBe("application/wasm");
    expect(wasm?.body.byteLength).toBeGreaterThan(0);
  });
});

class FakePtyDriver implements PtyDriver {
  spawnCalls = 0;
  readonly writes: string[] = [];
  readonly sizes: Array<{ columns: number; rows: number }> = [];
  readonly kills: Array<string | undefined> = [];
  private dataListener: (data: string) => void = () => undefined;
  private exitListener: (event: { exitCode: number; signal?: number }) => void = () => undefined;

  spawn() {
    this.spawnCalls += 1;
    return {
      onData: (listener: (data: string) => void): DisposableLike => {
        this.dataListener = listener;
        return { dispose: () => undefined };
      },
      onExit: (
        listener: (event: { exitCode: number; signal?: number }) => void,
      ): DisposableLike => {
        this.exitListener = listener;
        return { dispose: () => undefined };
      },
      write: (data: string) => this.writes.push(data),
      resize: (columns: number, rows: number) => this.sizes.push({ columns, rows }),
      kill: (signal?: string) => this.kills.push(signal),
    };
  }

  emitData(data: string): void {
    this.dataListener(data);
  }

  emitExit(exitCode: number, signal: number): void {
    this.exitListener({ exitCode, signal });
  }
}

function neverOutput(): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<Uint8Array>>(() => undefined),
    }),
  };
}

async function* singleOutput(): AsyncIterable<Uint8Array> {
  yield new Uint8Array([42]);
}

function testStdio(): {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  input(value: string | Buffer): void;
} {
  let inputListener: (data: Buffer) => void = noop;
  const stdin = {
    isTTY: false,
    readableFlowing: null,
    on: (event: string, listener: (data: Buffer) => void) => {
      if (event === "data") {
        inputListener = listener;
      }
    },
    off: () => undefined,
    pause: () => undefined,
  } as unknown as NodeJS.ReadStream;
  const stdout = {
    columns: 80,
    rows: 24,
    on: () => undefined,
    off: () => undefined,
    write: (_bytes: Uint8Array, callback: (error?: Error | null) => void) => {
      callback();
      return true;
    },
  } as unknown as NodeJS.WriteStream;
  return {
    stdin,
    stdout,
    input: (value) => inputListener(typeof value === "string" ? Buffer.from(value) : value),
  };
}

function noop(): void {}
