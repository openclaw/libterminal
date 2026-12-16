import type {
  FitAddon as GhosttyFitAddon,
  Ghostty,
  IDisposable,
  ITerminalAddon,
  ITerminalOptions,
  Terminal,
} from "ghostty-web";
import { abortedResult } from "./abort.js";
import { streamAttachment } from "./attachment.js";

export { attachTerminalStream } from "./stream.js";
import { LibterminalError, type TerminalSize } from "./index.js";
import { checkedTerminalSize } from "./size.js";

export {
  createTerminalDefaultColorQueryResponder,
  type TerminalDefaultColorQueryResponder,
  type TerminalDefaultColorQueryResponderOptions,
  type TerminalDefaultColors,
} from "./browser-color-query.js";

export {
  TerminalHubClient,
  type TerminalHubClientOptions,
  type TerminalHubWebSocket,
} from "./browser-hub.js";

export type GhosttyRuntime = {
  ghostty: Ghostty;
  Terminal: typeof import("ghostty-web").Terminal;
  FitAddon: typeof import("ghostty-web").FitAddon;
};

export type GhosttyRuntimeOptions = {
  wasmUrl?: string;
  module?: typeof import("ghostty-web");
};

export type GhosttyTerminalStatus =
  | { state: "loading" }
  | { state: "ready" }
  | { state: "ended" }
  | { state: "error"; error: unknown };

export type CreateGhosttyTerminalOptions = {
  parent: HTMLElement;
  runtime?: GhosttyRuntime;
  /** Owner of the original fit addon after loadAddon returns successfully. */
  fitAddonOwner?: "controller" | "terminal";
  runtimeOptions?: GhosttyRuntimeOptions;
  terminalOptions?: Omit<ITerminalOptions, "disableStdin" | "ghostty">;
  size?: TerminalSize;
  readOnly?: boolean;
  autoFit?: boolean;
  /** Cancels a pending runtime load. Listener-only signals must deliver their abort event. */
  signal?: AbortSignal;
  onData?: (bytes: Uint8Array) => void;
  onResize?: (size: TerminalSize) => void;
  onStatus?: (status: GhosttyTerminalStatus) => void;
};

