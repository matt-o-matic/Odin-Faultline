import { createHash } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import { dirname, resolve } from "node:path";

const winswVersion = "v2.12.0";
const winswUrl =
  `https://github.com/winsw/winsw/releases/download/${winswVersion}/WinSW-x64.exe`;
const winswSha256 =
  "05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da";
const maximumWrapperSize = 64 * 1024 * 1024;

export async function acquireWindowsServiceWrapper(
  target: string,
): Promise<string> {
  const destination = resolve(target);
  await mkdir(dirname(destination), { recursive: true });
  const configured = process.env.FAULTLINE_WINSW_PATH?.trim();
  if (configured) {
    const source = await verifiedRegularFile(configured);
    await copyFile(source, destination);
  } else {
    const response = await fetch(winswUrl, {
      headers: { "user-agent": "Faultline protected release builder" },
      redirect: "follow",
    });
    if (!response.ok) {
      throw new Error(`Could not acquire pinned WinSW ${winswVersion} (${response.status}).`);
    }
    const declaredSize = Number(response.headers.get("content-length") ?? 0);
    if (declaredSize > maximumWrapperSize) {
      throw new Error("Pinned WinSW response exceeds the release input size limit.");
    }
    const content = Buffer.from(await response.arrayBuffer());
    if (content.byteLength === 0 || content.byteLength > maximumWrapperSize) {
      throw new Error("Pinned WinSW response has an invalid size.");
    }
    await writeFile(destination, content, { mode: 0o644 });
  }
  await verifyWindowsServiceWrapper(destination);
  return destination;
}

export async function verifyWindowsServiceWrapper(path: string): Promise<void> {
  const content = await readFile(await verifiedRegularFile(path));
  const digest = createHash("sha256").update(content).digest("hex");
  if (digest !== winswSha256) {
    throw new Error(
      `WinSW ${winswVersion} digest mismatch; refusing the Windows Device release input.`,
    );
  }
}

async function verifiedRegularFile(path: string): Promise<string> {
  const absolute = resolve(path);
  const value = await lstat(absolute);
  if (!value.isFile() || value.isSymbolicLink() || value.size > maximumWrapperSize) {
    throw new Error("WinSW release input must be a bounded regular file.");
  }
  return realpath(absolute);
}
