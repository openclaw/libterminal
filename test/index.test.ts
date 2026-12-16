import { describe, expect, it } from "vitest";
import { assertTerminalSize, LibterminalError, type TerminalSize } from "../src/index.js";

function validationError(size: TerminalSize): unknown {
  try {
    assertTerminalSize(size);
  } catch (error) {
    return error;
  }
  throw new Error("expected terminal size validation to fail");
}

describe("assertTerminalSize", () => {
  it("returns each caller's size with its original dimensions", () => {
    const first = { columns: 120, rows: 34 };
    const second = { ...first };
    expect(assertTerminalSize(first)).toBe(first);
    expect(assertTerminalSize(second)).toBe(second);
    expect(first).toEqual({ columns: 120, rows: 34 });
    expect(second).toEqual({ columns: 120, rows: 34 });
  });

  it.each([
    { columns: 0, rows: 34 },
    { columns: -1, rows: 34 },
    { columns: 120, rows: -1 },
  ])("rejects invalid dimensions $columns by $rows with a stable error code", (size) => {
    const error = validationError(size);
    expect(error).toBeInstanceOf(LibterminalError);
    expect(error).toMatchObject({ code: "invalid_terminal_size" });
  });

  it("creates a distinct error for every failed validation", () => {
    const size = { columns: 0, rows: 34 };
    const errors = [validationError(size), validationError(size), validationError(size)];
    expect(new Set(errors).size).toBe(errors.length);
  });

  it("forwards the current row getter error even when columns are out of range", () => {
    let failure = new Error("row unavailable");
    const size = {
      columns: -1,
      get rows(): number {
        throw failure;
      },
    };
    expect(validationError(size)).toBe(failure);
    failure = new Error("row unavailable");
    expect(validationError(size)).toBe(failure);
  });
});
