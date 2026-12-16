import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { abortedResult, ignoreCleanupFailure } from "./abort.js";
import { AbortWaiter } from "./attachment.js";
import { AsyncByteQueue } from "./byte-queue.js";
import { createStreamingTextDecoder } from "./bytes.js";
import { GHOSTTY_ASSET_PATHS, type GhosttyAsset } from "./ghostty-assets.js";
import {
  assertTerminalSize,
  LibterminalError,
  type TerminalDuplex,
  type TerminalExit,
  type TerminalSize,
} from "./index.js";
import { checkedTerminalSize } from "./size.js";

export { GHOSTTY_ASSET_PATHS, type GhosttyAsset } from "./ghostty-assets.js";

export type DisposableLike = {
  dispose(): void;
};

export type PtyProcessLike = {
  onData(listener: (data: string) => void): DisposableLike;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): DisposableLike;
  write(data: string): void;
  resize(columns: number, rows: number): void;
  kill(signal?: string): void;
};

export type PtySpawnOptions = {
  name: string;
  columns: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
};

export type PtyDriver = {
  spawn(command: string, args: string[], options: PtySpawnOptions): PtyProcessLike;
};

export type SpawnLocalPtyOptions = {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  name?: string;
  size?: TerminalSize;
  driver?: PtyDriver;
  signal?: AbortSignal;
  onOutput?: (bytes: Uint8Array) => void;
  outputBufferBytes?: number;
  onOutputDrop?: (droppedBytes: number) => void;
};

export type LocalPtySession = TerminalDuplex & {
  readonly exit: Promise<TerminalExit>;
  kill(signal?: string): void;
};

export type AttachLocalStdioOptions = {
  stdin?: NodeJS.ReadStream;
  stdout?: NodeJS.WriteStream;
  signal?: AbortSignal;
  onResize?: (size: TerminalSize) => void;
};

const textEncoder = new TextEncoder();
const ghosttyAssetPaths = new Set<string>(Object.values(GHOSTTY_ASSET_PATHS));

export async function loadNodePtyDriver(): Promise<PtyDriver> {
  await ensureNodePtySpawnHelperExecutable();
  try {
    const module = await import("node-pty");
    return {
      spawn: (command, args, options) =>
        module.spawn(command, args, {
          name: options.name,
          cols: options.columns,
          rows: options.rows,
          cwd: options.cwd,
          env: options.env,
        }),
    };
  } catch (cause) {
    throw new LibterminalError("pty_unavailable", "node-pty is unavailable", { cause });
  }
}

