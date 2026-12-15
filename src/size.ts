import { assertTerminalSize, type TerminalSize } from "./index.js";

export function checkedTerminalSize(size: TerminalSize): TerminalSize {
  const columns = size.columns;
  const rows = Number.isSafeInteger(columns) ? size.rows : NaN;
  return assertTerminalSize({ columns, rows });
}
