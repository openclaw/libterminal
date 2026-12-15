import { beforeEach, expect, it, vi } from "vitest";
import { loadGhosttyRuntime } from "../src/browser.js";

const load = vi.hoisted(() => vi.fn(async (url?: string) => ({ url })));
vi.mock("ghostty-web", () => ({ Ghostty: { load }, Terminal: vi.fn(), FitAddon: vi.fn() }));

beforeEach(() => {
  load.mockClear();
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
