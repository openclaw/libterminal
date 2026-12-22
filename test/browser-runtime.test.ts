import { beforeEach, expect, it, vi } from "vitest";
import { loadGhosttyRuntime } from "../src/browser.js";

const load = vi.hoisted(() => vi.fn(async (url?: string) => ({ url })));
vi.mock("ghostty-web", () => ({ Ghostty: { load }, Terminal: vi.fn(), FitAddon: vi.fn() }));

beforeEach(() => {
  load.mockClear();
});

it.each(["", "  "])("rejects a blank WASM location before loading (%j)", async (wasmUrl) => {
  await expect(loadGhosttyRuntime({ wasmUrl })).rejects.toMatchObject({
    code: "ghostty_unavailable",
    message: expect.stringContaining("wasmUrl"),
  });
  expect(load).not.toHaveBeenCalled();
});

it("caches each explicit WASM URL independently of the default runtime", async () => {
  const [first, same, explicit] = await Promise.all([
    loadGhosttyRuntime(),
    loadGhosttyRuntime(),
    loadGhosttyRuntime({ wasmUrl: "<default>" }),
  ]);
  expect(first).toBe(same);
  expect(explicit).not.toBe(first);
  expect(load.mock.calls).toEqual([[undefined], ["<default>"]]);
});

it("loads the URL used as the cache key even if the caller reuses the options object", async () => {
  const options = { wasmUrl: "/first.wasm" };
  const loading = loadGhosttyRuntime(options);
  options.wasmUrl = "/second.wasm";
  const runtime = await loading;
  expect(runtime.ghostty).toEqual({ url: "/first.wasm" });
});

it("uses the injected module selected by the options getter", async () => {
  const module = await import("ghostty-web");
  let reads = 0;

  const runtime = await loadGhosttyRuntime({
    get module() {
      if (++reads > 1) {
        throw new Error("module read twice");
      }
      return module;
    },
  });

  expect(reads).toBe(1);
  expect(load).toHaveBeenCalledTimes(1);
  expect(runtime.Terminal).toBe(module.Terminal);
  expect(runtime.FitAddon).toBe(module.FitAddon);
});

it("passes the resolved document URL to an injected module", async () => {
  const module = await import("ghostty-web");
  const doc = { baseURI: "https://terminal.example/a/" };
  vi.stubGlobal("document", doc);
  try {
    const loading = loadGhosttyRuntime({ module, wasmUrl: "terminal.wasm" });
    doc.baseURI = "https://terminal.example/b/";
    await loading;
    expect(load).toHaveBeenCalledWith("https://terminal.example/a/terminal.wasm");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("retries a failed WASM URL and shares the successful retry", async () => {
  const options = { wasmUrl: "/retry.wasm" };
  load.mockRejectedValueOnce(new Error("unavailable"));
  await expect(loadGhosttyRuntime(options)).rejects.toMatchObject({ code: "ghostty_unavailable" });
  const [first, same] = await Promise.all([
    loadGhosttyRuntime(options),
    loadGhosttyRuntime(options),
  ]);
  expect(first).toBe(same);
  expect(load.mock.calls.filter(([url]) => url === options.wasmUrl)).toHaveLength(2);
});