export async function spawnLocalPty(options: SpawnLocalPtyOptions): Promise<LocalPtySession> {
  throwIfAborted(options.signal);
  const size = checkedTerminalSize(options.size ?? { columns: 120, rows: 34 });
  const outputBufferBytes = options.outputBufferBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(outputBufferBytes) || outputBufferBytes < 1) {
    throw new RangeError("outputBufferBytes must be a positive safe integer");
  }
  const output = new AsyncByteQueue(outputBufferBytes);
  const driver = options.driver ?? (await loadNodePtyDriver());
  throwIfAborted(options.signal);
  const decodeInput = createStreamingTextDecoder();
  const terminal = driver.spawn(options.command, options.args ?? [], {
    name: options.name ?? process.env.TERM ?? "xterm-256color",
    columns: size.columns,
    rows: size.rows,
    cwd: options.cwd,
    env: options.env ?? currentEnvironment(),
  });
  let inputClosed = false;
  const flushInput = () => {
    if (inputClosed) {
      return;
    }
    inputClosed = true;
    const decoded = decodeInput();
    if (decoded) {
      terminal.write(decoded);
    }
  };
  let killSent = false;
  const kill = (signal?: string) => {
    try {
      flushInput();
    } finally {
      terminal.kill(signal);
      killSent = true;
    }
  };
  let dataSubscription: DisposableLike | undefined;
  let exitSubscription: DisposableLike | undefined;
  let observedExit: TerminalExit | undefined;
  let resolveExit!: (event: TerminalExit) => void;
  let rejectExit!: (error: unknown) => void;
  const exit = new Promise<TerminalExit>((resolve, reject) => {
    resolveExit = resolve;
    rejectExit = reject;
  });
  let registrationFailed = false;
  let abortRequested = false;
  let registrationComplete = false;
  let abortFailure: { error: unknown } | undefined;
  const abort = () => {
    if (!registrationFailed && !observedExit && !abortRequested) {
      abortRequested = true;
      try {
        kill();
      } catch (error) {
        if (registrationComplete) {
          throw error;
        }
        // EventTarget reports listener throws outside the registration call.
        abortFailure = { error };
      }
    }
  };
  let attachedSignal: AbortSignal | undefined;
  const disposeSubscriptions = () => {
    try {
      dataSubscription?.dispose();
    } finally {
      exitSubscription?.dispose();
    }
  };
  const settleExit = () => {
    // A host can report exit before registration hands back its final resource.
    if (!observedExit || !registrationComplete) {
      return;
    }
    try {
      attachedSignal?.removeEventListener("abort", abort);
    } catch (error) {
      rejectExit(error);
    }
    try {
      disposeSubscriptions();
      resolveExit(observedExit);
    } catch (error) {
      rejectExit(error);
    }
  };
  try {
    dataSubscription = terminal.onData((data) => {
      if (registrationFailed || observedExit) {
        return;
      }
      const bytes = textEncoder.encode(data);
      if (bytes.length > 0) {
        const droppedBytes = output.enqueue(bytes, "drop-oldest");
        if (droppedBytes > 0) {
          options.onOutputDrop?.(droppedBytes);
        }
      }
      options.onOutput?.(bytes.slice());
    });
    exitSubscription = terminal.onExit(({ exitCode, signal }) => {
      if (observedExit) {
        return;
      }
      observedExit = { code: exitCode, signal: signal ?? null };
      inputClosed = true;
      output.close();
      settleExit();
    });
    if (!observedExit) {
      const signal = options.signal;
      if (signal?.aborted) {
        abort();
      } else if (signal && !observedExit) {
        attachedSignal = signal;
        signal.addEventListener("abort", abort, { once: true });
        if (!abortRequested && !observedExit && signal.aborted) {
          abort();
        }
        if (abortRequested && !observedExit && !abortFailure) {
          signal.removeEventListener("abort", abort);
          attachedSignal = undefined;
        }
      }
    }
    if (abortFailure) {
      throw abortFailure.error;
    }
    registrationComplete = true;
    settleExit();
  } catch (error) {
    registrationFailed = true;
    try {
      attachedSignal?.removeEventListener("abort", abort);
    } catch {
      // Preserve the registration failure.
    }
    try {
      disposeSubscriptions();
    } catch {
      // Preserve the registration failure.
    }
    if (!observedExit && !killSent) {
      try {
        terminal.kill();
      } catch {
        // The driver may already have lost the child.
      }
    }
    throw error;
  }

  const assertRunning = () => {
    if (observedExit) {
      throw new LibterminalError("transport_closed", "PTY has exited");
    }
  };
  return {
    output,
    exit,
    write: async (bytes) => {
      if (inputClosed) {
        throw new LibterminalError("transport_closed", "PTY input is closed");
      }
      const decoded = decodeInput(bytes);
      if (decoded) {
        terminal.write(decoded);
      }
    },
    resize: async (nextSize) => {
      assertRunning();
      const { columns, rows } = checkedTerminalSize(nextSize);
      assertRunning();
      terminal.resize(columns, rows);
    },
    close: async () => kill(),
    kill,
  };
}

type AttachedInput = {
  attachments: number;
  previousRaw: boolean;
  previousFlowing: boolean | null;
  rawModeSet: boolean;
  setupStarted: boolean;
};

const attachedInputs = new WeakMap<NodeJS.ReadStream, AttachedInput>();
const capturingInput = new WeakSet<NodeJS.ReadStream>();

class StdioCleanup {
  private failure?: { error: unknown };

  run(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.failure ??= { error };
    }
  }

  finish(): void {
    if (this.failure) {
      throw this.failure.error;
    }
  }
}

function retainInput(stdin: NodeJS.ReadStream): AttachedInput {
  const current = attachedInputs.get(stdin);
  if (current) {
    current.attachments++;
    return current;
  }
  capturingInput.add(stdin);
  try {
    const input = {
      attachments: 1,
      previousRaw: stdin.isTTY ? stdin.isRaw : false,
      previousFlowing: stdin.readableFlowing,
      rawModeSet: false,
      setupStarted: false,
    };
    attachedInputs.set(stdin, input);
    return input;
  } finally {
    capturingInput.delete(stdin);
  }
}

function releaseInput(stdin: NodeJS.ReadStream, input: AttachedInput): void {
  if (--input.attachments > 0) {
    return;
  }
  try {
    if (!input.setupStarted) {
      return;
    }
    const cleanup = new StdioCleanup();
    cleanup.run(() => {
      if (input.rawModeSet || (stdin.isTTY && stdin.isRaw !== input.previousRaw)) {
        stdin.setRawMode(input.previousRaw);
      }
    });
    // A host hook may attach a new terminal before returning or throwing.
    cleanup.run(() => {
      if (input.attachments > 0 && stdin.isTTY && !stdin.isRaw) {
        stdin.setRawMode(true);
      }
    });
    if (input.attachments === 0 && input.previousFlowing !== true) {
      let wasFlowing = false;
      cleanup.run(() => {
        wasFlowing = stdin.readableFlowing === true;
      });
      cleanup.run(() => {
        if (input.attachments === 0) {
          stdin.pause();
        }
      });
      cleanup.run(() => {
        if (input.attachments > 0 && (wasFlowing || stdin.isTTY) && !stdin.readableFlowing) {
          stdin.resume();
        }
      });
    }
    cleanup.finish();
  } finally {
    if (input.attachments === 0) {
      attachedInputs.delete(stdin);
    }
  }
}

