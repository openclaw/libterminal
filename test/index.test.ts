import { describe, expect, it } from "vitest";
import { assertTerminalSize, LibterminalError } from "../src/index.js";

describe("assertTerminalSize", () => {
  it("returns each caller's size with its original dimensions", () => {
    const first = { columns: 120, rows: 34 };
    const second = { ...first };
    expect(assertTerminalSize(first)).toBe(first);
    expect(assertTerminalSize(second)).toBe(second);
    expect(first).toEqual({ columns: 120, rows: 34 });
    expect(second).toEqual({ columns: 120, rows: 34 });
  });

  it("rejects invalid terminal dimensions with a stable error code", () => {
    expect(() => assertTerminalSize({ columns: 0, rows: 34 })).toThrowError(
      expect.objectContaining<Partial<LibterminalError>>({ code: "invalid_terminal_size" }),
    );
  });
});
