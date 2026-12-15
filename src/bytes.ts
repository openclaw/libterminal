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

export function copyViewBytes(view: ArrayBufferView): Uint8Array<ArrayBuffer> {
  // The intrinsic returns undefined for DataView, including views from another realm.
  const fields = typedName.get!.call(view) === undefined ? dataViewFields : typedFields;
  const buffer = fields.buffer.get!.call(view);
  const offset = fields.byteOffset.get!.call(view);
  const length = fields.byteLength.get!.call(view);
  return new Uint8Array(new Uint8Array(buffer, offset, length));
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

export function concatenateBytes(
  chunks: readonly Uint8Array[],
  byteLength = chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
): Uint8Array {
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