export async function attachLocalStdio(
  terminal: TerminalDuplex,
  options?: AttachLocalStdioOptions,
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) {
    await terminal.close("aborted");
    return;
  }
  const stdin = options?.stdin ?? process.stdin;
  // A getter may reenter before the first attachment finishes capturing the baseline.
  if (capturingInput.has(stdin)) {
    await Promise.resolve();
    if (signal?.aborted) {
      await terminal.close("aborted");
      return;
    }
  }
  const stdout = options?.stdout ?? process.stdout;
  let output: AsyncIterator<Uint8Array> | undefined;
  const failure = new AbortController();
  const interrupted = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
  let firstFailure: { error: unknown } | undefined;
  const rejectFailure = (error: unknown) => {
    if (!firstFailure) {
      firstFailure = { error };
      failure.abort(firstFailure);
    }
  };
  const stopped = new AbortWaiter(interrupted);
  let aborted: AbortWaiter | undefined;
  try {
    aborted = signal && new AbortWaiter(signal);
  } catch (error) {
    try {
      stopped.dispose();
    } catch {
      // Preserve the failure that prevented the attachment.
    }
    throw error;
  }
  const isInterrupted = () => {
    if (firstFailure && interrupted.reason === firstFailure) {
      throw firstFailure.error;
    }
    return interrupted.aborted;
  };
  const waitForOperation = <T>(operation: Promise<T>) => Promise.race([stopped.next(), operation]);
  const waitForCleanup = <T>(operation: Promise<T>) =>
    aborted ? Promise.race([aborted.next(), operation]) : operation;
  let acceptingInput = true;
  let pendingInput = Promise.resolve();
  const writeInput = (data: Buffer | string) => {
    const bytes = typeof data === "string" ? textEncoder.encode(data) : new Uint8Array(data);
    pendingInput = pendingInput.then(async () => {
      if (acceptingInput && !interrupted.aborted) {
        // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply retains the receiver after the interruption check.
        const write = terminal.write;
        if (write != null && acceptingInput && !interrupted.aborted) {
          await Reflect.apply(write, terminal, [bytes]);
        }
      }
    });
    void pendingInput.catch(rejectFailure);
  };
  const resize = async () => {
    if (interrupted.aborted) {
      return;
    }
    const size = terminalSize(stdout);
    if (interrupted.aborted) {
      return;
    }
    // oxlint-disable-next-line typescript/unbound-method -- Reflect.apply retains the receiver after the interruption check.
    const resizeTerminal = terminal.resize;
    if (interrupted.aborted) {
      return;
    }
    await (resizeTerminal == null ? undefined : Reflect.apply(resizeTerminal, terminal, [size]));
    if (interrupted.aborted) {
      return;
    }
    const onResize = options?.onResize;
    if (onResize != null && !interrupted.aborted) {
      Reflect.apply(onResize, options, [size]);
    }
  };
  let pendingResize = Promise.resolve();
  const handleResize = () => {
    pendingResize = pendingResize.then(resize);
    void pendingResize.catch(rejectFailure);
  };
  let closeRequested = false;
  const abort = () => {
    if (!closeRequested) {
      closeRequested = true;
      try {
        void ignoreCleanupFailure(terminal.close("aborted"));
      } catch {
        // Closing is best-effort once the attachment is handling cancellation.
      }
    }
  };
  let stdoutErrorSeen = false;
  let retainingOutputError = false;
  const handleStdoutError = (error: unknown) => {
    stdoutErrorSeen = true;
    rejectFailure(error);
    if (retainingOutputError) {
      releasePendingOutputError();
    }
  };
  function releasePendingOutputError(): void {
    const cleanup = new StdioCleanup();
    cleanup.run(() => stdout.off("error", handleStdoutError));
    cleanup.run(() => stdout.off("close", releasePendingOutputError));
    try {
      cleanup.finish();
    } catch (error) {
      rejectFailure(error);
    }
  }

  let input: AttachedInput | undefined;
  let outputCompleted = false;
  let pendingOutput: Promise<void> | undefined;
  try {
    if (signal?.aborted) {
      abort();
      return;
    }
    input = retainInput(stdin);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    output = terminal.output[Symbol.asyncIterator]();
    if (signal?.aborted) {
      return;
    }
    input.setupStarted = true;
    if (stdin.isTTY) {
      stdin.setRawMode(true);
      input.rawModeSet = true;
      stdin.resume();
    }
    stdin.on("data", writeInput);
    stdin.on("error", rejectFailure);
    stdout.on("resize", handleResize);
    stdout.on("error", handleStdoutError);
    pendingResize = resize();
    await waitForOperation(pendingResize);
    while (!isInterrupted()) {
      const next = await waitForOperation(output.next());
      if (next === abortedResult || next.done) {
        outputCompleted = next !== abortedResult;
        break;
      }
      if (isInterrupted()) {
        break;
      }
      pendingOutput = writeToStream(stdout, next.value);
      if ((await waitForOperation(pendingOutput)) === abortedResult) {
        break;
      }
      pendingOutput = undefined;
    }
    isInterrupted();
  } finally {
    // Queued input must not outlive the attachment, even when an active write is still pending.
    acceptingInput = false;
    const cleanup = new StdioCleanup();
    cleanup.run(() => stdin.off("data", writeInput));
    cleanup.run(() => stdin.off("error", rejectFailure));
    cleanup.run(() => stdout.off("resize", handleResize));
    if (pendingOutput) {
      // A write callback can fail before the stream emits its error or close event.
      retainingOutputError = true;
      let outputClosedBeforeSettlement = false;
      cleanup.run(() => {
        outputClosedBeforeSettlement = stdout.closed;
      });
      cleanup.run(() => stdout.once("close", releasePendingOutputError));
      void pendingOutput.then(releasePendingOutputError, () => {
        if (stdoutErrorSeen || outputClosedBeforeSettlement) {
          releasePendingOutputError();
        }
      });
    } else {
      cleanup.run(() => stdout.off("error", handleStdoutError));
    }
    try {
      if (output && !outputCompleted) {
        const returned = returnStdioOutput(output, signal);
        if (signal?.aborted) {
          void ignoreCleanupFailure(returned);
        } else {
          await waitForCleanup(Promise.resolve(returned));
        }
      }
      await waitForCleanup(pendingResize);
    } finally {
      cleanup.run(() => stopped.dispose());
      cleanup.run(() => aborted?.dispose());
      cleanup.run(() => signal?.removeEventListener("abort", abort));
      const retained = input;
      if (retained) {
        cleanup.run(() => releaseInput(stdin, retained));
      }
      cleanup.finish();
    }
  }
}