export type GhosttyTerminalController = {
  readonly terminal: Terminal;
  readonly readOnly: boolean;
  write(bytes: Uint8Array): void;
  resize(size: TerminalSize): void;
  fit(): void;
  setReadOnly(readOnly: boolean): void;
  attach(source: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void>;
  dispose(): void;
};

const textEncoder = new TextEncoder();
const runtimeCache = new Map<string | undefined, Promise<GhosttyRuntime>>();

export async function loadGhosttyRuntime(options?: GhosttyRuntimeOptions): Promise<GhosttyRuntime> {
  let wasmUrl = options?.wasmUrl;
  if (wasmUrl && typeof document !== "undefined") {
    try {
      wasmUrl = new URL(wasmUrl, document.baseURI).href;
    } catch (cause) {
      throw new LibterminalError("ghostty_unavailable", "failed to resolve Ghostty WASM URL", {
        cause,
      });
    }
  }
  if (options?.module) {
    return loadRuntimeFromModule(options.module, wasmUrl);
  }
  let runtime = runtimeCache.get(wasmUrl);
  if (!runtime) {
    runtime = import("ghostty-web").then((module) => loadRuntimeFromModule(module, wasmUrl));
    runtimeCache.set(wasmUrl, runtime);
  }
  try {
    return await runtime;
  } catch (cause) {
    if (runtimeCache.get(wasmUrl) === runtime) {
      runtimeCache.delete(wasmUrl);
    }
    throw new LibterminalError("ghostty_unavailable", "failed to load Ghostty browser runtime", {
      cause,
    });
  }
}

export async function createGhosttyTerminal(
  options: CreateGhosttyTerminalOptions,
): Promise<GhosttyTerminalController> {
  options.onStatus?.({ state: "loading" });
  const signal = options.signal;
  throwIfAborted(signal);
  let terminal: Terminal | undefined;
  let controller: BrowserTerminalController | undefined;
  try {
    const runtime =
      options.runtime ??
      (await (signal
        ? loadRuntimeForTerminal(options.runtimeOptions, signal)
        : loadGhosttyRuntime(options.runtimeOptions)));
    throwIfAborted(signal);
    const readOnly = options.readOnly ?? true;
    terminal = new runtime.Terminal({
      ...options.terminalOptions,
      disableStdin: readOnly,
      ghostty: runtime.ghostty,
    });
    const fitAddon = new runtime.FitAddon();
    controller = new BrowserTerminalController(terminal, fitAddon, readOnly, options);
    controller.loadFitAddon(options.fitAddonOwner);
    terminal.open(options.parent);
    controller.start(signal);
    throwIfAborted(signal);
    options.onStatus?.({ state: "ready" });
    throwIfAborted(signal);
    return controller;
  } catch (cause) {
    try {
      if (controller) {
        controller.dispose();
      } else {
        terminal?.dispose();
      }
    } catch {
      // Preserve the startup or cancellation error after attempting cleanup.
    }
    if (isAbortReason(signal, cause)) {
      throw cause;
    }
    options.onStatus?.({ state: "error", error: cause });
    if (cause instanceof LibterminalError) {
      throw cause;
    }
    throw new LibterminalError("ghostty_unavailable", "failed to create Ghostty browser terminal", {
      cause,
    });
  }
}

class BrowserTerminalController implements GhosttyTerminalController {
  readonly terminal: Terminal;
  private readonly fitAddon: GhosttyFitAddon;
  private readonly addon: ITerminalAddon;
  private ownsFitAddon = true;
  private readonly options: CreateGhosttyTerminalOptions;
  private inputSubscription?: IDisposable;
  private resizeSubscription?: IDisposable;
  private abortSubscription?: IDisposable;
  private disposed = false;
  private currentReadOnly: boolean;
  private readonly disposeController = new AbortController();

  constructor(
    terminal: Terminal,
    fitAddon: GhosttyFitAddon,
    readOnly: boolean,
    options: CreateGhosttyTerminalOptions,
  ) {
    this.terminal = terminal;
    this.fitAddon = fitAddon;
    let released = false;
    this.addon = {
      activate: (target) => fitAddon.activate(target),
      dispose: () => {
        if (!released) {
          released = true;
          fitAddon.dispose();
        }
      },
    };
    this.currentReadOnly = readOnly;
    this.options = options;
  }

  loadFitAddon(owner: CreateGhosttyTerminalOptions["fitAddonOwner"]): void {
    this.terminal.loadAddon(owner === undefined ? this.addon : this.fitAddon);
    this.ownsFitAddon = owner !== "terminal";
  }

  get readOnly(): boolean {
    return this.currentReadOnly;
  }

  start(signal?: AbortSignal): void {
    this.inputSubscription = this.terminal.onData((data) => {
      if (this.disposed || this.currentReadOnly) {
        return;
      }
      const onData = this.options.onData;
      if (onData && !this.disposed && !this.currentReadOnly) {
        Reflect.apply(onData, this.options, [textEncoder.encode(data)]);
      }
    });
    this.resizeSubscription = this.terminal.onResize((event) => {
      if (this.disposed) {
        return;
      }
      // A host event or options accessor can dispose the terminal during dispatch.
      const columns = event.cols;
      if (this.disposed) {
        return;
      }
      const rows = event.rows;
      if (this.disposed) {
        return;
      }
      const onResize = this.options.onResize;
      if (onResize && !this.disposed) {
        Reflect.apply(onResize, this.options, [{ columns, rows }]);
      }
    });
    const size = this.options.size;
    if (size) {
      this.resize(size);
    } else if (this.options.autoFit !== false) {
      this.fitAddon.fit();
    }
    if (this.options.autoFit !== false) {
      this.fitAddon.observeResize();
    }
    if (signal) {
      const abort = () => this.dispose();
      this.abortSubscription = { dispose: () => signal.removeEventListener("abort", abort) };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) {
        abort();
      }
    }
  }

  write(bytes: Uint8Array): void {
    this.assertOpen();
    this.terminal.write(bytes);
  }

  resize(size: TerminalSize): void {
    this.assertOpen();
    const { columns, rows } = checkedTerminalSize(size);
    this.assertOpen();
    this.terminal.resize(columns, rows);
  }

  fit(): void {
    this.assertOpen();
    this.fitAddon.fit();
  }

  setReadOnly(readOnly: boolean): void {
    this.assertOpen();
    this.currentReadOnly = readOnly;
    this.terminal.options.disableStdin = readOnly;
  }

  async attach(source: AsyncIterable<Uint8Array>, signal?: AbortSignal): Promise<void> {
    this.assertOpen();
    const combined = combineAbortSignals(
      this.disposeController.signal,
      signal ?? this.options.signal,
    );
    let completed = false;
    try {
      const attach = streamAttachment(() => {
        completed = true;
      });
      await attach(this.terminal, source, combined.signal);
      this.options.onStatus?.({ state: "ended" });
    } catch (error) {
      completed = false;
      this.options.onStatus?.({ state: "error", error });
      throw error;
    } finally {
      try {
        combined.dispose();
      } catch (error) {
        if (completed) {
          throw error;
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeController.abort("terminal disposed");
    const abortSubscription = this.abortSubscription;
    this.abortSubscription = undefined;
    let firstFailure: { error: unknown } | undefined;
    for (const handle of [
      abortSubscription,
      this.inputSubscription,
      this.resizeSubscription,
      this.ownsFitAddon ? this.addon : undefined,
      this.terminal,
    ]) {
      try {
        handle?.dispose();
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    if (firstFailure) {
      throw firstFailure.error;
    }
  }

  private assertOpen(): void {
    if (this.disposed) {
      throw new LibterminalError("transport_closed", "Ghostty browser terminal is disposed");
    }
  }
}

function runtimeAbortSignal(signal: AbortSignal): AbortSignal {
  // Native dependents follow cancellation even when the caller stops event propagation.
  try {
    if (typeof globalThis.AbortSignal?.any === "function") {
      return AbortSignal.any([signal]);
    }
    if (
      typeof document !== "undefined" &&
      typeof AbortSignal !== "undefined" &&
      typeof Request === "function"
    ) {
      // WebKit can accept a forwarding proxy here without following its cancellation.
      const descriptor = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted");
      if (descriptor?.get) {
        descriptor.get.call(signal);
        return new Request("data:,", { signal }).signal;
      }
    }
    return signal;
  } catch (error) {
    // A forwarding proxy can implement the listener API without the native signal brand.
    if (!(error instanceof TypeError)) {
      throw error;
    }
    return signal;
  }
}

async function loadRuntimeForTerminal(
  options: GhosttyRuntimeOptions | undefined,
  signal: AbortSignal,
): Promise<GhosttyRuntime> {
  const observed = runtimeAbortSignal(signal);
  let wake!: () => void;
  const cancelled = new Promise<typeof abortedResult>((resolve) => {
    wake = () => {
      if (observed.aborted) {
        resolve(abortedResult);
      }
    };
  });
  let runtime: GhosttyRuntime;
  try {
    observed.addEventListener("abort", wake);
    throwIfAborted(signal);
    const result = await Promise.race([cancelled, loadGhosttyRuntime(options)]);
    if (result === abortedResult) {
      throw signal.reason;
    }
    runtime = result;
  } catch (cause) {
    try {
      observed.removeEventListener("abort", wake);
    } catch {
      // Keep the original cancellation or loader failure.
    }
    throw cause;
  }
  observed.removeEventListener("abort", wake);
  return runtime;
}

async function loadRuntimeFromModule(
  module: typeof import("ghostty-web"),
  wasmUrl?: string,
): Promise<GhosttyRuntime> {
  try {
    const ghostty = await module.Ghostty.load(wasmUrl);
    return { ghostty, Terminal: module.Terminal, FitAddon: module.FitAddon };
  } catch (cause) {
    throw new LibterminalError("ghostty_unavailable", "failed to load Ghostty WASM", { cause });
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason;
  }
}

function isAbortReason(signal: AbortSignal | undefined, cause: unknown): boolean {
  if (!signal?.aborted) {
    return false;
  }
  const reason: unknown = signal.reason;
  if (Object.is(cause, reason)) {
    return true;
  }
  return reason === undefined && cause instanceof DOMException && cause.name === "AbortError";
}

function combineAbortSignals(
  first: AbortSignal,
  second?: AbortSignal,
): { signal: AbortSignal; dispose(): void } {
  if (!second) {
    return { signal: first, dispose: () => undefined };
  }
  const controller = new AbortController();
  const forward = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason);
    }
  };
  const abortFirst = () => forward(first);
  const abortSecond = () => forward(second);
  const removals: (() => void)[] = [];
  const dispose = () => {
    let firstFailure: { error: unknown } | undefined;
    for (const remove of removals) {
      try {
        remove();
      } catch (error) {
        firstFailure ??= { error };
      }
    }
    if (firstFailure) {
      throw firstFailure.error;
    }
  };
  const forwardCurrentAbort = () => {
    if (first.aborted) {
      abortFirst();
    } else if (second.aborted) {
      abortSecond();
    }
  };
  forwardCurrentAbort();
  if (!controller.signal.aborted) {
    try {
      for (const [signal, listener] of [
        [first, abortFirst],
        [second, abortSecond],
      ] as const) {
        removals.push(() => signal.removeEventListener("abort", listener));
        signal.addEventListener("abort", listener, { once: true });
      }
      if (!controller.signal.aborted) {
        forwardCurrentAbort();
      }
    } catch (error) {
      try {
        dispose();
      } catch {
        // Preserve the error from listener installation.
      }
      throw error;
    }
  }
  return { signal: controller.signal, dispose };
}
