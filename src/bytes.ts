const arrayBufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength")!;

// TypedArray.set copies the internal element count even if an instance shadows length.
const typedArray = Reflect.getPrototypeOf(Uint8Array.prototype)!;
const elementCount: TypedPropertyDescriptor<number> = Object.getOwnPropertyDescriptor(
  typedArray,
  "length",
)!;
function viewFields(proto: object): {
  buffer: TypedPropertyDescriptor<ArrayBufferLike>;
  byteOffset: TypedPropertyDescriptor<number>;
  byteLength: TypedPropertyDescriptor<number>;
} {
  return {
    buffer: Object.getOwnPropertyDescriptor(proto, "buffer")!,
    byteOffset: Object.getOwnPropertyDescriptor(proto, "byteOffset")!,
    byteLength: Object.getOwnPropertyDescriptor(proto, "byteLength")!,
  };
}

const typedFields = viewFields(typedArray);
const dataViewFields = viewFields(DataView.prototype);
const typedName = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag)!;

function fieldsOf(view: ArrayBufferView) {
  // The intrinsic returns undefined for DataView, including views from another realm.
  return typedName.get!.call(view) === undefined ? dataViewFields : typedFields;
}

export function viewByteLength(view: ArrayBufferView): number {
  return fieldsOf(view).byteLength.get!.call(view);
}

export function byteWindow(view: ArrayBufferView, length: number): Uint8Array {
  const fields = fieldsOf(view);
  if (fields === typedFields && length === 0) {
    Uint8Array.prototype.values.call(view);
  }
  return new Uint8Array(fields.buffer.get!.call(view), fields.byteOffset.get!.call(view), length);
}

export function copyViewBytes(view: ArrayBufferView): Uint8Array<ArrayBuffer> {
  return new Uint8Array(byteWindow(view, viewByteLength(view)));
}

const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable");
const growable =
  typeof SharedArrayBuffer === "undefined"
    ? undefined
    : Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, "growable");

function fixedBacking(buffer: ArrayBufferLike): boolean {
  if (isArrayBuffer(buffer)) {
    return !resizable?.get?.call(buffer);
  }
  return typeof SharedArrayBuffer !== "undefined" && !growable?.get?.call(buffer);
}

type BufferFactory = {
  isBuffer(value: unknown): boolean;
  from(buffer: ArrayBufferLike, offset: number, length: number): Uint8Array;
};

function hasBufferFactory(value: unknown): value is BufferFactory {
  return (
    typeof value === "function" &&
    "isBuffer" in value &&
    typeof value.isBuffer === "function" &&
    "from" in value &&
    typeof value.from === "function"
  );
}

export function payloadView(
  source: ArrayBufferView,
  bytes: Uint8Array,
  start: number,
  length: number,
): Uint8Array {
  if (
    Reflect.getPrototypeOf(source) !== Uint8Array.prototype &&
    typedName.get!.call(source) === "Uint8Array"
  ) {
    try {
      const factory: unknown = Reflect.get(globalThis, "Buffer");
      if (hasBufferFactory(factory) && factory.isBuffer(source)) {
        return factory.from(bytes.buffer, bytes.byteOffset + start, length);
      }
      if (!fixedBacking(bytes.buffer)) {
        return bytes.subarray(start, start + length);
      }
      // Only keep a subclass when its species produced the validated, fixed byte window.
      const result = Uint8Array.prototype.subarray.call(source, start, start + length);
      if (
        typedName.get!.call(result) === "Uint8Array" &&
        typedFields.buffer.get!.call(result) === bytes.buffer &&
        typedFields.byteOffset.get!.call(result) === bytes.byteOffset + start &&
        byteCount(result) === length
      ) {
        return result;
      }
    } catch {
      // A subclass can override its constructor or species. The wire bytes are sufficient.
    }
  }
  return bytes.subarray(start, start + length);
}

export function byteCount(bytes: Uint8Array): number {
  return elementCount.get!.call(bytes);
}

// Fix the extent at the same count used for capacity, even on a growable shared buffer.
export function fixedByteView(bytes: Uint8Array, length: number): Uint8Array {
  if (length === 0) {
    Uint8Array.prototype.values.call(bytes);
  }
  return new Uint8Array(
    typedFields.buffer.get!.call(bytes),
    typedFields.byteOffset.get!.call(bytes),
    length,
  );
}

export function copyByteSuffix(bytes: Uint8Array, length: number, capacity: number): Uint8Array {
  if (length > capacity) {
    return fixedByteView(bytes, length).slice(length - capacity);
  }
  const copy = new Uint8Array(length);
  try {
    copy.set(bytes);
  } catch (error) {
    // A length-tracking shared view can outgrow the captured allocation during the copy.
    if (!(error instanceof RangeError) || byteCount(bytes) <= length) {
      throw error;
    }
    copy.set(fixedByteView(bytes, length));
  }
  return copy;
}

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) {
    return false;
  }
  try {
    // The intrinsic checks the internal slot across realms, including for empty buffers.
    arrayBufferLength.get!.call(value);
    return true;
  } catch {
    return false;
  }
}

export function hasArrayBuffer(value: unknown): value is { arrayBuffer(): Promise<ArrayBuffer> } {
  return (
    value !== null &&
    typeof value === "object" &&
    "arrayBuffer" in value &&
    typeof value.arrayBuffer === "function"
  );
}

export function concatenateBytes(chunks: readonly Uint8Array[], byteLength: number): Uint8Array {
  if (chunks.length === 1) {
    return chunks[0];
  }
  const result = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
