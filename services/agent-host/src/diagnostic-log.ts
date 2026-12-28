import {
  appendFile,
  mkdir,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { dirname } from "node:path";
import { redactCredentials } from "@faultline/contracts";

const DEFAULT_MAXIMUM_BYTES = 1024 * 1024;
const MAXIMUM_STREAM_LINE_BYTES = 64 * 1024;

export class BoundedDiagnosticLog {
  private pending = Promise.resolve();
  private readonly streamBuffers = new Map<"stdout" | "stderr", string>();

  constructor(
    readonly path: string,
    private readonly maximumBytes = DEFAULT_MAXIMUM_BYTES,
  ) {}

  write(source: "stdout" | "stderr" | "supervisor", value: unknown): void {
    const raw = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    const message = redactCredentials(raw).replaceAll("\0", "").trimEnd();
    if (!message) return;
    const entry = `[${new Date().toISOString()}] [${source}] ${message}\n`;
    this.pending = this.pending
      .then(() => this.appendBounded(Buffer.from(entry, "utf8")))
      .catch(() => undefined);
  }

  stream(source: "stdout" | "stderr", value: unknown): void {
    const incoming = Buffer.isBuffer(value) ? value.toString("utf8") : String(value);
    let buffered = `${this.streamBuffers.get(source) ?? ""}${incoming}`;
    while (true) {
      const newline = buffered.indexOf("\n");
      if (newline < 0) break;
      this.write(source, buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
    }
    if (Buffer.byteLength(buffered, "utf8") > MAXIMUM_STREAM_LINE_BYTES) {
      this.write(source, "[oversized diagnostic line omitted]");
      buffered = "";
    }
    this.streamBuffers.set(source, buffered);
  }

  endStream(source: "stdout" | "stderr"): void {
    const buffered = this.streamBuffers.get(source);
    this.streamBuffers.delete(source);
    if (buffered) this.write(source, buffered);
  }

  flush(): Promise<void> {
    this.endStream("stdout");
    this.endStream("stderr");
    return this.pending;
  }

  private async appendBounded(input: Buffer): Promise<void> {
    const maximumBytes = Math.max(1_024, this.maximumBytes);
    const content = input.length > maximumBytes
      ? input.subarray(input.length - maximumBytes)
      : input;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const currentSize = await stat(this.path)
      .then((metadata) => metadata.size)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return 0;
        throw error;
      });
    if (currentSize + content.length > maximumBytes) {
      const previous = `${this.path}.1`;
      await rm(previous, { force: true });
      await rename(this.path, previous).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
    }
    await appendFile(this.path, content, { mode: 0o600 });
  }
}
