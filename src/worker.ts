import {
  arrayBufferByteLength,
  copyMessageBytes,
  copyViewBytes,
  getArrayBufferReader,
  isArrayBuffer,
} from "./bytes.js";
import { FirstFailure } from "./first-failure.js";
import { LibterminalError } from "./index.js";
import { SocketListeners } from "./socket-listeners.js";
import { cleanReason, safeClose } from "./websocket-close.js";

export const WEB_SOCKET_CONNECTING = 0;
export const WEB_SOCKET_OPEN = 1;
const WEB_SOCKET_CLOSING = 2;
const WEB_SOCKET_CLOSED = 3;

export type WebSocketPayload = string | ArrayBuffer;

export type WebSocketMessageEventLike = {
  data: unknown;
};

export type WebSocketCloseEventLike = {
  code?: number;
  reason?: string;
};

export type WebSocketLike = {
  readonly readyState: number;
  send(data: WebSocketPayload): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  addEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  addEventListener(type: "error", listener: () => void): void;
  removeEventListener(type: "message", listener: (event: WebSocketMessageEventLike) => void): void;
  removeEventListener(type: "close", listener: (event: WebSocketCloseEventLike) => void): void;
  removeEventListener(type: "error", listener: () => void): void;
};

export type WebSocketBridgeOptions = {
  canSendLeft?: () => Promise<boolean>;
  reconcileSubscription?: () => void;
  deniedReason?: string;
  controlCheckIntervalMs?: number;
  forwardRightOutputAcknowledgements?: boolean;
  acknowledgeRightOutputImmediately?: boolean;
  sanitizeCloseReason?: (reason: string) => string;
  onError?: (error: unknown) => void;
};

export type WebSocketBridge = {
  readonly completed: Promise<void>;
  readonly rightOutputAcknowledgementBytes: number;
  revalidateControl(): Promise<boolean>;
  close(code?: number, reason?: string): void;
};

const encoder = new TextEncoder();
const MAX_OUTPUT_ACKNOWLEDGEMENT_BYTES = 1024 * 1024;

