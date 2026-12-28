import { createInterface } from "node:readline/promises";
import type {
  Readable,
  Writable,
} from "node:stream";
import type { AgentCliIo } from "./application.js";

interface TerminalInput extends Readable {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => this;
}

interface TerminalOutput extends Writable {
  isTTY?: boolean;
}

export class ProcessTerminalIo implements AgentCliIo {
  readonly interactive: boolean;

  constructor(
    private readonly input: TerminalInput = process.stdin,
    private readonly output: TerminalOutput = process.stdout,
    private readonly errorOutput: Writable = process.stderr,
  ) {
    this.interactive = Boolean(
      input.isTTY
      && output.isTTY
      && input.setRawMode,
    );
  }

  stdout(value: string): void {
    this.output.write(value);
  }

  stderr(value: string): void {
    this.errorOutput.write(value);
  }

  async question(prompt: string): Promise<string> {
    const input = createInterface({
      input: this.input,
      output: this.output,
    });
    try {
      return await input.question(prompt);
    } finally {
      input.close();
    }
  }

  async secret(prompt: string): Promise<string> {
    if (!this.interactive || !this.input.setRawMode) {
      throw new Error(
        "Hidden input requires an interactive terminal; pairing keys are never read from a visible stream.",
      );
    }
    this.output.write(prompt);
    this.input.setRawMode(true);
    this.input.resume();
    this.input.setEncoding("utf8");
    let value = "";
    try {
      return await new Promise<string>((resolvePromise, reject) => {
        const complete = (result?: string, error?: Error) => {
          this.input.off("data", onData);
          this.input.off("end", onEnd);
          this.input.off("error", onError);
          if (error) reject(error);
          else resolvePromise(result ?? "");
        };
        const onData = (chunk: string | Buffer) => {
        for (const character of String(chunk)) {
          if (character === "\r" || character === "\n") {
              this.output.write("\n");
              complete(value.trim());
              return;
          }
          if (character === "\u0003") {
              complete(undefined, new Error("Installation cancelled."));
              return;
          }
          if (character === "\u007f" || character === "\b") {
            if (value) {
              value = value.slice(0, -1);
                this.output.write("\b \b");
            }
          } else if (character >= " ") {
            value += character;
              this.output.write("•");
          }
        }
        };
        const onEnd = () => complete(
          undefined,
          new Error("The terminal closed before pairing-key entry completed."),
        );
        const onError = () => complete(
          undefined,
          new Error("The terminal failed during pairing-key entry."),
        );
        this.input.on("data", onData);
        this.input.once("end", onEnd);
        this.input.once("error", onError);
      });
    } finally {
      this.input.setRawMode(false);
      this.input.pause();
    }
  }
}
