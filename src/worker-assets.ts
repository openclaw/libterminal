import type { GhosttyAsset } from "./ghostty-assets.js";
import { GHOSTTY_WORKER_ASSET_BASE64 } from "./worker-ghostty-assets.generated.js";

export { GHOSTTY_ASSET_PATHS, type GhosttyAsset } from "./ghostty-assets.js";

const encodedAssets = new Map(Object.entries(GHOSTTY_WORKER_ASSET_BASE64));
const decodedAssets = new Map<string, Uint8Array<ArrayBuffer>>();

export function readGhosttyWorkerAsset(pathname: string): GhosttyAsset | null {
  const asset = encodedAssets.get(pathname);
  if (!asset) {
    return null;
  }
  return {
    body: decodedAsset(pathname, asset.base64).slice(),
    contentType: asset.contentType,
  };
}

export function createGhosttyAssetResponse(pathname: string, init?: ResponseInit): Response | null {
  const asset = encodedAssets.get(pathname);
  if (!asset) {
    return null;
  }
  const headers = new Headers(init?.headers);
  headers.set("content-type", asset.contentType);
  return new Response(decodedAsset(pathname, asset.base64), assetResponseInit(init, headers));
}

function assetResponseInit(init: ResponseInit | undefined, headers: Headers): ResponseInit {
  if (!init) {
    return { headers };
  }
  // Retain Worker-specific enumerable options while skipping the headers already validated above.
  const options: Record<PropertyKey, unknown> = Object.create(null);
  const readStatus = () => {
    if (!Object.hasOwn(options, "status")) {
      options.status = init.status;
    }
  };
  const keys = Reflect.ownKeys(init);
  let enumerableStatus: boolean | undefined;
  const isEnumerable = (key: PropertyKey) => {
    if (key === "status") {
      return (enumerableStatus ??= Object.prototype.propertyIsEnumerable.call(init, key));
    }
    return Object.prototype.propertyIsEnumerable.call(init, key);
  };
  for (const key of keys) {
    if (!isEnumerable(key) || key === "headers") {
      continue;
    }
    // An enumerable own status has its own position among the Worker options.
    if (key === "statusText" && (!keys.includes("status") || !isEnumerable("status"))) {
      readStatus();
    }
    if (!Object.hasOwn(options, key)) {
      options[key] = Reflect.get(init, key);
    }
  }
  // Native Response instances expose both members on their prototype.
  readStatus();
  if (!Object.hasOwn(options, "statusText")) {
    options.statusText = init.statusText;
  }
  return Object.assign(options, { headers });
}

function decodedAsset(pathname: string, base64: string): Uint8Array<ArrayBuffer> {
  let bytes = decodedAssets.get(pathname);
  if (!bytes) {
    const binary = atob(base64);
    bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    decodedAssets.set(pathname, bytes);
  }
  return bytes;
}