export function bridgeWebSockets(
  left: WebSocketLike,
  right: WebSocketLike,
  options: WebSocketBridgeOptions = {},
): WebSocketBridge {
  const deniedReason = options.deniedReason ?? "terminal control revoked";
  const controlCheckIntervalMs = options.controlCheckIntervalMs ?? 5000;
  let leftInputQueue = Promise.resolve();
  let rightOutputQueue = Promise.resolve();
  let controlTimer: ReturnType<typeof setInterval> | undefined;
  let controlCheckInFlight: Promise<boolean> | undefined;
  const cancelControlChecks = new Set<() => void>();
  let leftCanSend = true;
  let outstandingRightBytes = 0;
  let stopped = false;
  let resolveCompleted!: () => void;
  const completed = new Promise<void>((resolve) => {
    resolveCompleted = resolve;
  });
  const reportError = (error: unknown) => {
    try {
      options.onError?.(error);
    } catch {}
  };
  const sanitizeReason = (value: unknown) => {
    const source = typeof value === "string" ? value : "";
    try {
      return cleanReason(options.sanitizeCloseReason?.(source) ?? source);
    } catch (error) {
      reportError(error);
      return "";
    }
  };

  const listeners = new SocketListeners(reportError);
  const stop = (forwardClose?: () => void) => {
    if (stopped) {
      return;
    }
    stopped = true;
    try {
      forwardClose?.();
    } finally {
      for (const cancel of cancelControlChecks) {
        cancel();
      }
      cancelControlChecks.clear();
      if (controlTimer) {
        clearInterval(controlTimer);
        controlTimer = undefined;
      }
      listeners.dispose();
      void Promise.allSettled([leftInputQueue, rightOutputQueue]).then(() => resolveCompleted());
    }
  };

  const close = (code = 1000, reason = "bridge closed") => {
    stop(() => {
      const sanitized = sanitizeReason(reason);
      closeSockets([left, right], code, () => sanitized);
    });
  };

  const fail = (error: unknown) => {
    if (stopped) {
      return;
    }
    reportError(error);
    close(1011, "terminal bridge error");
  };

  const verifyControl = async (): Promise<boolean> => {
    if (!options.canSendLeft) {
      return true;
    }
    let canSend = false;
    try {
      canSend = await options.canSendLeft();
    } catch (error) {
      if (!stopped) {
        reportError(error);
      }
    }
    if (stopped) {
      return false;
    }
    leftCanSend = canSend;
    if (!canSend) {
      close(1008, deniedReason);
    }
    return canSend;
  };

  const revalidateControl = async (): Promise<boolean> => {
    if (stopped) {
      return false;
    }
    try {
      options.reconcileSubscription?.();
      if (stopped) {
        return false;
      }
      if (!controlCheckInFlight) {
        // A verifier may itself await a nested check before providing its decision.
        const decision = verifyControl();
        let cancel!: () => void;
        const pending = new Promise<boolean>((resolve, reject) => {
          cancel = () => resolve(false);
          void decision.then(resolve, reject);
        });
        const checked = pending.finally(() => {
          cancelControlChecks.delete(cancel);
          if (controlCheckInFlight === checked) {
            controlCheckInFlight = undefined;
          }
        });
        if (stopped) {
          cancel();
        } else {
          cancelControlChecks.add(cancel);
        }
        controlCheckInFlight = checked;
      }
      const allowed = await controlCheckInFlight;
      return !stopped && allowed;
    } catch (error) {
      fail(error);
      return false;
    }
  };

  const canForward = () => !stopped && pairIsOpen(left, right);

  function captureMessage(enqueue: (data: unknown) => void) {
    return (event: WebSocketMessageEventLike): void => {
      if (stopped) {
        return;
      }
      try {
        const data = event.data;
        const captured = copyMessageBytes(data)?.buffer ?? data;
        if (!stopped) {
          enqueue(captured);
        }
      } catch (error) {
        fail(error);
      }
    };
  }

  const onLeftMessage = captureMessage((data) => {
    leftInputQueue = leftInputQueue
      .then(async () => {
        if (!canForward()) {
          return;
        }
        if (!leftCanSend || !(await revalidateControl()) || !canForward()) {
          return;
        }
        const forwarded = await normalizeWebSocketMessageData(data);
        if (!canForward()) {
          return;
        }
        const acknowledgedBytes = options.forwardRightOutputAcknowledgements
          ? decodeOutputAcknowledgement(forwarded)
          : null;
        if (acknowledgedBytes !== null) {
          if (acknowledgedBytes <= outstandingRightBytes) {
            outstandingRightBytes -= acknowledgedBytes;
            sendOutputAcknowledgement(right, acknowledgedBytes);
          }
          return;
        }
        right.send(forwarded);
      })
      .catch(fail);
  });

  const onRightMessage = captureMessage((data) => {
    rightOutputQueue = rightOutputQueue
      .then(async () => {
        if (!canForward()) {
          return;
        }
        const forwarded = await normalizeWebSocketMessageData(data);
        if (!canForward()) {
          return;
        }
        // A successful send can transfer the buffer and detach it before returning.
        const binaryLength = arrayBufferByteLength(forwarded);
        left.send(forwarded);
        if (options.forwardRightOutputAcknowledgements) {
          outstandingRightBytes += binaryLength ?? terminalMessageByteLength(forwarded);
        } else if (options.acknowledgeRightOutputImmediately) {
          sendOutputAcknowledgement(right, binaryLength ?? terminalMessageByteLength(forwarded));
        }
      })
      .catch(fail);
  });

  try {
    listeners.add(left, "message", onLeftMessage);
    listeners.add(right, "message", onRightMessage);
    listeners.add(left, "close", (event: WebSocketCloseEventLike) =>
      stop(() => closePeer(event, right, sanitizeReason)),
    );
    listeners.add(right, "close", (event: WebSocketCloseEventLike) =>
      stop(() => closePeer(event, left, sanitizeReason)),
    );
    listeners.add(left, "error", () =>
      fail(new LibterminalError("transport_closed", "left WebSocket failed")),
    );
    listeners.add(right, "error", () =>
      fail(new LibterminalError("transport_closed", "right WebSocket failed")),
    );

    if (left.readyState >= WEB_SOCKET_CLOSED || right.readyState >= WEB_SOCKET_CLOSED) {
      const peers: WebSocketLike[] = [];
      const failures = new FirstFailure();
      for (const socket of [left, right]) {
        failures.run(() => {
          if (!(socket.readyState >= WEB_SOCKET_CLOSED)) {
            peers.push(socket);
          }
        });
      }
      const closeOpenPeers = () =>
        closeSockets(peers, 1000, () => sanitizeReason("peer closed"), failures);
      // A readiness getter may already have stopped the bridge during startup.
      if (stopped) {
        closeOpenPeers();
      } else {
        stop(closeOpenPeers);
      }
    } else if (
      left.readyState < WEB_SOCKET_CLOSING &&
      right.readyState < WEB_SOCKET_CLOSING &&
      options.canSendLeft
    ) {
      void revalidateControl();
      if (!stopped && controlCheckIntervalMs > 0) {
        controlTimer = setInterval(() => void revalidateControl(), controlCheckIntervalMs);
      }
    }
  } catch (error) {
    stop();
    throw error;
  }

  return {
    completed,
    get rightOutputAcknowledgementBytes() {
      return outstandingRightBytes;
    },
    revalidateControl,
    close,
  };
}

