import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  assertPortableExecutableArchitecture,
  type WindowsArchitecture,
} from "./portable-executable.js";

const maximumNodeRuntimeBytes = 150 * 1024 * 1024;
const maximumChecksumBytes = 2 * 1024 * 1024;

export async function acquireWindowsNodeRuntime(
  target: string,
  architecture: WindowsArchitecture,
  options: {
    fetch?: typeof fetch;
    version?: string;
    configuredPath?: string;
    configuredSha256?: string;
  } = {},
): Promise<string> {
  const destination = resolve(target);
  await mkdir(dirname(destination), { recursive: true });
  if (options.configuredPath) {
    const source = await boundedRegularFile(options.configuredPath);
    const expected = requiredDigest(options.configuredSha256);
    await verifyDigest(await readFile(source), expected);
    await copyFile(source, destination);
  } else {
    const version = nodeVersion(options.version ?? process.version);
    const request = options.fetch ?? fetch;
    const baseUrl = `https://nodejs.org/dist/${version}`;
    const relativePath = `win-${architecture}/node.exe`;
    const checksumResponse = await request(`${baseUrl}/SHASUMS256.txt`);
    if (!checksumResponse.ok) {
      throw new Error(`Could not acquire Node ${version} checksums (${checksumResponse.status}).`);
    }
    const checksumText = await boundedText(checksumResponse, maximumChecksumBytes);
    const expected = checksumFor(checksumText, relativePath);
    const runtimeResponse = await request(`${baseUrl}/${relativePath}`);
    if (!runtimeResponse.ok) {
      throw new Error(`Could not acquire Node ${version} for Windows ${architecture} (${runtimeResponse.status}).`);
    }
    const content = await boundedBytes(runtimeResponse, maximumNodeRuntimeBytes);
    await verifyDigest(content, expected);
    await writeFile(destination, content, { mode: 0o644 });
  }
  await assertPortableExecutableArchitecture(destination, architecture);
  return destination;
}

function checksumFor(checksums: string, relativePath: string): string {
  for (const line of checksums.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/.exec(line.trim());
    if (match?.[2] === relativePath) return match[1]!;
  }
  throw new Error(`Node checksum manifest does not contain ${relativePath}.`);
}

async function boundedBytes(response: Response, maximum: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maximum) throw new Error("Node release input exceeds its size limit.");
  const content = Buffer.from(await response.arrayBuffer());
  if (!content.byteLength || content.byteLength > maximum) {
    throw new Error("Node release input has an invalid size.");
  }
  return content;
}

async function boundedText(response: Response, maximum: number): Promise<string> {
  const content = await boundedBytes(response, maximum);
  return content.toString("utf8");
}

async function boundedRegularFile(path: string): Promise<string> {
  const absolute = resolve(path);
  const value = await lstat(absolute);
  if (!value.isFile() || value.isSymbolicLink() || !value.size || value.size > maximumNodeRuntimeBytes) {
    throw new Error("Configured Node runtime must be a bounded regular file.");
  }
  return realpath(absolute);
}

async function verifyDigest(content: Buffer, expected: string): Promise<void> {
  const actual = createHash("sha256").update(content).digest("hex");
  if (actual !== expected) throw new Error("Node release input digest mismatch.");
}

function requiredDigest(value: string | undefined): string {
  const digest = value?.trim().toLowerCase();
  if (!digest || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error("A configured Windows Node runtime requires its SHA-256 digest.");
  }
  return digest;
}

function nodeVersion(value: string): string {
  if (!/^v\d+\.\d+\.\d+$/.test(value)) {
    throw new Error("The Windows Node runtime version is invalid.");
  }
  return value;
}
