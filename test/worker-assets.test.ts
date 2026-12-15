import { describe, expect, it } from "vitest";
import { GHOSTTY_ASSET_PATHS as nodeAssetPaths, readGhosttyAsset } from "../src/node.js";
import {
  createGhosttyAssetResponse,
  GHOSTTY_ASSET_PATHS,
  readGhosttyWorkerAsset,
} from "../src/worker-assets.js";

describe("Worker Ghostty assets", () => {
  it(
    "embeds byte-exact copies of the pinned Ghostty browser assets",
    { timeout: 10_000 },
    async () => {
      expect(GHOSTTY_ASSET_PATHS).toEqual(nodeAssetPaths);

      for (const pathname of Object.values(GHOSTTY_ASSET_PATHS)) {
        const expected = await readGhosttyAsset(pathname);
        const actual = readGhosttyWorkerAsset(pathname);
        expect(expected, pathname).not.toBeNull();
        expect(actual, pathname).not.toBeNull();
        expect(actual!.contentType).toBe(expected!.contentType);
        expect(Buffer.compare(actual!.body, expected!.body), pathname).toBe(0);
      }
    },
  );

  it("keeps the WASM route stable across Node and Worker consumers", async () => {
    const pathname = nodeAssetPaths.wasm;
    const changed = Reflect.set(GHOSTTY_ASSET_PATHS, "wasm", "/vendor/other.wasm");
    try {
      const asset = await readGhosttyAsset(pathname);
      expect(asset?.contentType).toBe("application/wasm");
      expect(Array.from(asset!.body.subarray(0, 4))).toEqual([0, 97, 115, 109]);
      expect(GHOSTTY_ASSET_PATHS.wasm).toBe(pathname);
      expect(changed).toBe(false);
    } finally {
      if (changed) {
        Reflect.set(GHOSTTY_ASSET_PATHS, "wasm", pathname);
      }
    }
  });

  it("keeps decoded asset bytes isolated from caller mutation", () => {
    const asset = readGhosttyWorkerAsset(GHOSTTY_ASSET_PATHS.wasm);
    expect(asset).not.toBeNull();
    asset!.body.fill(0);
    expect(readGhosttyWorkerAsset(GHOSTTY_ASSET_PATHS.wasm)?.body).not.toEqual(asset!.body);
  });

  it("isolates response bodies from later reads and other response consumers", async () => {
    const pathname = GHOSTTY_ASSET_PATHS.browserExternal;
    const expected = readGhosttyWorkerAsset(pathname)!.body;
    const first = createGhosttyAssetResponse(pathname)!;
    const second = createGhosttyAssetResponse(pathname)!;
    readGhosttyWorkerAsset(pathname)!.body.fill(0);
    const consumed = new Uint8Array(await first.arrayBuffer());
    expect(consumed).toEqual(expected);
    consumed.fill(0);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(expected);
    const later = createGhosttyAssetResponse(pathname)!;
    expect(new Uint8Array(await later.arrayBuffer())).toEqual(expected);
  });

  it("preserves status and headers from a native response", () => {
    const init = new Response(null, {
      status: 202,
      statusText: "Accepted",
      headers: { "content-type": "text/plain", "x-response": "original" },
    });
    const response = createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, init)!;

    expect(response.status).toBe(202);
    expect(response.statusText).toBe("Accepted");
    expect(response.headers.get("x-response")).toBe("original");
    expect(response.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(init.headers.get("content-type")).toBe("text/plain");
  });

  it("reads inherited status before an own status text getter", () => {
    class Policy {
      accepted = false;
      get status() {
        this.accepted = true;
        return 202;
      }
    }
    const init = Object.defineProperty(new Policy(), "statusText", {
      enumerable: true,
      get(this: Policy) {
        return this.accepted ? "Accepted" : "Pending";
      },
    });
    const response = createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, init);
    expect(response?.status).toBe(202);
    expect(response?.statusText).toBe("Accepted");
  });

  it("preserves the order of Worker-specific response options", () => {
    let status = 201;
    const init = {
      get status() {
        return status;
      },
      get encodeBody() {
        status = 503;
        return "automatic";
      },
    };
    const response = createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, init);
    expect(response?.status).toBe(201);
    expect(status).toBe(503);
  });

  it("retains an own status getter that follows status text and a Worker option", () => {
    let status = 201;
    const init = {
      statusText: "Result",
      get encodeBody() {
        status = 503;
        return "automatic";
      },
      get status() {
        return status;
      },
    };
    expect(createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, init)?.status).toBe(503);
  });

  it("checks each own option descriptor once while preserving a descriptor error", () => {
    for (const init of [
      { status: 202, statusText: "Accepted" },
      { statusText: "Accepted", status: 202 },
    ]) {
      const inspected: PropertyKey[] = [];
      const policy = new Proxy(init, {
        getOwnPropertyDescriptor(target, key) {
          inspected.push(key);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      const response = createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, policy);
      expect(response?.status).toBe(202);
      expect(inspected.filter((key) => key === "status")).toHaveLength(1);
      expect(inspected.filter((key) => key === "statusText")).toHaveLength(1);
    }

    const original = new Error("headers descriptor failed");
    const policy = new Proxy(
      { headers: {} },
      {
        getOwnPropertyDescriptor() {
          throw original;
        },
      },
    );
    expect(() => createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, policy)).toThrow(
      original,
    );
  });

  it("propagates an earlier option getter failure before inspecting later descriptors", () => {
    const original = new Error("status text failed");
    const init = new Proxy(
      {
        get statusText(): string {
          throw original;
        },
        status: 202,
      },
      {
        getOwnPropertyDescriptor(target, key) {
          if (key === "status") {
              throw new Error("later descriptor");
            }
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    expect(() => createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, init)).toThrow(
      original,
    );
  });

  it("reads caller headers once before the other response options", () => {
    const reads: string[] = [];
    const response = createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.browserExternal, {
      get status() {
        reads.push("status");
        return 206;
      },
      get headers() {
        reads.push("headers");
        return { "cache-control": "no-store" };
      },
    });
    expect(reads).toEqual(["headers", "status"]);
    expect(response?.status).toBe(206);
    expect(response?.headers.get("cache-control")).toBe("no-store");
  });

  it("builds responses with canonical content types and caller policy", async () => {
    const response = createGhosttyAssetResponse(GHOSTTY_ASSET_PATHS.wasm, {
      headers: {
        "cache-control": "no-store",
        "content-type": "text/plain",
        "x-terminal-policy": "viewer",
      },
    });

    expect(response?.status).toBe(200);
    expect(response?.headers.get("content-type")).toBe("application/wasm");
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("x-terminal-policy")).toBe("viewer");
    expect((await response?.arrayBuffer())?.byteLength).toBeGreaterThan(0);
    expect(createGhosttyAssetResponse("/vendor/missing")).toBeNull();
  });
});
