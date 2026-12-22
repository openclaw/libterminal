import { copyMessageBytes, getArrayBufferReader } from "./bytes.js";
import {
  TerminalMessageType,
  encodeTerminalFrame,
  tryDecodeTerminalFrame,
  type TerminalFrame,
  type TerminalFrameLimits,
} from "./protocol.js";
import { SocketListeners } from "./socket-listeners.js";
import { safeClose } from "./websocket-close.js";

export type TerminalHubWebSocket = {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  addEventListener(type: "error", listener: () => void): void;
  removeEventListener(type: "open", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
  removeEventListener(type: "error", listener: () => void): void;
};

export type TerminalHubClientOptions = {
  url: string | (() => string);
  frameLimits?: TerminalFrameLimits;
  reconnectDelayMs?: number;
  shouldReconnect?: () => boolean;
  socketFactory?: (url: string) => TerminalHubWebSocket;
  onOpen?: () => void;
  onFrame?: (frame: TerminalFrame) => void;
  onClose?: (event: { code?: number; reason?: string }) => void;
  onError?: (error?: unknown) => void;
};

const textEncoder = new TextEncoder();
const WEB_SOCKET_CLOSING = 2;
const WEB_SOCKET_OPEN = 1;
const MAX_SETUP_REQUESTS_PER_TURN = 64;

export class TerminalHubClient {
  private readonly options: TerminalHubClientOptions;
  private socket: TerminalHubWebSocket | undefined;
  private detachSocket?: () => void;
  private setupRequests?: Array<() => void>;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private closedByCaller = false;
  private latestClose?: symbol;

  constructor(options: TerminalHubClientOptions) {
    this.options = options;
  }

  get isOpen(): boolean {
    return this.socket?.readyState === WEB_SOCKET_OPEN;
  }

  connect(): void {
    const latestClose = this.latestClose;
    if (this.setupRequests) {
      this.setupRequests.push(() => this.connectSocket(latestClose));
      return;
    }
    const requests: Array<() => void> = [];
    this.setupRequests = requests;
    try {
      this.connectSocket(latestClose);
    } finally {
      this.drainSetupRequests(requests);
    }
  }

  private drainSetupRequests(requests: Array<() => void>): void {
    let count = 0;
    for (const request of requests) {
      this.notify(request);
      if (++count === MAX_SETUP_REQUESTS_PER_TURN) {
        break;
      }
    }
    if (count === requests.length) {
      this.setupRequests = undefined;
      return;
    }
    // Keep the same FIFO across turns so a synchronous retry loop yields to host I/O.
    requests.splice(0, count);
    setTimeout(() => this.drainSetupRequests(requests), 0);
  }

  private connectSocket(latestClose: symbol | undefined): void {
    // A deferred operation can run after a newer close has suppressed incoming events.
    if (this.latestClose === latestClose) {
      this.closedByCaller = false;
    }
    if (this.socket && this.socket.readyState < WEB_SOCKET_CLOSING) {
      return;
    }
    this.clearReconnectTimer();
    let socket: TerminalHubWebSocket;
    try {
      socket = (this.options.socketFactory ?? defaultTerminalHubSocketFactory)(this.resolveUrl());
    } catch (error) {
      this.reportError(error);
      this.scheduleReconnect();
      return;
    }
    const previous = this.detachSocket;
    const listeners = new SocketListeners((error) => this.reportError(error));
    const detach = () => listeners.dispose();
    const isCurrent = () => this.detachSocket === detach;
    this.socket = socket;
    this.detachSocket = detach;
    const acceptsMessages = () => isCurrent() && !this.closedByCaller;
    let messageQueue = Promise.resolve();
    const enqueueMessage = (task: () => Promise<void>) => {
      messageQueue = messageQueue
        .catch(noop)
        .then(task)
        .catch((error: unknown) => {
          if (acceptsMessages()) {
            this.reportError(error);
          }
        });
    };
    try {
      try {
        listeners.add(socket, "close", this.handleClose(isCurrent));
      } finally {
        previous?.();
      }
      if (!isCurrent()) {
        return;
      }
      socket.binaryType = "arraybuffer";
      listeners.add(socket, "open", this.handleOpen(acceptsMessages));
      listeners.add(socket, "message", this.handleMessage(acceptsMessages, enqueueMessage));
      listeners.add(socket, "error", this.handleError(isCurrent));
    } catch (error) {
      if (isCurrent()) {
        this.socket = undefined;
        this.detachSocket = undefined;
      }
      detach();
      if (this.socket !== socket) {
        safeClose(socket, 1011, "terminal hub setup failed", (cause) => this.reportError(cause));
      }
      throw error;
    }
  }

  send(params: { type: TerminalMessageType; sessionId?: string; payload?: Uint8Array }): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== WEB_SOCKET_OPEN) {
      return false;
    }
    try {
      socket.send(encodeTerminalFrame(params, this.options.frameLimits));
      return true;
    } catch (error) {
      this.reportError(error);
      return false;
    }
  }

  close(code = 1000, reason = "terminal hub closed"): void {
    this.latestClose = Symbol();
    if (this.setupRequests) {
      this.closedByCaller = true;
      this.clearReconnectTimer();
      this.setupRequests.push(() => this.closeSocket(code, reason));
      return;
    }
    this.closeSocket(code, reason);
  }

  private closeSocket(code: number, reason: string): void {
    this.closedByCaller = true;
    this.clearReconnectTimer();
    const socket = this.socket;
    if (!socket || socket.readyState >= WEB_SOCKET_CLOSING) {
      return;
    }
    safeClose(socket, code, reason, (error) => this.reportError(error));
  }

  private handleOpen(acceptsMessages: () => boolean): () => void {
    return () => {
      if (!acceptsMessages()) {
        return;
      }
      this.send({ type: TerminalMessageType.Hello });
      if (acceptsMessages()) {
        this.notify(() => {
          const onOpen = this.options.onOpen;
          if (onOpen != null && acceptsMessages() && this.isOpen && acceptsMessages()) {
            Reflect.apply(onOpen, this.options, []);
          }
        });
      }
    };
  }

  private handleMessage(
    acceptsMessages: () => boolean,
    enqueueMessage: (task: () => Promise<void>) => void,
  ): (event: { data: unknown }) => void {
    return (event) => {
      if (!acceptsMessages()) {
        return;
      }
      const bytes = terminalFrameBytes(event.data);
      void bytes.catch(noop);
      enqueueMessage(async () => {
        if (!acceptsMessages()) {
          return;
        }
        const frame = tryDecodeTerminalFrame(await bytes, this.options.frameLimits);
        if (frame && acceptsMessages()) {
          this.notify(() => {
            const onFrame = this.options.onFrame;
            if (onFrame != null && acceptsMessages()) {
              Reflect.apply(onFrame, this.options, [frame]);
            }
          });
        }
      });
    };
  }

  private handleClose(
    isCurrent: () => boolean,
  ): (event: { code?: number; reason?: string }) => void {
    return (event) => {
      if (!isCurrent()) {
        return;
      }
      const detach = this.detachSocket;
      this.detachSocket = undefined;
      this.socket = undefined;
      detach?.();
      this.notify(() => this.options.onClose?.(event));
      this.scheduleReconnect();
    };
  }

  private handleError(isCurrent: () => boolean): () => void {
    return () => {
      if (isCurrent()) {
        this.reportError();
      }
    };
  }

  private resolveUrl(): string {
    const source = this.options.url;
    const url = typeof source === "function" ? Reflect.apply(source, this.options, []) : source;
    if (typeof url !== "string" || !url.trim()) {
      throw new TypeError("Terminal hub URL must be a nonblank string");
    }
    return url;
  }

  private scheduleReconnect(): void {
    const latestClose = this.latestClose;
    if (this.closedByCaller || this.reconnectTimer !== undefined || !this.shouldReconnect()) {
      return;
    }
    const delay = this.options.reconnectDelayMs ?? 1500;
    if (this.latestClose !== latestClose || this.reconnectTimer !== undefined) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.shouldReconnect() && !this.closedByCaller) {
        this.connect();
      }
    }, delay);
  }

  private shouldReconnect(): boolean {
    try {
      return Boolean(this.options.shouldReconnect?.());
    } catch (error) {
      this.reportError(error);
      return false;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private notify(callback: () => void): void {
    try {
      callback();
    } catch (error) {
      this.reportError(error);
    }
  }

  private reportError(error?: unknown): void {
    try {
      this.options.onError?.(error);
    } catch {}
  }
}

function defaultTerminalHubSocketFactory(url: string): TerminalHubWebSocket {
  return new WebSocket(url);
}

async function terminalFrameBytes(data: unknown): Promise<Uint8Array> {
  const bytes = copyMessageBytes(data);
  if (bytes) {
    return bytes;
  }
  const read = getArrayBufferReader(data);
  if (read) {
    return new Uint8Array(new Uint8Array(await read()));
  }
  return textEncoder.encode(String(data));
}

function noop(): void {}
