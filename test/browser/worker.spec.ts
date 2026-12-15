import { expect, test } from "@playwright/test";

test("a module Worker forwards transferred views and acknowledges their exact byte extent", async ({
  page,
}) => {
  await page.goto("/xterm");
  const result = await page.evaluate(async () => {
    const moduleUrl = new URL("/dist/worker.js", location.href).href;
    const source = `
      import { bridgeWebSockets } from ${JSON.stringify(moduleUrl)};
      function socket(port) {
        port.start();
        return {
          readyState: 1,
          send: data => port.postMessage(data),
          close() { this.readyState = 3; port.close(); },
          addEventListener: port.addEventListener.bind(port),
          removeEventListener: port.removeEventListener.bind(port),
        };
      }
      onmessage = ({ data: [left, right] }) => {
        const bridge = bridgeWebSockets(socket(left), socket(right), {
          forwardRightOutputAcknowledgements: true,
          onError: error => setTimeout(() => { throw error; }, 0),
        });
        onmessage = async () => {
          bridge.close();
          await bridge.completed;
          postMessage(bridge.rightOutputAcknowledgementBytes);
        };
        postMessage("ready");
      };
    `;
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    const worker = new Worker(url, { type: "module" });
    const left = new MessageChannel();
    const right = new MessageChannel();
    const failed = new Promise<never>((_, reject) => {
      worker.addEventListener("error", (event) => reject(new Error(event.message)), { once: true });
    });
    const receive = (port: MessagePort | Worker) =>
      Promise.race([
        failed,
        new Promise<unknown>((resolve) => {
          port.addEventListener(
            "message",
            (event) => resolve((event as MessageEvent<unknown>).data),
            { once: true },
          );
        }),
      ]);
    try {
      const ready = receive(worker);
      worker.postMessage([left.port2, right.port2], [left.port2, right.port2]);
      if ((await ready) !== "ready") {
        throw new Error("Worker setup failed");
      }
      left.port1.start();
      right.port1.start();
      const samples = [];
      for (const size of [1, 2, 17, 257]) {
        const backing = new Uint8Array(size + 2).fill(255);
        const bytes = backing.subarray(1, size + 1);
        bytes.fill(size & 127);
        const output = receive(left.port1);
        right.port1.postMessage(bytes, [backing.buffer]);
        const forwarded = await output;
        if (!(forwarded instanceof ArrayBuffer)) {
          throw new Error("expected binary output");
        }
        const ack = receive(right.port1);
        left.port1.postMessage(JSON.stringify({ type: "ack", bytes: size }));
        samples.push({
          size: forwarded.byteLength,
          owned: backing.buffer.byteLength === 0,
          contents: new Uint8Array(forwarded).every((byte) => byte === (size & 127)),
          ack: await ack,
        });
      }
      const stopped = receive(worker);
      worker.postMessage("close", []);
      return { samples, outstanding: await stopped };
    } finally {
      worker.terminate();
      left.port1.close();
      right.port1.close();
      URL.revokeObjectURL(url);
    }
  });
  expect(result.outstanding).toBe(0);
  expect(result.samples).toEqual(
    [1, 2, 17, 257].map((size) => ({
      size,
      owned: true,
      contents: true,
      ack: JSON.stringify({ type: "ack", bytes: size }),
    })),
  );
});
