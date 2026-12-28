import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { portableExecutableMachine } from "./portable-executable.js";
import { acquireWindowsNodeRuntime } from "./windows-node-runtime.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true })));
});

describe("Windows Node runtime acquisition", () => {
  it("accepts only the checksum-bound requested architecture", async () => {
    const directory = await temporaryDirectory();
    const runtime = fixture("arm64");
    const digest = createHash("sha256").update(runtime).digest("hex");
    const request = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      return url.endsWith("SHASUMS256.txt")
        ? new Response(`${digest}  win-arm64/node.exe\n`)
        : new Response(arrayBuffer(runtime));
    });

    const target = await acquireWindowsNodeRuntime(
      join(directory, "node.exe"),
      "arm64",
      { fetch: request as typeof fetch, version: "v24.18.0" },
    );

    expect(await readFile(target)).toEqual(runtime);
    expect(request.mock.calls.map(([url]) => String(url))).toEqual([
      "https://nodejs.org/dist/v24.18.0/SHASUMS256.txt",
      "https://nodejs.org/dist/v24.18.0/win-arm64/node.exe",
    ]);
  });

  it("rejects a digest mismatch before publishing the runtime", async () => {
    const directory = await temporaryDirectory();
    const request = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith("SHASUMS256.txt")
        ? new Response(`${"a".repeat(64)}  win-arm64/node.exe\n`)
        : new Response(arrayBuffer(fixture("arm64"))));
    await expect(acquireWindowsNodeRuntime(
      join(directory, "node.exe"),
      "arm64",
      { fetch: request as typeof fetch, version: "v24.18.0" },
    )).rejects.toThrow(/digest mismatch/i);
  });

  it("rejects a checksum-bound executable for the wrong architecture", async () => {
    const directory = await temporaryDirectory();
    const runtime = fixture("x64");
    const digest = createHash("sha256").update(runtime).digest("hex");
    const request = vi.fn(async (input: string | URL | Request) =>
      String(input).endsWith("SHASUMS256.txt")
        ? new Response(`${digest}  win-arm64/node.exe\n`)
        : new Response(arrayBuffer(runtime)));
    await expect(acquireWindowsNodeRuntime(
      join(directory, "node.exe"),
      "arm64",
      { fetch: request as typeof fetch, version: "v24.18.0" },
    )).rejects.toThrow(/has x64 architecture/i);
  });
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "faultline-windows-node-"));
  temporaryDirectories.push(directory);
  return directory;
}

function fixture(architecture: "x64" | "arm64"): Buffer {
  const content = Buffer.alloc(256);
  content.write("MZ", 0, "ascii");
  content.writeUInt32LE(0x80, 0x3c);
  content.write("PE\0\0", 0x80, "binary");
  content.writeUInt16LE(portableExecutableMachine(architecture), 0x84);
  return content;
}

function arrayBuffer(content: Buffer): ArrayBuffer {
  return Uint8Array.from(content).buffer;
}
