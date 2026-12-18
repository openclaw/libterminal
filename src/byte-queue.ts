import { byteCount, copyByteSuffix } from "./bytes.js";

// Entries before head are released immediately. Move the live suffix only
// when at least as many entries have been consumed as remain.
export class ByteChunks {
  private chunks: (Uint8Array | undefined)[] = [];
  private head = 0;
  byteLength = 0;

  push(chunk: Uint8Array): void {
    this.chunks.push(chunk);
    this.byteLength += chunk.byteLength;
  }

  shift(): Uint8Array | undefined {
    const chunk = this.chunks[this.head];
    if (!chunk) {
      return undefined;
    }
    this.byteLength -= chunk.byteLength;
    this.chunks[this.head++] = undefined;
    if (this.head === this.chunks.length) {
      this.chunks.length = 0;
      this.head = 0;
    } else if (this.head * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.head);
      this.head = 0;
    }
    return chunk;
  }

  trimReplay(limit: number): void {
    while (this.byteLength > limit) {
      const first = this.chunks[this.head]!;
      const excess = this.byteLength - limit;
      if (excess >= first.byteLength) {
        this.shift();
        continue;
      }
      // Only the oldest owned chunk can have a discarded prefix. Copy the
      // suffix once half its backing store is unused, not on every small write.
      const tail = first.subarray(excess);
      this.chunks[this.head] = tail.byteOffset >= tail.byteLength ? tail.slice() : tail;
      this.byteLength -= excess;
    }
  }

  snapshot(): Uint8Array[] {
    const result: Uint8Array[] = [];
    for (let index = this.head; index < this.chunks.length; index++) {
      result.push(this.chunks[index]!.slice());
    }
    return result;
  }
}

export class AsyncByteQueue implements AsyncIterableIterator<Uint8Array> {
  private readonly maxBytes: number;
  private readonly chunks = new ByteChunks();
  private waiters: Array<(result: IteratorResult<Uint8Array>) => void> = [];
  private closed = false;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
    return this;
  }

  enqueue(bytes: Uint8Array, policy: "disconnect" | "drop-oldest"): number {
    if (this.closed) {
      return 0;
    }
    const waiter = this.waiters[0];
    if (waiter) {
      const value = new Uint8Array(bytes);
      this.waiters.shift();
      waiter({ done: false, value });
      return 0;
    }
    const length = byteCount(bytes);
    if (policy === "disconnect" && this.chunks.byteLength + length > this.maxBytes) {
      return length;
    }

    const chunk = copyByteSuffix(bytes, length, this.maxBytes);
    let droppedBytes = 0;
    while (this.chunks.byteLength + length > this.maxBytes) {
      const removed = this.chunks.shift();
      if (!removed) {
        break;
      }
      droppedBytes += removed.byteLength;
    }
    this.chunks.push(chunk);
    return droppedBytes + length - chunk.byteLength;
  }

  async next(): Promise<IteratorResult<Uint8Array>> {
    const chunk = this.chunks.shift();
    if (chunk) {
      return { done: false, value: chunk };
    }
    if (this.closed) {
      return { done: true, value: undefined };
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ done: true, value: undefined });
    }
  }
}