export async function ensureNodePtySpawnHelperExecutable(): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  let packageRoot: string;
  try {
    packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.resolve("node-pty"))));
  } catch {
    return;
  }
  for (const candidate of [
    path.join(packageRoot, "build", "Release", "spawn-helper"),
    path.join(packageRoot, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
  ]) {
    try {
      await fs.chmod(candidate, 0o755);
      return;
    } catch {
      // Layouts differ between node-pty releases and platforms.
    }
  }
}

export async function readGhosttyAsset(pathname: string): Promise<GhosttyAsset | null> {
  if (!ghosttyAssetPaths.has(pathname)) {
    return null;
  }
  const isWasm = pathname === GHOSTTY_ASSET_PATHS.wasm;
  let assetPath = fileURLToPath(
    import.meta.resolve(isWasm ? "ghostty-web/ghostty-vt.wasm" : "ghostty-web"),
  );
  if (pathname === GHOSTTY_ASSET_PATHS.browserExternal) {
    assetPath = await findBrowserExternalAsset(path.dirname(assetPath));
  }
  return {
    body: await fs.readFile(assetPath),
    contentType: isWasm ? "application/wasm" : "text/javascript; charset=utf-8",
  };
}

function currentEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function terminalSize(stdout: NodeJS.WriteStream): TerminalSize {
  return assertTerminalSize({
    columns: Math.max(20, stdout.columns || 120),
    rows: Math.max(10, stdout.rows || 34),
  });
}

function returnStdioOutput(output: AsyncIterator<Uint8Array>, signal?: AbortSignal) {
  try {
    return output.return?.();
  } catch (error) {
    if (!signal?.aborted) {
      throw error;
    }
    return undefined;
  }
}

function writeToStream(stream: NodeJS.WriteStream, bytes: Uint8Array): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(bytes, (error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
}

async function findBrowserExternalAsset(distPath: string): Promise<string> {
  const entries = await fs.readdir(distPath);
  const matches = entries.filter((entry) =>
    /^__vite-browser-external-[A-Za-z0-9_-]+\.js$/.test(entry),
  );
  if (matches.length !== 1) {
    throw new LibterminalError(
      "ghostty_unavailable",
      `expected one ghostty-web browser external asset in ${distPath}, found ${matches.length}`,
    );
  }
  return path.join(distPath, matches[0]);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason;
  }
}