export function terminalOutputAcknowledgements(value: string): boolean {
  try {
    return new URL(value).searchParams.get("flow") === "ack-v1";
  } catch {
    return false;
  }
}

export function decodeOutputAcknowledgement(value: WebSocketPayload): number | null {
  if (typeof value !== "string" || !value.startsWith("{") || value.length > 100) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!isRecord(parsed)) {
      return null;
    }
    const bytes = parsed.bytes;
    return parsed.type === "ack" &&
      typeof bytes === "number" &&
      Number.isInteger(bytes) &&
      bytes > 0 &&
      bytes <= MAX_OUTPUT_ACKNOWLEDGEMENT_BYTES
      ? bytes
      : null;
  } catch {
    return null;
  }
}

export function terminalMessageByteLength(value: WebSocketPayload): number {
  return typeof value === "string" ? encoder.encode(value).byteLength : value.byteLength;
}

export function sendOutputAcknowledgement(socket: WebSocketLike, bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    return;
  }
  while (bytes > 0 && socket.readyState === WEB_SOCKET_OPEN) {
    const acknowledgedBytes = Math.min(bytes, MAX_OUTPUT_ACKNOWLEDGEMENT_BYTES);
    socket.send(JSON.stringify({ type: "ack", bytes: acknowledgedBytes }));
    bytes -= acknowledgedBytes;
  }
}

export async function normalizeWebSocketMessageData(data: unknown): Promise<WebSocketPayload> {
  if (typeof data === "string" || isArrayBuffer(data)) {
    return data;
  }
  if (ArrayBuffer.isView(data)) {
    return copyViewBytes(data).buffer;
  }
  if (typeof Blob !== "undefined" && data instanceof Blob) {
    return data.arrayBuffer();
  }
  const read = getArrayBufferReader(data);
  if (read) {
    return read();
  }
  return String(data);
}

function pairIsOpen(left: WebSocketLike, right: WebSocketLike): boolean {
  return left.readyState === WEB_SOCKET_OPEN && right.readyState === WEB_SOCKET_OPEN;
}

function closePeer(
  event: WebSocketCloseEventLike,
  peer: WebSocketLike,
  sanitizeReason: (value: unknown) => string,
): void {
  if (canClose(peer)) {
    safeClose(peer, event.code || 1000, sanitizeReason(event.reason || "peer closed"));
  }
}

function closeSockets(
  sockets: WebSocketLike[],
  code: number,
  reason: () => string,
  failures = new FirstFailure(),
): void {
  for (const socket of sockets) {
    failures.run(() => {
      if (canClose(socket)) {
        safeClose(socket, code, reason());
      }
    });
  }
  failures.rethrow();
}

function canClose(socket: WebSocketLike): boolean {
  return socket.readyState === WEB_SOCKET_OPEN || socket.readyState === WEB_SOCKET_CONNECTING;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}
