import { PassThrough } from "node:stream";
import {
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ProcessTerminalIo } from "./terminal-io.js";

describe("ProcessTerminalIo", () => {
  it("keeps the terminal open for a normal question after hidden input", async () => {
    const input = new PassThrough() as PassThrough & {
      isTTY: boolean;
      setRawMode(mode: boolean): typeof input;
    };
    input.isTTY = true;
    input.setRawMode = vi.fn(() => input);
    const output = new PassThrough() as PassThrough & { isTTY: boolean };
    output.isTTY = true;
    let rendered = "";
    output.on("data", (chunk) => {
      rendered += chunk.toString();
    });
    const io = new ProcessTerminalIo(input, output, new PassThrough());

    const secret = io.secret("Pairing key: ");
    input.write("flk_hidden-value\n");
    await expect(secret).resolves.toBe("flk_hidden-value");
    const answer = io.question("Device name: ");
    input.write("headless-one\n");

    await expect(answer).resolves.toBe("headless-one");
    expect(rendered).not.toContain("flk_hidden-value");
    expect(rendered).toContain("Device name: ");
    expect(input.setRawMode).toHaveBeenNthCalledWith(1, true);
    expect(input.setRawMode).toHaveBeenNthCalledWith(2, false);
  });

  it("refuses hidden input on a non-interactive stream", async () => {
    const input = new PassThrough();
    const io = new ProcessTerminalIo(
      input,
      new PassThrough(),
      new PassThrough(),
    );

    await expect(io.secret("Pairing key: ")).rejects.toThrow(
      /interactive terminal/i,
    );
  });
});
