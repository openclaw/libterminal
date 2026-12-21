const resizable = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable");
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

// Web TextDecoder implementations can reject resizable or growable backing stores.
export function textDecoderInput(bytes: Uint8Array): Uint8Array {
  if (!resizable?.get || !ArrayBuffer.isView(bytes)) {
    return bytes;
  }
  const buffer = fieldsOf(bytes).buffer.get!.call(bytes);
  try {
    if (!resizable.get.call(buffer)) {
      return bytes;
    }
  } catch {
    // SharedArrayBuffer uses different internal slots.
  }
  const length = viewByteLength(bytes);
  return length === 0 ? new Uint8Array() : new Uint8Array(byteWindow(bytes, length));
}

export function createStreamingTextDecoder(): (chunk?: Uint8Array) => string {
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  let atStart = true;
  return (chunk) => {
    const text =
      chunk === undefined
        ? decoder.decode()
        : decoder.decode(textDecoderInput(chunk), { stream: true });
    // Track the first decoded character across chunks, including replacement characters.
    const skipBOM = atStart && text.startsWith("\uFEFF");
    if (chunk === undefined || text.length > 0) {
      atStart = chunk === undefined;
    }
    return skipBOM ? text.slice(1) : text;
  };
}

function hostBufferPrototype(): object | undefined {
  try {
    const factory: unknown = Reflect.get(globalThis, "Buffer");
    if (typeof factory === "function") {
      const prototype: unknown = Object.getOwnPropertyDescriptor(factory, "prototype")?.value;
      if (prototype !== null && typeof prototype === "object") {
        return prototype;
      }
    }
  } catch {
    // Browser sandboxes can restrict optional host globals.
  }
  return undefined;
}

const bufferPrototype = hostBufferPrototype();

export function payloadView(
  source: ArrayBufferView,
  bytes: Uint8Array,
  start: number,
  length: number,
): Uint8Array {
  const payload = bytes.subarray(start, start + length);
  if (bufferPrototype && Reflect.getPrototypeOf(source) === bufferPrototype) {
    // Ordinary Buffer methods use Uint8Array storage. Preserve them on the fixed wire window.
    Object.setPrototypeOf(payload, bufferPrototype);
  }
  return payload;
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

export function arrayBufferByteLength(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) {
    return undefined;
  }
  try {
    // The intrinsic checks the internal slot across realms, including for empty buffers.
    return arrayBufferLength.get!.call(value);
  } catch {
    return undefined;
  }
}

export function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return arrayBufferByteLength(value) !== undefined;
}

export function copyMessageBytes(data: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (isArrayBuffer(data)) {
    return new Uint8Array(new Uint8Array(data));
  }
  return ArrayBuffer.isView(data) ? copyViewBytes(data) : undefined;
}

export function getArrayBufferReader(value: unknown): (() => Promise<ArrayBuffer>) | undefined {
  if (value === null || typeof value !== "object" || !("arrayBuffer" in value)) {
    return undefined;
  }
  const read = value.arrayBuffer;
  return typeof read === "function" ? () => Reflect.apply(read, value, []) : undefined;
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
