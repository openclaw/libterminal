export type TerminalDefaultColors = Readonly<{
  foreground: string;
  background: string;
  cursor: string;
}>;

export type TerminalDefaultColorQueryResponder = {
  observe(data: string): void;
  primeFromReplay(data: string): void;
};

export type TerminalDefaultColorQueryResponderOptions = {
  getColors: () => TerminalDefaultColors;
  reply: (data: string) => void;
};

const ESC = "\u001b";
const BEL = "\u0007";
const CAN = "\u0018";
const SUB = "\u001a";
const ST = `${ESC}\\`;
const MAX_PENDING_COLOR_SEQUENCE_CHARS = 1024;

const DYNAMIC_COLORS = (["foreground", "background", "cursor"] as const).map((color, index) => {
  const slot = 10 + index;
  return { color, index, slot, sequence: `${ESC}]${slot};` };
});

type OscTerminator = typeof BEL | typeof ST;
type OscBoundary =
  | { kind: "cancel"; index: number }
  | { kind: "restart"; index: number }
  | { kind: "terminator"; index: number; terminator: OscTerminator };

function findOscBoundary(data: string, start: number): OscBoundary | null {
  for (let index = start; index < data.length; index += 1) {
    if (data[index] === BEL) {
      return { kind: "terminator", index, terminator: BEL };
    }
    if (data[index] === CAN || data[index] === SUB) {
      return { kind: "cancel", index };
    }
    if (data[index] === ESC && data[index + 1] === "\\") {
      return { kind: "terminator", index, terminator: ST };
    }
    if (data[index] === ESC && data[index + 1] === "]") {
      return { kind: "restart", index };
    }
  }
  return null;
}

function formatOscColor(slot: number, color: string, terminator: OscTerminator): string | null {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(color);
  if (!match) {
    return null;
  }
  const [, red, green, blue] = match;
  return `${ESC}]${slot};rgb:${red}${red}/${green}${green}/${blue}${blue}${terminator}`;
}

export function createTerminalDefaultColorQueryResponder(
  options: TerminalDefaultColorQueryResponderOptions,
): TerminalDefaultColorQueryResponder {
  let pending = "";
  const inputs: { data: string; live: boolean }[] = [];
  let processing = false;
  const replies: string[] = [];

  const flushReplies = (): void => {
    let sent = 0;
    try {
      while (sent < replies.length) {
        options.reply(replies[sent]);
        sent += 1;
      }
    } finally {
      replies.splice(0, sent);
    }
  };

  const process = (data: string, shouldReply: boolean): void => {
    pending += data;
    while (pending.length > 0) {
      const queryStart = pending.indexOf(`${ESC}]`);
      if (queryStart === -1) {
        pending = pending.endsWith(ESC) ? ESC : "";
        break;
      }
      if (queryStart > 0) {
        pending = pending.slice(queryStart);
      }

      const header = DYNAMIC_COLORS.find(({ sequence }) => pending.startsWith(sequence));
      if (!header) {
        if (DYNAMIC_COLORS.some(({ sequence }) => sequence.startsWith(pending))) {
          break;
        }
        pending = pending.slice(1);
        continue;
      }

      const boundary = findOscBoundary(pending, header.sequence.length);
      if (!boundary) {
        if (pending.length > MAX_PENDING_COLOR_SEQUENCE_CHARS) {
          // Only an empty field can still become a query. Keep a trailing ESC
          // separately because the next chunk can complete ST or start a new OSC.
          const escape = pending.endsWith(ESC) ? ESC : "";
          const body = pending.slice(header.sequence.length, pending.length - escape.length);
          const fields = body.split(";", DYNAMIC_COLORS.length + 1);
          pending =
            header.sequence +
            fields.map((field) => (field === "" || field === "?" ? field : "!")).join(";") +
            escape;
        }
        break;
      }
      if (boundary.kind === "restart") {
        pending = pending.slice(boundary.index);
        continue;
      }
      if (boundary.kind === "cancel") {
        pending = pending.slice(boundary.index + 1);
        continue;
      }

      const payload = pending.slice(header.sequence.length, boundary.index);
      pending = pending.slice(boundary.index + boundary.terminator.length);
      if (shouldReply) {
        const colors = options.getColors();
        let index = header.index;
        for (const value of payload.split(";", DYNAMIC_COLORS.length - index)) {
          const { slot, color } = DYNAMIC_COLORS[index++];
          if (value === "?") {
            const response = formatOscColor(slot, colors[color], boundary.terminator);
            if (response) {
              replies.push(response);
            }
          }
        }
      }
    }
    if (shouldReply) {
      flushReplies();
    }
  };

  const enqueue = (data: string, live: boolean): void => {
    inputs.push({ data, live });
    if (processing) {
      return;
    }
    processing = true;
    let consumed = 0;
    try {
      while (consumed < inputs.length) {
        const next = inputs[consumed++];
        if (!next.live) {
          pending = "";
        }
        process(next.data, next.live);
      }
    } finally {
      inputs.splice(0, consumed);
      processing = false;
    }
  };

  return {
    observe: (data) => enqueue(data, true),
    primeFromReplay: (data) => enqueue(data, false),
  };
}
